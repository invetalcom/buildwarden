import { parsePatchFiles, type ChangeTypes, type FileDiffMetadata } from "@pierre/diffs";
import type { RunWorktreeDiffFileStat } from "@buildwarden/shared";

/** Untracked files are summarized as `git diff --no-index /dev/null <path>`, which reports them as renamed from here. */
const NULL_DEVICE_PATH = "/dev/null";

/**
 * Change kind for a summary row shown before the full patch arrives. Numstat cannot tell
 * modifications from tracked additions or deletions, so those stay unknown (null).
 */
export const summaryFileChangeType = (file: Pick<RunWorktreeDiffFileStat, "path" | "previousPath">): ChangeTypes | null => {
  if (file.previousPath === NULL_DEVICE_PATH) return "new";
  if (file.previousPath && file.previousPath !== file.path) return "rename-changed";
  return null;
};

export const normalizeDiffPathSegment = (value: string) =>
  value.replace(/\\/g, "/").replace(/^a\//, "").replace(/^b\//, "").trim();

const diffFilePaths = (file: Pick<FileDiffMetadata, "name" | "prevName">) =>
  [file.name, file.prevName]
    .filter((path): path is string => Boolean(path))
    .map(normalizeDiffPathSegment);

export const diffFileMatchesPath = (
  file: Pick<FileDiffMetadata, "name" | "prevName">,
  targetPath: string | null | undefined,
): boolean => {
  const target = targetPath ? normalizeDiffPathSegment(targetPath) : "";
  if (!target) {
    return false;
  }
  return diffFilePaths(file).some(
    (path) => path === target || path.endsWith(`/${target}`) || target.endsWith(`/${path}`),
  );
};

export const diffFileMatchesQuery = (
  file: Pick<FileDiffMetadata, "name" | "prevName">,
  query: string,
): boolean => {
  const normalizedQuery = normalizeDiffPathSegment(query).toLowerCase();
  return Boolean(normalizedQuery) && diffFilePaths(file).some((path) => path.toLowerCase().includes(normalizedQuery));
};

export const looksLikeGitDiff = (value: string) => {
  const trimmed = value.trimStart();
  return trimmed.startsWith("diff --git ") || trimmed.startsWith("--- ") || trimmed.startsWith("@@ ");
};

export const parseGitDiffFiles = (diffText: string): FileDiffMetadata[] => {
  const patchStart = diffText.trimStart();
  if (!patchStart || !looksLikeGitDiff(patchStart)) {
    return [];
  }
  const patchText = patchStart.startsWith("@@ ") ? `--- a/changes.diff\n+++ b/changes.diff\n${patchStart}` : diffText;
  return parsePatchFiles(patchText, { throwOnError: true }).flatMap((patch) => patch.files);
};

/** Number of distinct files in a unified/git diff (0 if empty or unparseable). */
export const countChangedFilesInDiff = (diffText: string): number => {
  const trimmed = diffText.trim();
  if (!trimmed) {
    return 0;
  }
  if (looksLikeGitDiff(trimmed)) {
    try {
      return parseGitDiffFiles(diffText).length;
    } catch {
      /* fall through */
    }
  }
  const matches = trimmed.match(/^diff --git /gm);
  return matches?.length ?? 0;
};

export type GitDiffFileStat = {
  path: string;
  additions: number;
  deletions: number;
};

const formatDiffPath = (file: FileDiffMetadata) => file.name || "Unknown file";

export const summarizeDiffStats = (
  diffText: string,
): {
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  files: GitDiffFileStat[];
} => {
  const trimmed = diffText.trim();
  if (!trimmed || !looksLikeGitDiff(trimmed)) {
    return { totalFiles: 0, totalAdditions: 0, totalDeletions: 0, files: [] };
  }

  try {
    const parsedFiles = parseGitDiffFiles(diffText);
    const files = parsedFiles.map((file) => {
      const additions = file.hunks.reduce((count, hunk) => count + hunk.additionLines, 0);
      const deletions = file.hunks.reduce((count, hunk) => count + hunk.deletionLines, 0);
      return {
        path: formatDiffPath(file),
        additions,
        deletions,
      };
    });

    return {
      totalFiles: files.length,
      totalAdditions: files.reduce((sum, file) => sum + file.additions, 0),
      totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
      files,
    };
  } catch {
    return { totalFiles: 0, totalAdditions: 0, totalDeletions: 0, files: [] };
  }
};
