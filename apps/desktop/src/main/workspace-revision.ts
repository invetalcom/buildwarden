import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdtemp, readdir, readlink, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { WorkspaceRevision } from "@buildwarden/shared";
import { FOLDER_WORKSPACE_IGNORED_NAMES } from "./folder-workspace-constants";

const exec = promisify(execFile);
const FOLDER_HASH_CONCURRENCY = 24;
const MAX_CACHED_FILE_HASHES = 4_096;
const fileHashCache = new Map<string, { stamp: string; digest: string }>();

const hashFileWithCache = async (fullPath: string, size: number, mtimeMs: number): Promise<string> => {
  const stamp = `${size}:${Math.trunc(mtimeMs)}`;
  const cached = fileHashCache.get(fullPath);
  if (cached && cached.stamp === stamp) {
    return cached.digest;
  }
  const content = createHash("sha256");
  for await (const chunk of createReadStream(fullPath)) content.update(chunk);
  const digest = content.digest("hex");
  if (fileHashCache.size >= MAX_CACHED_FILE_HASHES) {
    const oldest = fileHashCache.keys().next().value;
    if (oldest !== undefined) fileHashCache.delete(oldest);
  }
  fileHashCache.set(fullPath, { stamp, digest });
  return digest;
};

interface FolderRevisionEntry {
  relative: string;
  full: string;
  executableBit: number;
  kind: "file" | "link";
  size: number;
  mtimeMs: number;
}

const collectFolderRevisionEntries = async (cwd: string): Promise<FolderRevisionEntry[]> => {
  const collected: FolderRevisionEntry[] = [];
  const walk = async (path: string, prefix = ""): Promise<void> => {
    const entries = (await readdir(path)).sort();
    for (const name of entries) {
      if (FOLDER_WORKSPACE_IGNORED_NAMES.has(name)) continue;
      const full = join(path, name);
      const relative = `${prefix}${name}`;
      const info = await lstat(full);
      if (info.isDirectory()) {
        await walk(full, `${relative}/`);
        continue;
      }
      if (info.isSymbolicLink()) {
        collected.push({ relative, full, executableBit: info.mode & 0o111, kind: "link", size: info.size, mtimeMs: info.mtimeMs });
      } else if (info.isFile()) {
        collected.push({ relative, full, executableBit: info.mode & 0o111, kind: "file", size: info.size, mtimeMs: info.mtimeMs });
      } else {
        throw new Error(`Cannot fingerprint special file: ${relative}`);
      }
    }
  };
  await walk(cwd);
  return collected;
};

/** Uses a private index: inspecting a revision never stages the user's changes. */
export const captureWorkspaceRevision = async (cwd: string, vcs: "git" | "folder"): Promise<WorkspaceRevision> => {
  if (vcs === "folder") {
    const entries = await collectFolderRevisionEntries(cwd);
    const digests = new Array<string>(entries.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < entries.length) {
        const index = nextIndex++;
        const entry = entries[index]!;
        if (entry.kind === "link") {
          digests[index] = createHash("sha256").update(await readlink(entry.full)).digest("hex");
        } else {
          digests[index] = await hashFileWithCache(entry.full, entry.size, entry.mtimeMs);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(FOLDER_HASH_CONCURRENCY, Math.max(1, entries.length)) }, () => worker()));
    const hash = createHash("sha256");
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      hash.update(JSON.stringify([entry.relative, entry.executableBit, entry.kind, digests[index]]));
    }
    return { fingerprint: `folder:${hash.digest("hex")}`, head: null };
  }
  const longPathsArgs = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
  const baseEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const original = async (...args: string[]) => (await exec("git", [...longPathsArgs, ...args], {
    cwd, env: baseEnv, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60_000,
  })).stdout;
  const [revParseOutput, flagged, status] = await Promise.all([
    original("rev-parse", "HEAD", "HEAD^{tree}", "--git-path", "index"),
    original("ls-files", "-v", "-z"),
    original("status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none"),
  ]);
  const [head = "", headTree = "", indexPath = ""] = revParseOutput.trim().split(/\r?\n/);
  if (flagged.split("\0").some((entry) => /^[a-zS]/.test(entry))) {
    throw new Error("Verification requires a full checkout without skip-worktree or assume-unchanged files.");
  }
  if (status.split("\n").some((line) => /^1 |^2 /.test(line) && /^S.(?:M.|.U)/.test(line.split(" ")[2] ?? ""))) {
    throw new Error("Commit or clean nested submodule changes before verifying this revision.");
  }
  // Clean worktree: `git add --all && git write-tree` always produces `HEAD^{tree}`, without creating a temp dir.
  if (head && headTree && status.trim() === "") {
    // Re-read HEAD after status to prevent pairing an earlier HEAD tree with a concurrent checkout's clean status.
    const [headAfter = "", headTreeAfter = ""] = (await original("rev-parse", "HEAD", "HEAD^{tree}")).trim().split(/\r?\n/);
    if (headAfter !== head || headTreeAfter !== headTree) {
      throw new Error("Workspace changed while capturing its revision. Capture it again.");
    }
    return { fingerprint: `git:${headTree}`, head };
  }
  const temporary = await mkdtemp(join(tmpdir(), "buildwarden-revision-"));
  const git = async (...args: string[]) => (await exec("git", [...longPathsArgs, ...args], {
    cwd, env: { ...baseEnv, GIT_INDEX_FILE: join(temporary, "index") },
    windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60_000,
  })).stdout.trim();
  try {
    try {
      const sourceIndex = resolve(cwd, indexPath.trim());
      const privateIndex = join(temporary, "index");
      // Git re-hashes "racily clean" entries (file mtime >= index mtime) because a
      // same-size rewrite within the index's timestamp granularity looks unchanged
      // by stat. A fresh copy mtime would hide those entries, so keep the original.
      // Stat before copying: if git swaps the index in between, the copy keeps an
      // older mtime (more re-hashing) instead of lending stale entries a newer one.
      const { atime, mtime } = await stat(sourceIndex);
      await copyFile(sourceIndex, privateIndex);
      await utimes(privateIndex, atime, mtime);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await git("read-tree", head);
    }
    // Include staged ignored files too. add --all replaces partial staging only in this private index.
    await git("add", "--all", "--", ".");
    return { fingerprint: `git:${await git("write-tree")}`, head };
  } finally { await rm(temporary, { recursive: true, force: true }); }
};
