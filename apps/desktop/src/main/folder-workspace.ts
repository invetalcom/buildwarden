import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { FOLDER_WORKSPACE_IGNORED_NAMES, MANAGED_WORKSPACE_DIR } from "./folder-workspace-constants";

const sanitizeWorkspaceSegment = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);

const getManagedFolderWorkspaceRoot = (
  sourcePath: string,
  projectName: string,
  configuredWorkspaceRoot?: string | null,
): string => {
  const rootContainer = configuredWorkspaceRoot?.trim() || dirname(sourcePath);
  const projectSegment = sanitizeWorkspaceSegment(projectName || basename(sourcePath)) || "project";
  return join(rootContainer, MANAGED_WORKSPACE_DIR, projectSegment);
};

const isPathWithin = (candidate: string, parent: string): boolean => {
  const resolvedCandidate = resolve(candidate);
  const resolvedParent = resolve(parent);
  return resolvedCandidate === resolvedParent || resolvedCandidate.startsWith(`${resolvedParent}${sep}`);
};

const COPY_CONCURRENCY = 24;

const copyDirectoryContents = async (sourceRoot: string, targetRoot: string): Promise<void> => {
  const directories: Array<{ source: string; target: string }> = [{ source: sourceRoot, target: targetRoot }];
  const files: Array<{ source: string; target: string }> = [];
  const symlinks: Array<{ source: string; target: string }> = [];

  while (directories.length > 0) {
    const batch = directories.splice(0, COPY_CONCURRENCY);
    await Promise.all(
      batch.map(async ({ source, target }) => {
        await mkdir(target, { recursive: true });
        const entries = await readdir(source, { withFileTypes: true });
        for (const entry of entries) {
          if (FOLDER_WORKSPACE_IGNORED_NAMES.has(entry.name)) {
            continue;
          }
          const sourceEntryPath = join(source, entry.name);
          const targetEntryPath = join(target, entry.name);
          if (entry.isSymbolicLink()) {
            symlinks.push({ source: sourceEntryPath, target: targetEntryPath });
          } else if (entry.isDirectory()) {
            directories.push({ source: sourceEntryPath, target: targetEntryPath });
          } else if (entry.isFile()) {
            files.push({ source: sourceEntryPath, target: targetEntryPath });
          } else {
            const stats = await lstat(sourceEntryPath);
            if (stats.isSymbolicLink()) symlinks.push({ source: sourceEntryPath, target: targetEntryPath });
            else if (stats.isDirectory()) directories.push({ source: sourceEntryPath, target: targetEntryPath });
            else if (stats.isFile()) files.push({ source: sourceEntryPath, target: targetEntryPath });
          }
        }
      }),
    );
  }

  let fileIdx = 0;
  const copyFileWorker = async (): Promise<void> => {
    while (fileIdx < files.length) {
      const current = files[fileIdx++]!;
      await copyFile(current.source, current.target);
    }
  };
  await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, Math.max(1, files.length)) }, () => copyFileWorker()));

  for (const link of symlinks) {
    try {
      const linkTarget = await readlink(link.source);
      await symlink(linkTarget, link.target);
    } catch {
      // Symlink creation can require extra Windows privileges; skipping is safer than following outside the project.
    }
  }
};

/** Where {@link createFolderWorkspaceCopy} would put a copy with this id, without touching the filesystem. */
export const planFolderWorkspaceCopy = (input: {
  sourcePath: string;
  projectName: string;
  runId: string;
  configuredWorkspaceRoot?: string | null;
}): { branchName: string; worktreePath: string } => {
  const workspaceRoot = getManagedFolderWorkspaceRoot(resolve(input.sourcePath), input.projectName, input.configuredWorkspaceRoot);
  const branchName = `${sanitizeWorkspaceSegment(input.projectName) || "project"}-${sanitizeWorkspaceSegment(input.runId) || "run"}`;
  return { branchName, worktreePath: join(workspaceRoot, branchName) };
};

export const createFolderWorkspaceCopy = async (input: {
  sourcePath: string;
  projectName: string;
  runId: string;
  configuredWorkspaceRoot?: string | null;
}): Promise<{ branchName: string; worktreePath: string }> => {
  const sourcePath = resolve(input.sourcePath);
  const workspaceRoot = getManagedFolderWorkspaceRoot(sourcePath, input.projectName, input.configuredWorkspaceRoot);
  const { branchName, worktreePath } = planFolderWorkspaceCopy(input);

  if (isPathWithin(workspaceRoot, sourcePath)) {
    throw new Error("The managed workspace root cannot be inside the source project folder.");
  }
  if (existsSync(worktreePath)) {
    throw new Error(`A copied workspace already exists at ${worktreePath}.`);
  }

  await mkdir(workspaceRoot, { recursive: true });
  await copyDirectoryContents(sourcePath, worktreePath);
  return { branchName, worktreePath };
};

/**
 * Deletes a copied workspace. Only a folder below BuildWarden's managed workspace directory goes, and
 * never the source project or a folder that contains it.
 */
export const removeFolderWorkspaceCopy = async (worktreePath: string, sourcePath: string): Promise<void> => {
  const resolvedPath = resolve(worktreePath);
  // `resolve` uses the platform separator; a backslash elsewhere is part of a folder name.
  const segments = resolvedPath.split(sep).filter(Boolean);
  const managedIndex = segments.lastIndexOf(MANAGED_WORKSPACE_DIR);
  if (managedIndex < 0 || managedIndex === segments.length - 1) {
    throw new Error("Refusing to delete a folder workspace outside BuildWarden's managed workspace directory.");
  }
  // `rm` follows links in the parts of a path, so compare where both paths really lead.
  const canonical = (path: string) => realpath(path).catch(() => path);
  const [realSource, realWorkspace] = await Promise.all([canonical(resolve(sourcePath)), canonical(resolvedPath)]);
  const comparable = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
  if (isPathWithin(comparable(realSource), comparable(realWorkspace))) {
    throw new Error("Refusing to delete a folder workspace that is the source project or contains it.");
  }
  await rm(resolvedPath, { recursive: true, force: true, maxRetries: 3 });
};
