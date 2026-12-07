import { parsePatchFiles, type ChangeTypes, type FileDiffMetadata } from "@pierre/diffs";
import type { RunWorktreeDiffFileStat } from "@buildwarden/shared";
import { looksLikeGitDiff, normalizeDiffPathSegment } from "./git-diff-detect";

export {
  countChangedFilesInDiff,
  looksLikeGitDiff,
  normalizeDiffPathSegment,
  summarizeDiffStats,
  type GitDiffFileStat,
} from "./git-diff-detect";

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

export const parseGitDiffFiles = (diffText: string): FileDiffMetadata[] => {
  const patchStart = diffText.trimStart();
  if (!patchStart || !looksLikeGitDiff(patchStart)) {
    return [];
  }
  const patchText = patchStart.startsWith("@@ ") ? `--- a/changes.diff\n+++ b/changes.diff\n${patchStart}` : diffText;
  return parsePatchFiles(patchText, { throwOnError: true }).flatMap((patch) => patch.files);
};
