import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { Stats } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { createTwoFilesPatch, diffLines } from "diff";
import type { RunWorktreeDiffFileStat, RunWorktreeDiffSummary } from "@buildwarden/shared";
import { FOLDER_WORKSPACE_IGNORED_NAMES } from "./folder-workspace-constants";

const MAX_TEXT_SNAPSHOT_BYTES = 512 * 1024;
const MANIFEST_FILE = "manifest.json";
const FILES_DIR = "files";

type SnapshotEntry = {
  path: string;
  size: number;
  mtimeMs: number;
  hash?: string;
  textSnapshotPath?: string;
  kind: "text" | "binary" | "large";
};

type FolderSnapshotManifest = {
  rootPath: string;
  createdAt: string;
  entries: SnapshotEntry[];
};

type CurrentFile = {
  absolutePath: string;
  path: string;
  size: number;
  mtimeMs: number;
  hash?: string;
  text?: string;
  kind: "text" | "binary" | "large";
};

const snapshotDir = (snapshotsRoot: string, runId: string): string => join(snapshotsRoot, runId);
const manifestPath = (snapshotsRoot: string, runId: string): string => join(snapshotDir(snapshotsRoot, runId), MANIFEST_FILE);
const toPosix = (value: string): string => value.replace(/\\/g, "/");
const splitRelativePath = (value: string): string[] => toPosix(value).split("/").filter(Boolean);
const snapshotFilePath = (snapshotsRoot: string, runId: string, relativePath: string): string =>
  join(snapshotDir(snapshotsRoot, runId), FILES_DIR, ...splitRelativePath(relativePath));

const looksText = (bytes: Buffer): boolean => !bytes.includes(0);
const hashBytes = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** Snapshot entries by path. A file whose size and modification time still match its entry is not read again. */
type SnapshotBaseline = ReadonlyMap<string, SnapshotEntry>;

const unchangedSince = (entry: SnapshotEntry | undefined, stats: Stats): entry is SnapshotEntry & { kind: "text" | "binary"; hash: string } =>
  entry !== undefined &&
  entry.kind !== "large" &&
  typeof entry.hash === "string" &&
  entry.size === stats.size &&
  entry.mtimeMs === stats.mtimeMs;

const readCurrentFile = async (rootPath: string, absolutePath: string, stats: Stats, baseline?: SnapshotBaseline): Promise<CurrentFile> => {
  const rel = toPosix(relative(rootPath, absolutePath));
  const entry = baseline?.get(rel);
  if (unchangedSince(entry, stats)) {
    // The hash matches the snapshot, so no caller needs the text: diffs only read it for changed files.
    return { absolutePath, path: rel, size: stats.size, mtimeMs: stats.mtimeMs, hash: entry.hash, kind: entry.kind };
  }
  if (stats.size > MAX_TEXT_SNAPSHOT_BYTES) {
    return {
      absolutePath,
      path: rel,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      kind: "large",
    };
  }

  const bytes = await readFile(absolutePath);
  if (!looksText(bytes)) {
    return {
      absolutePath,
      path: rel,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      hash: hashBytes(bytes),
      kind: "binary",
    };
  }

  return {
    absolutePath,
    path: rel,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    hash: hashBytes(bytes),
    text: bytes.toString("utf8"),
    kind: "text",
  };
};

const FOLDER_SCAN_CONCURRENCY = 24;
const MAX_CACHED_MANIFESTS = 64;
const manifestCache = new Map<string, { stamp: string; manifest: FolderSnapshotManifest }>();

const runBounded = async <T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> => {
  if (items.length === 0) return;
  let nextIndex = 0;
  let aborted = false;
  let firstError: unknown;
  const run = async (): Promise<void> => {
    while (!aborted && nextIndex < items.length) {
      const current = items[nextIndex++]!;
      try {
        await worker(current);
      } catch (error) {
        if (!aborted) {
          aborted = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, () => run()));
  if (aborted) throw firstError;
};

const scanFiles = async (
  rootPath: string,
  baseline?: SnapshotBaseline,
): Promise<CurrentFile[]> => {
  const filePaths: string[] = [];
  const directories: string[] = [rootPath];
  while (directories.length > 0) {
    const batch = directories.splice(0, FOLDER_SCAN_CONCURRENCY);
    await Promise.all(
      batch.map(async (currentPath) => {
        const entries = await readdir(currentPath, { withFileTypes: true });
        for (const entry of entries) {
          if (FOLDER_WORKSPACE_IGNORED_NAMES.has(entry.name)) {
            continue;
          }
          if (entry.isSymbolicLink()) {
            continue;
          }
          const absolutePath = join(currentPath, entry.name);
          if (entry.isDirectory()) {
            directories.push(absolutePath);
          } else if (entry.isFile()) {
            filePaths.push(absolutePath);
          } else {
            const stats = await lstat(absolutePath);
            if (stats.isSymbolicLink()) continue;
            if (stats.isDirectory()) directories.push(absolutePath);
            else if (stats.isFile()) filePaths.push(absolutePath);
          }
        }
      }),
    );
  }
  const files: CurrentFile[] = [];
  await runBounded(filePaths, FOLDER_SCAN_CONCURRENCY, async (absolutePath) => {
    const stats = await lstat(absolutePath);
    if (!stats.isFile()) return;
    files.push(await readCurrentFile(rootPath, absolutePath, stats, baseline));
  });
  return files;
};

export const getFolderSnapshotRoot = (dbFilePath: string): string => join(dirname(dbFilePath), "folder-run-snapshots");

export const createFolderSnapshot = async (input: {
  runId: string;
  workspacePath: string;
  snapshotsRoot: string;
}): Promise<void> => {
  const rootPath = resolve(input.workspacePath);
  const runSnapshotDir = snapshotDir(input.snapshotsRoot, input.runId);
  manifestCache.delete(manifestPath(input.snapshotsRoot, input.runId));
  await rm(runSnapshotDir, { recursive: true, force: true });
  await mkdir(join(runSnapshotDir, FILES_DIR), { recursive: true });

  const files = await scanFiles(rootPath);
  const createdDirs = new Set<string>([join(runSnapshotDir, FILES_DIR)]);
  const entries: SnapshotEntry[] = files.map((file) => ({
    path: file.path,
    size: file.size,
    mtimeMs: file.mtimeMs,
    hash: file.hash,
    textSnapshotPath: file.kind === "text" ? join(FILES_DIR, ...splitRelativePath(file.path)) : undefined,
    kind: file.kind,
  }));

  const textFiles = files.filter((file) => file.kind === "text");
  await runBounded(textFiles, FOLDER_SCAN_CONCURRENCY, async (file) => {
    const targetPath = snapshotFilePath(input.snapshotsRoot, input.runId, file.path);
    const parentDir = dirname(targetPath);
    if (!createdDirs.has(parentDir)) {
      await mkdir(parentDir, { recursive: true });
      createdDirs.add(parentDir);
    }
    if (file.text !== undefined) {
      await writeFile(targetPath, file.text, "utf8");
    } else {
      await copyFile(file.absolutePath, targetPath);
    }
  });

  const manifest: FolderSnapshotManifest = {
    rootPath,
    createdAt: new Date().toISOString(),
    entries,
  };
  await writeFile(manifestPath(input.snapshotsRoot, input.runId), JSON.stringify(manifest, null, 2), "utf8");
};

const readManifest = async (snapshotsRoot: string, runId: string): Promise<FolderSnapshotManifest | null> => {
  const path = manifestPath(snapshotsRoot, runId);
  if (!existsSync(path)) {
    manifestCache.delete(path);
    return null;
  }
  const info = await lstat(path);
  const stamp = `${info.size}:${info.mtimeMs}`;
  const cached = manifestCache.get(path);
  if (cached && cached.stamp === stamp) {
    return cached.manifest;
  }
  const parsed = JSON.parse(await readFile(path, "utf8")) as FolderSnapshotManifest;
  if (!parsed || !Array.isArray(parsed.entries)) return null;
  if (manifestCache.size >= MAX_CACHED_MANIFESTS) {
    const oldest = manifestCache.keys().next().value;
    if (oldest !== undefined) manifestCache.delete(oldest);
  }
  manifestCache.set(path, { stamp, manifest: parsed });
  return parsed;
};

const hasNonTextChange = (entry: SnapshotEntry, current: CurrentFile): boolean => {
  if (entry.kind === "large" || current.kind === "large") {
    return entry.size !== current.size || Math.trunc(entry.mtimeMs) !== Math.trunc(current.mtimeMs);
  }
  return entry.hash !== current.hash || entry.kind !== current.kind;
};

const makePatch = (relativePath: string, oldText: string, newText: string): string => {
  const patch = createTwoFilesPatch(`a/${relativePath}`, `b/${relativePath}`, oldText, newText, "", "", { context: 3 });
  return patch.trim();
};

const diffBaselineEntry = async (entry: SnapshotEntry, current: CurrentFile | undefined, snapshotPath: string): Promise<string | null> => {
  if (!current) {
    if (entry.kind !== "text" || !entry.textSnapshotPath) return `# Deleted ${entry.kind} file: ${entry.path}`;
    const oldText = await readFile(join(snapshotPath, entry.textSnapshotPath), "utf8");
    return makePatch(entry.path, oldText, "") || null;
  }
  if (entry.kind === "text" && current.kind === "text" && entry.textSnapshotPath && entry.hash !== current.hash) {
    const oldText = await readFile(join(snapshotPath, entry.textSnapshotPath), "utf8");
    return makePatch(entry.path, oldText, current.text ?? "") || null;
  }
  return hasNonTextChange(entry, current) ? `# Changed ${current.kind} file: ${entry.path}` : null;
};

const diffCreatedFile = (current: CurrentFile): string => {
  if (current.kind === "text") return makePatch(current.path, "", current.text ?? "");
  return `# Created ${current.kind} file: ${current.path}`;
};

const summarizeTextChange = (path: string, oldText: string, newText: string): RunWorktreeDiffFileStat => {
  let additions = 0;
  let deletions = 0;
  for (const change of diffLines(oldText, newText)) {
    if (change.added) additions += change.count ?? 0;
    if (change.removed) deletions += change.count ?? 0;
  }
  return { path, additions, deletions };
};

export const summarizeFolderAgainstSnapshot = async (input: {
  runId: string;
  workspacePath: string;
  snapshotsRoot: string;
}): Promise<{ summary: RunWorktreeDiffSummary; missingSnapshot: boolean }> => {
  const emptySummary: RunWorktreeDiffSummary = { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0 };
  const manifest = await readManifest(input.snapshotsRoot, input.runId);
  if (!manifest) {
    return { summary: emptySummary, missingSnapshot: true };
  }

  const baselineByPath = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  const currentFiles = await scanFiles(resolve(input.workspacePath), baselineByPath);
  const currentByPath = new Map(currentFiles.map((file) => [file.path, file]));
  const files: RunWorktreeDiffFileStat[] = [];
  const baselinePath = snapshotDir(input.snapshotsRoot, input.runId);

  for (const entry of manifest.entries) {
    const current = currentByPath.get(entry.path);
    if (!current) {
      if (entry.kind === "text" && entry.textSnapshotPath) {
        files.push(summarizeTextChange(entry.path, await readFile(join(baselinePath, entry.textSnapshotPath), "utf8"), ""));
      } else {
        files.push({ path: entry.path, additions: null, deletions: null });
      }
      continue;
    }
    if (entry.kind === "text" && current.kind === "text" && entry.textSnapshotPath && entry.hash !== current.hash) {
      files.push(
        summarizeTextChange(
          entry.path,
          await readFile(join(baselinePath, entry.textSnapshotPath), "utf8"),
          current.text ?? "",
        ),
      );
    } else if (hasNonTextChange(entry, current)) {
      files.push({ path: entry.path, additions: null, deletions: null });
    }
  }

  for (const current of currentFiles) {
    if (baselineByPath.has(current.path)) continue;
    files.push(
      current.kind === "text"
        ? summarizeTextChange(current.path, "", current.text ?? "")
        : { path: current.path, additions: null, deletions: null },
    );
  }

  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    summary: {
      files,
      totalFiles: files.length,
      totalAdditions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
      totalDeletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    },
    missingSnapshot: false,
  };
};

export const diffFolderAgainstSnapshot = async (input: {
  runId: string;
  workspacePath: string;
  snapshotsRoot: string;
}): Promise<{ diff: string; missingSnapshot: boolean }> => {
  const manifest = await readManifest(input.snapshotsRoot, input.runId);
  if (!manifest) {
    return { diff: "", missingSnapshot: true };
  }

  const baselineByPath = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  const currentFiles = await scanFiles(resolve(input.workspacePath), baselineByPath);
  const currentByPath = new Map(currentFiles.map((file) => [file.path, file]));
  const chunks: string[] = [];
  const snapshotPath = snapshotDir(input.snapshotsRoot, input.runId);

  for (const entry of manifest.entries) {
    const chunk = await diffBaselineEntry(entry, currentByPath.get(entry.path), snapshotPath);
    if (chunk) chunks.push(chunk);
  }

  for (const current of currentFiles) {
    if (baselineByPath.has(current.path)) {
      continue;
    }
    const chunk = diffCreatedFile(current);
    if (chunk) chunks.push(chunk);
  }

  return { diff: chunks.filter(Boolean).join("\n\n"), missingSnapshot: false };
};

export const deleteFolderSnapshot = async (snapshotsRoot: string, runId: string): Promise<void> => {
  await rm(snapshotDir(snapshotsRoot, runId), { recursive: true, force: true });
};
