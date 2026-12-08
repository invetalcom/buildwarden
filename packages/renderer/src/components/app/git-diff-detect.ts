import { unquoteGitPath } from "@buildwarden/shared";

export type GitDiffFileStat = {
  path: string;
  additions: number;
  deletions: number;
};

const NULL_DEVICE_PATH = "/dev/null";

const normalizeStrippedDiffPath = (value: string) => value.replace(/\\/g, "/").trim();

export const normalizeDiffPathSegment = (value: string) =>
  normalizeStrippedDiffPath(value).replace(/^(?:a|b)\//, "");

export const looksLikeGitDiff = (value: string) => {
  const trimmed = value.trimStart();
  return trimmed.startsWith("diff --git ") || trimmed.startsWith("--- ") || trimmed.startsWith("@@ ");
};

const QUOTED_DIFF_NEW_PATH = /"b\/((?:[^"\\]|\\.)*)"$/;

const parseDiffHeaderPath = (raw: string, gitPrefix?: "a/" | "b/"): string => {
  const withoutTab = raw.split("\t")[0] ?? raw;
  const trimmed = withoutTab.trim();
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
    ? unquoteGitPath(trimmed.slice(1, -1))
    : trimmed;
  if (unquoted === NULL_DEVICE_PATH) return NULL_DEVICE_PATH;
  const normalized = normalizeStrippedDiffPath(unquoted);
  return gitPrefix && normalized.startsWith(gitPrefix) ? normalized.slice(gitPrefix.length) : normalized;
};

const parseGitDiffLinePath = (line: string): string => {
  const quoted = QUOTED_DIFF_NEW_PATH.exec(line);
  if (quoted) {
    return normalizeStrippedDiffPath(unquoteGitPath(quoted[1] ?? ""));
  }
  const rest = line.slice("diff --git ".length).trim();
  const half = (rest.length - 1) / 2;
  if (
    Number.isInteger(half)
    && rest.startsWith("a/")
    && rest.slice(half, half + 3) === " b/"
    && rest.slice(2, half) === rest.slice(half + 3)
  ) {
    return normalizeStrippedDiffPath(rest.slice(half + 3));
  }
  const bMarker = rest.lastIndexOf(" b/");
  if (bMarker >= 0) {
    return normalizeStrippedDiffPath(rest.slice(bMarker + 3));
  }
  const parts = rest.split(" ");
  return normalizeDiffPathSegment(parts[parts.length - 1] ?? "");
};

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const parseDiffStatEntries = (
  diffText: string,
): Array<{ path: string; prevPath: string; additions: number; deletions: number }> => {
  const trimmed = diffText.trim();
  if (!trimmed || !looksLikeGitDiff(trimmed)) {
    return [];
  }

  const files: Array<{ path: string; prevPath: string; additions: number; deletions: number }> = [];
  let current: { path: string; prevPath: string; additions: number; deletions: number } | null = null;
  let oldRemaining = 0;
  let newRemaining = 0;
  const inHunk = () => oldRemaining > 0 || newRemaining > 0;

  const ensureFile = (fallbackPath: string) => {
    if (!current) {
      current = { path: fallbackPath, prevPath: "", additions: 0, deletions: 0 };
      files.push(current);
    }
    return current;
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (inHunk()) {
      if (rawLine.startsWith("+")) {
        if (current) current.additions += 1;
        if (newRemaining > 0) newRemaining -= 1;
        continue;
      }
      if (rawLine.startsWith("-")) {
        if (current) current.deletions += 1;
        if (oldRemaining > 0) oldRemaining -= 1;
        continue;
      }
      if (rawLine.startsWith(" ")) {
        if (oldRemaining > 0) oldRemaining -= 1;
        if (newRemaining > 0) newRemaining -= 1;
        continue;
      }
      if (rawLine.startsWith("\\")) {
        continue;
      }
      // Malformed or truncated hunk: exit hunk mode and parse as header.
      oldRemaining = 0;
      newRemaining = 0;
    }

    if (rawLine.startsWith("diff --git ")) {
      current = { path: parseGitDiffLinePath(rawLine), prevPath: "", additions: 0, deletions: 0 };
      files.push(current);
      continue;
    }
    if (rawLine.startsWith("rename to ")) {
      const file = ensureFile("");
      file.path = parseDiffHeaderPath(rawLine.slice("rename to ".length));
      continue;
    }
    if (rawLine.startsWith("rename from ")) {
      const file = ensureFile("");
      file.prevPath = parseDiffHeaderPath(rawLine.slice("rename from ".length));
      continue;
    }
    if (rawLine.startsWith("--- ")) {
      const prev = parseDiffHeaderPath(rawLine.slice(4), "a/");
      if (!current || (current.prevPath && current.path && current.additions + current.deletions > 0)) {
        current = { path: "", prevPath: prev === NULL_DEVICE_PATH ? "" : prev, additions: 0, deletions: 0 };
        files.push(current);
      } else if (prev !== NULL_DEVICE_PATH) {
        current.prevPath = prev;
      }
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const next = parseDiffHeaderPath(rawLine.slice(4), "b/");
      const file = ensureFile("");
      if (next !== NULL_DEVICE_PATH) {
        file.path = next;
      } else if (!file.path && file.prevPath) {
        file.path = file.prevPath;
      }
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(rawLine);
    if (hunkMatch) {
      ensureFile("changes.diff");
      oldRemaining = hunkMatch[2] === undefined ? 1 : Number.parseInt(hunkMatch[2], 10);
      newRemaining = hunkMatch[4] === undefined ? 1 : Number.parseInt(hunkMatch[4], 10);
    }
  }

  return files;
};

/**
 * Lightweight unified-diff stat parser with zero `@pierre/diffs` dependency so Run, Chat, and
 * Project pages do not pull the full diff renderer chunk just to count changed lines or files.
 */
export const summarizeDiffStats = (
  diffText: string,
): {
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  files: GitDiffFileStat[];
} => {
  const files = parseDiffStatEntries(diffText);
  const stats: GitDiffFileStat[] = files.map((file) => ({
    path: file.path || file.prevPath || "Unknown file",
    additions: file.additions,
    deletions: file.deletions,
  }));

  return {
    totalFiles: stats.length,
    totalAdditions: stats.reduce((sum, file) => sum + file.additions, 0),
    totalDeletions: stats.reduce((sum, file) => sum + file.deletions, 0),
    files: stats,
  };
};

/** Number of distinct files in a unified/git diff (0 if empty or unparseable). */
export const countChangedFilesInDiff = (diffText: string): number => {
  const trimmed = diffText.trim();
  if (!trimmed) {
    return 0;
  }
  if (looksLikeGitDiff(trimmed)) {
    const count = summarizeDiffStats(diffText).totalFiles;
    if (count > 0) return count;
  }
  const matches = trimmed.match(/^diff --git /gm);
  return matches?.length ?? 0;
};

/** Checks whether a unified diff touches `targetPath` (or its rename source) without loading `@pierre/diffs`. */
export const diffTextHasFilePath = (diffText: string, targetPath: string | null | undefined): boolean => {
  const target = targetPath ? normalizeDiffPathSegment(targetPath) : "";
  if (!target || !diffText.trim()) return false;
  const matches = (candidate: string | undefined): boolean => {
    if (!candidate) return false;
    const path = normalizeDiffPathSegment(candidate);
    return path === target || path.endsWith(`/${target}`) || target.endsWith(`/${path}`);
  };
  return parseDiffStatEntries(diffText).some((file) => matches(file.path) || matches(file.prevPath));
};
