import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { execFile, spawn } from "node:child_process";
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";
import { isTextLikeFileName, type HarnessToolContext, type RunMode, type RunToolCall, type RunToolDefinition, type RunToolName, type RunToolResult, type ShellApprovalDecision } from "@buildwarden/shared";
import { compileShellAllowlistRegExes } from "./shell-allowlist";

const MAX_FILE_BYTES = 120_000;
const MAX_OUTPUT_CHARS = 16_000;
const MAX_LIST_ENTRIES = 400;
const MAX_SEARCH_MATCHES = 80;
const SEARCH_CONTEXT_RADIUS = 2;
/** Cap in-memory shell capture so very chatty commands do not grow without bound while streaming. */
const MAX_SHELL_STREAM_RAW_CHARS = MAX_OUTPUT_CHARS * 2;
const SHELL_STREAM_THROTTLE_MS = 75;
const SUSPICIOUS_WRITE_PLACEHOLDER_PATTERNS = [
  /^<updated>$/i,
  /^<insert.*>$/i,
  /^<replace.*>$/i,
  /^todo$/i,
  /^tbd$/i,
  /^same as above$/i,
  /^unchanged$/i,
];

export const buildAgentShellEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const hasCiKey = Object.keys(env).some((key) => key.toLowerCase() === "ci");
  if (!hasCiKey) {
    env.CI = "true";
  }
  return env;
};

const TOOL_DEFINITIONS: RunToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a UTF-8 text file from the run workspace. Use this before editing files. Pass optional 1-based startLine/endLine to inspect a focused range of a large file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the workspace root." },
        startLine: { type: ["number", "null"], description: "Optional 1-based first line to read." },
        endLine: { type: ["number", "null"], description: "Optional 1-based final line to read, inclusive." },
      },
      required: ["path", "startLine", "endLine"],
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    description: "Create or replace a UTF-8 text file in the run workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the workspace root." },
        content: { type: "string", description: "Full file content to write." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_file",
    description: "Replace exact literal text in an existing file, or create a new file when old_string is empty.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path relative to the workspace root." },
        old_string: { type: "string", description: "Exact literal text to replace. Use empty string to create a new file." },
        new_string: { type: "string", description: "Replacement text, or full file contents when creating a new file." },
        expected_replacements: { type: "number", description: "Exact number of replacements expected.", minimum: 1 },
      },
      required: ["file_path", "old_string", "new_string", "expected_replacements"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_file",
    description: "Delete a file or directory inside the run workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the workspace root." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_files",
    description: "List files in the run workspace, optionally below a relative subdirectory.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: ["string", "null"], description: "Optional relative directory path." },
        maxEntries: { type: ["number", "null"], description: "Optional result cap." },
      },
      required: ["path", "maxEntries"],
      additionalProperties: false,
    },
  },
  {
    name: "search_repo",
    description: "Search text in the run workspace and return matching files and lines.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Plain text or regex-like query." },
        path: { type: ["string", "null"], description: "Optional relative search root." },
        maxMatches: { type: ["number", "null"], description: "Optional result cap." },
      },
      required: ["query", "path", "maxMatches"],
      additionalProperties: false,
    },
  },
  {
    name: "run_shell",
    description: "Run a safe non-interactive repo-local command for inspection or validation, such as git status, git diff, ls, pwd, rg, pnpm test, or npm run lint.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "A safe repo-local command." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
];

const TOOL_ALLOWLIST_BY_MODE: Record<RunMode, Set<RunToolDefinition["name"]>> = {
  code: new Set(["read_file", "write_file", "edit_file", "delete_file", "list_files", "search_repo", "run_shell"]),
  plan: new Set(["read_file", "list_files", "search_repo", "run_shell"]),
  ask: new Set(["read_file", "list_files", "search_repo", "run_shell"]),
};

/** Max characters stored for the activity-log unified diff preview (metadata). */
const MAX_WRITE_FILE_DIFF_CHARS = 100_000;

/**
 * Normalize text so line-based diff matches human intent: disk often has CRLF (Windows)
 * while model output uses LF, which would otherwise make every line look changed.
 */
const normalizeTextForDiff = (value: string): string =>
  value.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");

const buildWriteFileUnifiedDiff = (
  posixPath: string,
  oldContent: string | null,
  newContent: string,
): string | null => {
  if (newContent.length > MAX_FILE_BYTES) {
    return null;
  }
  if (oldContent !== null && oldContent.length > MAX_FILE_BYTES) {
    return null;
  }
  if (oldContent !== null && oldContent === newContent) {
    return null;
  }

  const path = posixPath.replace(/\\/g, "/");
  const normalizedNew = normalizeTextForDiff(newContent);
  const newLines = normalizedNew.split("\n");

  let diff: string;
  if (oldContent === null) {
    diff = `diff --git a/${path} b/${path}\n`;
    diff += "new file mode 100644\n";
    diff += "--- /dev/null\n";
    diff += `+++ b/${path}\n`;
    diff += `@@ -0,0 +1,${newLines.length} @@\n`;
    for (const line of newLines) {
      diff += `+${line}\n`;
    }
  } else {
    const normalizedOld = normalizeTextForDiff(oldContent);
    if (normalizedOld === normalizedNew) {
      return null;
    }
    const patchBody = createTwoFilesPatch(`a/${path}`, `b/${path}`, normalizedOld, normalizedNew, "", "", {
      context: 3,
      headerOptions: FILE_HEADERS_ONLY,
      stripTrailingCr: true,
    });
    if (!patchBody?.trim()) {
      return null;
    }
    diff = `diff --git a/${path} b/${path}\n${patchBody}`;
  }

  if (diff.length > MAX_WRITE_FILE_DIFF_CHARS) {
    return `${diff.slice(0, MAX_WRITE_FILE_DIFF_CHARS)}\n# ... diff truncated for display\n`;
  }
  return diff;
};

const truncate = (value: string, maxChars = MAX_OUTPUT_CHARS) =>
  value.length <= maxChars ? value : `${value.slice(0, maxChars)}\n... output truncated ...`;

const isTextFile = (path: string) => isTextLikeFileName(path);

const toPosix = (value: string) => value.replaceAll("\\", "/");

const detectLineEnding = (value: string) => (value.includes("\r\n") ? "\r\n" : "\n");

const countOccurrences = (haystack: string, needle: string) => {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let index = 0;
  while (true) {
    const nextIndex = haystack.indexOf(needle, index);
    if (nextIndex === -1) {
      return count;
    }
    count += 1;
    index = nextIndex + needle.length;
  }
};

const isSuspiciousWritePlaceholder = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  return SUSPICIOUS_WRITE_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
};

const validateWriteFileRequest = ({
  rel,
  content,
  previousContent,
  wasReadEarlier,
}: {
  rel: string;
  content: string;
  previousContent: string | null;
  wasReadEarlier: boolean;
}) => {
  if (previousContent === null) {
    return;
  }

  const trimmed = content.trim();
  if (!wasReadEarlier) {
    throw new Error(`Refusing to overwrite existing file ${rel} before it has been read in this run. Use read_file first.`);
  }
  if (!trimmed) {
    throw new Error(`Refusing to overwrite existing file ${rel} with empty content.`);
  }
  if (isSuspiciousWritePlaceholder(trimmed)) {
    throw new Error(`Refusing to overwrite existing file ${rel} with placeholder content (${JSON.stringify(trimmed)}).`);
  }

  const previousTrimmedLength = previousContent.trim().length;
  const nextTrimmedLength = trimmed.length;
  if (previousTrimmedLength >= 200) {
    const minimumExpectedLength = Math.max(32, Math.floor(previousTrimmedLength * 0.05));
    if (nextTrimmedLength < minimumExpectedLength) {
      throw new Error(
        `Refusing to overwrite existing file ${rel} with suspiciously small content (${nextTrimmedLength} chars vs ${previousTrimmedLength} previously).`,
      );
    }
  }
};

const formatRelativePathHint = (inputPath: string) => {
  const trimmed = inputPath.trim();
  return trimmed ? trimmed : ".";
};

const isMissingPathError = (error: unknown): error is NodeJS.ErrnoException =>
  Boolean(error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT");

const findNearestExistingAncestor = async (
  root: string,
  inputPath: string,
): Promise<{ absolutePath: string; relativePath: string } | null> => {
  const normalized = formatRelativePathHint(inputPath);
  const segments = normalized
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter(Boolean);

  for (let index = segments.length; index >= 0; index -= 1) {
    const candidateRel = index === 0 ? "." : segments.slice(0, index).join("/");
    const candidateAbs = resolveWorktreePath(root, candidateRel);
    try {
      await stat(candidateAbs);
      return {
        absolutePath: candidateAbs,
        relativePath: toPosix(relative(root, candidateAbs)) || ".",
      };
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      throw error;
    }
  }

  return null;
};

const listImmediateEntries = async (target: string, root: string, limit = 24): Promise<string[]> => {
  const children = await readdir(target, { withFileTypes: true });
  return children
    .filter((child) => child.name !== ".git" && child.name !== "node_modules")
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, limit)
    .map((child) => {
      const fullPath = resolve(target, child.name);
      const rel = toPosix(relative(root, fullPath)) || child.name;
      return child.isDirectory() ? `${rel}/` : rel;
    });
};

const buildMissingPathMessage = async (root: string, kind: "file" | "directory", inputPath: string) => {
  const lines = [
    `${kind === "file" ? "File" : "Directory"} not found in the run workspace: ${formatRelativePathHint(inputPath)}.`,
    "Paths must be relative to the workspace root.",
    "If the exact location is unknown, call list_files on . or a confirmed parent directory before retrying.",
  ];

  const nearest = await findNearestExistingAncestor(root, inputPath);
  if (!nearest) {
    return lines.join(" ");
  }

  const nearestStat = await stat(nearest.absolutePath);
  if (!nearestStat.isDirectory()) {
    lines.push(`Nearest existing parent: ${nearest.relativePath}`);
    return lines.join(" ");
  }

  const siblings = await listImmediateEntries(nearest.absolutePath, root);
  lines.push(`Nearest existing parent: ${nearest.relativePath}`);
  if (siblings.length > 0) {
    lines.push(`Entries there: ${siblings.join(", ")}`);
  }
  return lines.join(" ");
};

const buildDisallowedShellOperatorsMessage = (command: string) => {
  const trimmed = command.trim();
  const guidance: string[] = [
    "Shell command contains disallowed operators.",
    "Run a single repo-local command only; do not use cd, &&, |, ;, redirection, or backticks.",
    "BuildWarden already runs run_shell from the workspace root.",
  ];

  if (/\bcd\b/i.test(trimmed)) {
    guidance.push("Drop the leading cd and run the target command directly.");
  }
  if (process.platform === "win32" && /(?:^|[\\/])gradlew(?:\.bat)?\b/i.test(trimmed)) {
    guidance.push('On Windows, prefer ".\\\\gradlew.bat test -q" over "./gradlew test -q".');
  }

  return guidance.join(" ");
};

type ShellScanState = { quote: "'" | '"' | null; escaped: boolean };
type ShellScanResult = { state: ShellScanState; operator?: string };

const isShellSingleQuote = (char: string | undefined, platform: NodeJS.Platform): boolean =>
  char === "'" || (platform === "win32" && (char === "\u2018" || char === "\u2019" || char === "\u201A" || char === "\u201B"));

const isShellDoubleQuote = (char: string | undefined, platform: NodeJS.Platform): boolean =>
  char === '"' || (platform === "win32" && (char === "\u201C" || char === "\u201D" || char === "\u201E"));

const scanShellCharacter = (
  state: ShellScanState,
  char: string,
  next: string | undefined,
  platform: NodeJS.Platform,
): ShellScanResult => {
  if (char === "\n" || char === "\r") {
    return { state, operator: char };
  }
  if (state.escaped) {
    return { state: { ...state, escaped: false } };
  }
  const backslashEscapes = platform !== "win32";
  if (state.quote === "'") {
    // Neither POSIX shells nor PowerShell treat backslash as an escape inside single quotes.
    return { state: { ...state, quote: isShellSingleQuote(char, platform) ? null : "'" } };
  }
  if (state.quote === '"') {
    if (backslashEscapes && char === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`")) {
      return { state: { ...state, escaped: true } };
    }
    if (char === "$" && next === "(") {
      return { state, operator: "$(" };
    }
    if (char === "`") {
      return { state, operator: char };
    }
    return { state: { ...state, quote: isShellDoubleQuote(char, platform) ? null : '"' } };
  }
  if (backslashEscapes && char === "\\") {
    return { state: { ...state, escaped: true } };
  }
  if (isShellSingleQuote(char, platform)) {
    return { state: { ...state, quote: "'" } };
  }
  if (isShellDoubleQuote(char, platform)) {
    return { state: { ...state, quote: '"' } };
  }
  if ((char === "&" && next === "&") || (char === "|" && next === "|")) {
    return { state, operator: `${char}${next}` };
  }
  if (char === "$" && (next === "(" || isShellSingleQuote(next, platform) || isShellDoubleQuote(next, platform))) {
    return { state, operator: `${char}${next}` };
  }
  if (platform === "win32") {
    if (char === "@" && next === "(") {
      return { state, operator: "@(" };
    }
    if (["(", ")", "{", "}"].includes(char)) {
      return { state, operator: char };
    }
  }
  if (["&", "|", ";", ">", "<", "`"].includes(char)) {
    return { state, operator: char };
  }
  return { state };
};

export const findDisallowedShellOperator = (
  command: string,
  platform: NodeJS.Platform = process.platform,
): { operator: string; index: number } | null => {
  let state: ShellScanState = { quote: null, escaped: false };
  for (let index = 0; index < command.length; index += 1) {
    const result = scanShellCharacter(state, command[index]!, command[index + 1], platform);
    if (result.operator) {
      return { operator: result.operator, index };
    }
    state = result.state;
  }
  if (state.quote) {
    return { operator: state.quote, index: command.length - 1 };
  }
  if (state.escaped) {
    return { operator: "\\", index: command.length - 1 };
  }
  return null;
};

const formatNumberedLines = (content: string, lineNumberOffset = 0) =>
  content
    .split(/\r?\n/)
    .map((line, index) => `${lineNumberOffset + index + 1}|${line}`)
    .join("\n");

const isWithinRoot = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === "" || (rel.split(/[\\/]/)[0] !== ".." && !isAbsolute(rel));
};

const resolveWorktreePath = (root: string, inputPath: string) => {
  const target = resolve(root, inputPath || ".");
  if (!isWithinRoot(root, target)) {
    throw new Error(`Path escapes the run workspace: ${inputPath}`);
  }
  return target;
};

/**
 * The worktree's `.git` entry (a file in linked worktrees) and everything below it, in any letter case.
 * Names that only the file system maps to `.git`, such as the 8.3 short name `GIT~1` on Windows, are
 * caught by comparing file identity with the real `.git` entry.
 */
const isGitInternalEntry = async (root: string, relativePosixPath: string): Promise<boolean> => {
  const firstSegment = relativePosixPath.split("/")[0] ?? "";
  if (firstSegment.toLowerCase() === ".git") {
    return true;
  }
  const [entry, gitEntry] = await Promise.all([
    lstat(join(root, firstSegment), { bigint: true }).catch(() => null),
    lstat(join(root, ".git"), { bigint: true }).catch(() => null),
  ]);
  return Boolean(entry && gitEntry && entry.ino !== 0n && entry.ino === gitEntry.ino && entry.dev === gitEntry.dev);
};

/** Real path of `target`, resolved through its nearest existing ancestor when it does not exist yet. */
const realpathOfNearestExisting = async (target: string): Promise<string> => {
  const missingSegments: string[] = [];
  let current = target;
  for (;;) {
    try {
      return join(await realpath(current), ...missingSegments.reverse());
    } catch (error) {
      const parent = dirname(current);
      if (!isMissingPathError(error) || parent === current) {
        throw error;
      }
      // realpath also fails with ENOENT for a link whose target is missing; writing would follow it.
      const entry = await lstat(current).catch((lstatError: unknown) => {
        if (isMissingPathError(lstatError)) return null;
        throw lstatError;
      });
      if (entry) {
        throw new Error(`Path goes through a broken link and cannot be verified: ${current}`);
      }
      missingSegments.push(basename(current));
      current = parent;
    }
  }
};

/**
 * Like {@link isGitInternalEntry}, and also blocks links inside the workspace such as `alias -> .git`:
 * containment accepts them because `.git` is inside the workspace, so the real target is checked too.
 */
const isGitInternalTarget = async (root: string, relativePosixPath: string, target: string): Promise<boolean> => {
  if (await isGitInternalEntry(root, relativePosixPath)) {
    return true;
  }
  const realRelativePath = toPosix(relative(await realpath(root), await realpathOfNearestExisting(target)));
  return realRelativePath.split("/")[0]?.toLowerCase() === ".git";
};

/** Dependency directories that BuildWarden links into worktrees from the project repository. */
const SHARED_DEPENDENCY_LINK_NAMES = ["node_modules"] as const;

/**
 * Project repository of a linked worktree, read from the worktree's `.git` file and the `commondir`
 * file Git keeps for it. Null for a regular checkout, whose `.git` is a directory.
 */
const readLinkedWorktreeRepositoryRoot = async (worktreeRoot: string): Promise<string | null> => {
  try {
    const gitDirLine = /^gitdir:\s*(.+)$/m.exec(await readFile(join(worktreeRoot, ".git"), "utf8"))?.[1]?.trim();
    if (!gitDirLine) {
      return null;
    }
    const gitDir = resolve(worktreeRoot, gitDirLine);
    const commonDir = resolve(gitDir, (await readFile(join(gitDir, "commondir"), "utf8")).trim());
    return dirname(commonDir);
  } catch {
    return null;
  }
};

/**
 * Real targets of the dependency links BuildWarden created: a link counts only when this is a linked
 * worktree and the link points at the same directory in its project repository. A link the repository
 * or agent created, such as `node_modules -> ~`, must not widen what reads can reach.
 */
const listTrustedDependencyLinkTargets = async (root: string): Promise<string[]> => {
  const repositoryRoot = await readLinkedWorktreeRepositoryRoot(root);
  if (!repositoryRoot) {
    return [];
  }
  const targets: string[] = [];
  for (const linkName of SHARED_DEPENDENCY_LINK_NAMES) {
    try {
      const linkPath = join(root, linkName);
      if (!(await lstat(linkPath)).isSymbolicLink()) {
        continue;
      }
      const [linkTarget, expectedTarget] = await Promise.all([realpath(linkPath), realpath(join(repositoryRoot, linkName))]);
      if (relative(expectedTarget, linkTarget) === "") {
        targets.push(linkTarget);
      }
    } catch {
      // No shared dependency link in this workspace.
    }
  }
  return targets;
};

/**
 * Lexical containment misses symbolic links and junctions, which can point anywhere. Writes must stay
 * inside the real workspace, which also keeps them out of the project's shared `node_modules`. Reads may
 * additionally follow BuildWarden's shared dependency links so the agent can inspect installed packages.
 */
const resolveContainedWorktreePath = async (root: string, inputPath: string, access: "read" | "write"): Promise<string> => {
  const target = resolveWorktreePath(root, inputPath);
  const allowedRoots = [await realpath(root)];
  if (access === "read") {
    allowedRoots.push(...(await listTrustedDependencyLinkTargets(root)));
  }
  const realTarget = await realpathOfNearestExisting(target);
  if (!allowedRoots.some((allowedRoot) => isWithinRoot(allowedRoot, realTarget))) {
    throw new Error(`Path resolves outside the run workspace through a link: ${inputPath}`);
  }
  return target;
};

const normalizeLineBound = (value: unknown): number | null => {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1) {
    throw new Error("read_file line bounds must be positive 1-based integers.");
  }
  return numeric;
};

const readFilePreview = async (
  path: string,
  options?: {
    startLine?: number | null;
    endLine?: number | null;
  },
) => {
  const file = await readFile(path, "utf8");
  const lines = file.split(/\r?\n/);
  const startLine = options?.startLine ?? null;
  const endLine = options?.endLine ?? null;
  if (startLine === null && endLine === null) {
    return {
      content: truncate(formatNumberedLines(file)),
      lineStart: 1,
      lineEnd: lines.length,
      totalLines: lines.length,
      truncated: formatNumberedLines(file).length > MAX_OUTPUT_CHARS,
    };
  }

  const resolvedStart = startLine ?? 1;
  const resolvedEnd = endLine ?? Math.min(lines.length, resolvedStart + 199);
  if (resolvedEnd < resolvedStart) {
    throw new Error("read_file endLine must be greater than or equal to startLine.");
  }
  const clampedStart = Math.min(resolvedStart, Math.max(lines.length, 1));
  const clampedEnd = Math.min(resolvedEnd, lines.length);
  const selected = lines.slice(clampedStart - 1, clampedEnd).join("\n");
  const numbered = formatNumberedLines(selected, clampedStart - 1);
  return {
    content: truncate(numbered),
    lineStart: clampedStart,
    lineEnd: clampedEnd,
    totalLines: lines.length,
    truncated: numbered.length > MAX_OUTPUT_CHARS || resolvedEnd > clampedEnd,
  };
};

const createSearchMatcher = (query: string): RegExp => {
  try {
    return new RegExp(query, "i");
  } catch {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(escaped, "i");
  }
};

const listFilesRecursive = async (root: string, currentPath: string, entries: string[], maxEntries: number): Promise<void> => {
  const children = await readdir(currentPath, { withFileTypes: true });

  for (const child of children) {
    if (entries.length >= maxEntries) {
      return;
    }

    if (child.name === ".git" || child.name === "node_modules") {
      continue;
    }

    const fullPath = resolve(currentPath, child.name);
    const relativePath = toPosix(relative(root, fullPath));

    entries.push(relativePath || ".");
    if (child.isDirectory()) {
      await listFilesRecursive(root, fullPath, entries, maxEntries);
    }
  }
};

type SearchRepoHit = { lineNumber: number; excerpt: string };

type RipgrepJsonEvent = {
  type?: "match" | "context" | string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
  };
};

const searchRepoFile = async (fullPath: string, matcher: RegExp, maxMatches: number): Promise<SearchRepoHit[]> => {
  const fileStat = await stat(fullPath);
  if (fileStat.size > MAX_FILE_BYTES) {
    return [];
  }
  const lines = (await readFile(fullPath, "utf8")).split(/\r?\n/);
  const hits: SearchRepoHit[] = [];
  for (let index = 0; index < lines.length && hits.length < maxMatches; index += 1) {
    if (!matcher.test(lines[index] ?? "")) {
      continue;
    }
    const start = Math.max(0, index - SEARCH_CONTEXT_RADIUS);
    const end = Math.min(lines.length - 1, index + SEARCH_CONTEXT_RADIUS);
    const excerpt = lines
      .slice(start, end + 1)
      .map((line, excerptIndex) => `${start + excerptIndex + 1}|${line}`)
      .join("\n");
    hits.push({ lineNumber: index + 1, excerpt });
  }
  return hits;
};

const searchRepoWithRipgrep = async (
  root: string,
  query: string,
  maxMatches: number,
): Promise<Map<string, SearchRepoHit[]> | null> => {
  const fixedString = (() => {
    try {
      new RegExp(query, "i");
      return false;
    } catch {
      return true;
    }
  })();
  const args = [
    "--json",
    "--ignore-case",
    "--line-number",
    "--context",
    String(SEARCH_CONTEXT_RADIUS),
    "--hidden",
    "--glob",
    "!.git/**",
    "--glob",
    "!node_modules/**",
    ...(fixedString ? ["--fixed-strings"] : []),
    "--",
    query,
    ".",
  ];

  return await new Promise((resolveSearch) => {
    const child = spawn("rg", args, {
      cwd: root,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const matchingLines = new Map<string, number[]>();
    const contextLines = new Map<string, Map<number, string>>();
    let pending = "";
    let totalMatches = 0;
    let reachedLimit = false;
    let unavailable = false;
    let cappedMatch: { path: string; lineNumber: number } | null = null;

    const stopAtLimit = () => {
      reachedLimit = true;
      child.kill();
    };

    const consumeLine = (rawLine: string) => {
      if (!rawLine || reachedLimit) {
        return;
      }
      let event: RipgrepJsonEvent;
      try {
        event = JSON.parse(rawLine) as RipgrepJsonEvent;
      } catch {
        return;
      }
      if (event.type === "end" && cappedMatch) {
        stopAtLimit();
        return;
      }
      if (event.type !== "match" && event.type !== "context") {
        return;
      }
      const rawPath = event.data?.path?.text;
      const lineNumber = event.data?.line_number;
      if (!rawPath || typeof lineNumber !== "number") {
        return;
      }
      const path = toPosix(rawPath).replace(/^\.\//, "");
      const lineText = (event.data?.lines?.text ?? "").replace(/\r?\n$/, "");
      const lines = contextLines.get(path) ?? new Map<number, string>();
      lines.set(lineNumber, lineText);
      contextLines.set(path, lines);

      if (cappedMatch) {
        if (path !== cappedMatch.path || lineNumber >= cappedMatch.lineNumber + SEARCH_CONTEXT_RADIUS) {
          stopAtLimit();
        }
        return;
      }

      if (event.type === "match") {
        const matches = matchingLines.get(path) ?? [];
        matches.push(lineNumber);
        matchingLines.set(path, matches);
        totalMatches += 1;
        if (totalMatches >= maxMatches) {
          cappedMatch = { path, lineNumber };
        }
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        consumeLine(line);
      }
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      unavailable = error.code === "ENOENT";
    });
    child.on("close", (code) => {
      consumeLine(pending);
      if (unavailable || (!reachedLimit && code !== 0 && code !== 1)) {
        resolveSearch(null);
        return;
      }

      const results = new Map<string, SearchRepoHit[]>();
      for (const [path, matches] of matchingLines) {
        const lines = contextLines.get(path) ?? new Map<number, string>();
        results.set(
          path,
          matches.map((lineNumber) => {
            const excerpt: string[] = [];
            for (let line = lineNumber - SEARCH_CONTEXT_RADIUS; line <= lineNumber + SEARCH_CONTEXT_RADIUS; line += 1) {
              const content = lines.get(line);
              if (content !== undefined) {
                excerpt.push(`${line}|${content}`);
              }
            }
            return { lineNumber, excerpt: excerpt.join("\n") };
          }),
        );
      }
      resolveSearch(results);
    });
  });
};

const buildSearchRepoStructuredResult = async (root: string, query: string, maxMatches: number) => {
  const ripgrepHits = await searchRepoWithRipgrep(root, query, maxMatches);
  const fileHits = ripgrepHits ?? new Map<string, SearchRepoHit[]>();
  let totalMatches = [...fileHits.values()].reduce((total, hits) => total + hits.length, 0);

  const visitWithFallback = async (dirPath: string, matcher: RegExp): Promise<void> => {
    if (totalMatches >= maxMatches) {
      return;
    }

    const children = await readdir(dirPath, { withFileTypes: true });
    for (const child of children) {
      if (totalMatches >= maxMatches) {
        return;
      }
      if (child.name === ".git" || child.name === "node_modules") {
        continue;
      }

      const fullPath = resolve(dirPath, child.name);
      if (child.isDirectory()) {
        await visitWithFallback(fullPath, matcher);
        continue;
      }
      if (!isTextFile(fullPath)) {
        continue;
      }

      const rel = toPosix(relative(root, fullPath));
      const hits = await searchRepoFile(fullPath, matcher, maxMatches - totalMatches);
      totalMatches += hits.length;

      if (hits.length > 0) {
        fileHits.set(rel, hits);
      }
    }
  };

  if (ripgrepHits === null) {
    await visitWithFallback(root, createSearchMatcher(query));
  }

  if (fileHits.size === 0) {
    return {
      content: "No matches found.",
      metadata: {
        totalMatches: 0,
        topFiles: [],
      },
    };
  }

  const topFiles = [...fileHits.entries()]
    .map(([path, hits]) => ({ path, hits: hits.length }))
    .sort((a, b) => b.hits - a.hits || a.path.localeCompare(b.path))
    .slice(0, 8);

  const sections = [
    "Top candidate files:",
    ...topFiles.map((entry) => `- ${entry.path} (${entry.hits} hit${entry.hits === 1 ? "" : "s"})`),
    "",
    "Match excerpts:",
    ...[...fileHits.entries()].flatMap(([path, hits]) =>
      hits.map((hit) => [`${path}:${hit.lineNumber}`, hit.excerpt, ""].join("\n")),
    ),
  ];

  return {
    content: truncate(sections.join("\n")),
    metadata: {
      totalMatches,
      topFiles,
    },
  };
};

export type RunToolContextHooks = {
  onShellStream?: (info: { callId: string; command: string; output: string }) => void;
  abortSignal?: AbortSignal;
  onShellCommandStart?: (info: { callId: string; command: string; cancel: (reason?: unknown) => void }) => void;
  onShellCommandEnd?: (info: { callId: string }) => void;
};

const SHELL_ABORT_REASON_CANCELLED_BY_USER = "cancelled-by-user";

type RunToolContextOptions = {
  yoloMode?: boolean;
};

/**
 * BuildWarden's shell policy, for every command an agent runs through BuildWarden: shell operators
 * are refused, allowlisted commands run, and everything else needs the user's approval. Full Access
 * skips all of it. Throws with a message for the agent when the command may not run.
 */
const tokenizeShellWords = (command: string, platform: NodeJS.Platform): string[] => {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const backslashEscapes = platform !== "win32";
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (escaped) {
      current += char;
      inWord = true;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (isShellSingleQuote(char, platform)) quote = null;
      else current += char;
      inWord = true;
      continue;
    }
    if (quote === '"') {
      if (backslashEscapes && char === "\\" && index + 1 < command.length) {
        escaped = true;
      } else if (isShellDoubleQuote(char, platform)) {
        quote = null;
      } else {
        current += char;
      }
      inWord = true;
      continue;
    }
    if (backslashEscapes && char === "\\") {
      escaped = true;
      inWord = true;
      continue;
    }
    if (isShellSingleQuote(char, platform)) {
      quote = "'";
      inWord = true;
      continue;
    }
    if (isShellDoubleQuote(char, platform)) {
      quote = '"';
      inWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
      continue;
    }
    current += char;
    inWord = true;
  }
  if (inWord) words.push(current);
  return words;
};

/**
 * Returns true when an `rg` command contains unquoted or double-quoted shell expansion syntax
 * (`$VAR`, `${...}`, `$'...'`, `$"..."`, or unquoted brace expansion `{...}`) that could expand
 * into `--pre` / `--pre-glob` at shell execution time. Single-quoted patterns and regex end-of-line
 * anchors such as `"foo$"` or `'foo$'` remain auto-allowlisted.
 */
const hasShellExpansionRisk = (command: string, platform: NodeJS.Platform): boolean => {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const backslashEscapes = platform !== "win32";
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    const next = command[index + 1];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (isShellSingleQuote(char, platform)) quote = null;
      continue;
    }
    if (quote === '"') {
      if (backslashEscapes && char === "\\" && next !== undefined) {
        escaped = true;
        continue;
      }
      if (isShellDoubleQuote(char, platform)) {
        quote = null;
        continue;
      }
      if (char === "$" && next !== undefined && /[{A-Za-z0-9_@*?!$#-]/.test(next)) {
        return true;
      }
      continue;
    }
    if (backslashEscapes && char === "\\") {
      escaped = true;
      continue;
    }
    if (isShellSingleQuote(char, platform)) {
      quote = "'";
      continue;
    }
    if (isShellDoubleQuote(char, platform)) {
      quote = '"';
      continue;
    }
    if (char === "$" && next !== undefined && (isShellSingleQuote(next, platform) || isShellDoubleQuote(next, platform) || /[{A-Za-z0-9_@*?!$#-]/.test(next))) {
      return true;
    }
    if (char === "{" || char === "}") {
      return true;
    }
  }
  return false;
};

/**
 * Rejects `rg --pre` / `--pre-glob` (even when split across shell quotes/escapes or hidden behind
 * shell expansions) from auto-allowlisting. Scans every argument without stopping at `--`, because
 * a preceding flag such as `-e` or `--regexp` can consume `--` as its option value while leaving
 * later `--pre` flags active (matching the raw regex allowlist, which also requires approval for
 * `--pre` anywhere in an `rg` command).
 */
export const hasDisallowedRgPreFlag = (command: string, platform: NodeJS.Platform): boolean => {
  const words = tokenizeShellWords(command, platform);
  const executable = (words[0] ?? "").toLowerCase();
  if (executable !== "rg" && executable !== "rg.exe") return false;
  if (hasShellExpansionRisk(command, platform)) return true;
  for (let index = 1; index < words.length; index += 1) {
    const lower = words[index]!.toLowerCase();
    if (lower === "--pre" || lower.startsWith("--pre=") || lower === "--pre-glob" || lower.startsWith("--pre-glob=")) {
      return true;
    }
  }
  return false;
};

export const authorizeShellCommand = async (
  command: string,
  options: {
    requestShellApproval?: (command: string) => Promise<ShellApprovalDecision>;
    shellAllowlistExtra?: string[];
    yoloMode?: boolean;
  },
): Promise<void> => {
  const trimmed = command.trim();
  if (options.yoloMode === true) return;
  if (findDisallowedShellOperator(trimmed)) {
    throw new Error(buildDisallowedShellOperatorsMessage(trimmed));
  }
  if (
    !hasDisallowedRgPreFlag(trimmed, process.platform)
    && compileShellAllowlistRegExes(options.shellAllowlistExtra).some((pattern) => pattern.test(trimmed))
  ) {
    return;
  }
  if (!options.requestShellApproval) {
    throw new Error(
      `Command is not allowed: ${trimmed}. Use built-in safe commands, add regex patterns in Settings → GIT & Workspace → Shell allowlist, or approve when prompted.`,
    );
  }
  const decision = await options.requestShellApproval(trimmed);
  if (decision === "deny") {
    throw new Error(`Command was denied by the user: ${trimmed}`);
  }
};

const runSafeCommand = async (
  worktreePath: string,
  command: string,
  requestShellApproval?: (command: string) => Promise<ShellApprovalDecision>,
  shellAllowlistExtra?: string[],
  options?: {
    onStream?: (info: { command: string; accumulated: string }) => void;
    signal?: AbortSignal;
    yoloMode?: boolean;
  },
): Promise<{ content: string; metadata: Record<string, unknown> }> => {
  const trimmed = command.trim();
  const yoloMode = options?.yoloMode === true;
  await authorizeShellCommand(trimmed, { requestShellApproval, shellAllowlistExtra, yoloMode });

  return await new Promise((resolve) => {
    let settled = false;
    let raw = "";
    let throttleTimer: ReturnType<typeof setTimeout> | undefined;
    let abortSettleTimer: ReturnType<typeof setTimeout> | undefined;
    let killEscalationScheduled = false;
    let lastEmit = 0;
    let child: ReturnType<typeof spawn> | null = null;

    const buildAbortedResult = () => {
      const body = raw.trim();
      const cancelledByUser = options?.signal?.reason === SHELL_ABORT_REASON_CANCELLED_BY_USER;
      const message = cancelledByUser
        ? "Command cancelled by user. The user manually stopped this run_shell command because it appeared stuck. Do not retry it automatically."
        : "Command aborted.";
      return {
        content: truncate(body ? `${body}\n\n${message}` : message),
        metadata: {
          command: trimmed,
          exitCode: null,
          aborted: true,
          ...(cancelledByUser ? { cancelledByUser: true } : {}),
        },
      };
    };

    const emitStream = (force: boolean) => {
      if (settled || !options?.onStream) {
        return;
      }
      const now = Date.now();
      if (!force && now - lastEmit < SHELL_STREAM_THROTTLE_MS) {
        if (!throttleTimer) {
          throttleTimer = setTimeout(() => {
            throttleTimer = undefined;
            emitStream(true);
          }, SHELL_STREAM_THROTTLE_MS - (now - lastEmit));
        }
        return;
      }
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = undefined;
      }
      lastEmit = Date.now();
      const trimmedRaw = raw.trim();
      const accumulated = trimmedRaw ? truncate(trimmedRaw) : "";
      options.onStream({ command: trimmed, accumulated });
    };

    const appendChunk = (chunk: string | Buffer) => {
      if (settled) {
        return;
      }
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      raw += text;
      if (raw.length > MAX_SHELL_STREAM_RAW_CHARS) {
        raw = raw.slice(-MAX_SHELL_STREAM_RAW_CHARS);
      }
      emitStream(false);
    };

    const finish = (result: { content: string; metadata: Record<string, unknown> }) => {
      if (settled) {
        return;
      }
      settled = true;
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = undefined;
      }
      if (abortSettleTimer) {
        clearTimeout(abortSettleTimer);
        abortSettleTimer = undefined;
      }
      options?.signal?.removeEventListener("abort", onAbort);
      child?.stdout?.off("data", appendChunk);
      child?.stderr?.off("data", appendChunk);
      child?.stdout?.resume();
      child?.stderr?.resume();
      resolve(result);
    };

    const terminateShellTree = () => {
      if (!child) return;
      const pid = child.pid;
      if (pid !== undefined && process.platform === "win32") {
        execFile(
          join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
          ["/pid", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: 5_000 },
          (error) => {
            if (error) {
              try { child?.kill("SIGKILL"); } catch { /* ignore */ }
            }
          },
        );
        return;
      }
      if (pid !== undefined && process.platform !== "win32") {
        let groupSignalled = false;
        try {
          process.kill(-pid, "SIGTERM");
          groupSignalled = true;
        } catch {
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
        }
        // Keep the group SIGKILL escalation independent of shell "close": a SIGTERM-ignoring
        // descendant that redirected stdio can outlive the shell's exit.
        if (!killEscalationScheduled) {
          killEscalationScheduled = true;
          const escalationTimer = setTimeout(() => {
            if (groupSignalled) {
              try {
                process.kill(-pid, "SIGKILL");
                return;
              } catch {
                /* Group already exited (ESRCH) or unavailable; fall through only if leader is still alive. */
              }
            }
            if (child && child.exitCode === null && child.signalCode === null) {
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
            }
          }, 750);
          escalationTimer.unref?.();
        }
        return;
      }
      try { child.kill(); } catch { /* ignore */ }
    };

    const onAbort = () => {
      terminateShellTree();
      // If a grandchild holds stdout/stderr open and prevents "close", still unblock the run.
      if (!abortSettleTimer) {
        abortSettleTimer = setTimeout(() => {
          abortSettleTimer = undefined;
          emitStream(true);
          finish(buildAbortedResult());
        }, 2_000);
        abortSettleTimer.unref?.();
      }
    };

    if (options?.signal?.aborted) {
      finish(buildAbortedResult());
      return;
    }

    child = spawn(process.platform === "win32" ? "powershell.exe" : "sh", process.platform === "win32"
      ? ["-NoProfile", "-Command", trimmed]
      : ["-lc", trimmed], {
      cwd: worktreePath,
      env: buildAgentShellEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    options?.signal?.addEventListener("abort", onAbort);

    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

    child.on("error", (spawnError) => {
      const message = spawnError instanceof Error ? spawnError.message : String(spawnError);
      emitStream(true);
      finish({
        content: truncate(message || "Command failed to start."),
        metadata: {
          command: trimmed,
          exitCode: null,
        },
      });
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      emitStream(true);
      const noOutputMsg = "Command completed with no output.";
      const aborted = options?.signal?.aborted === true;
      const body = raw.trim();
      if (aborted) {
        const cancelledByUser = options?.signal?.reason === SHELL_ABORT_REASON_CANCELLED_BY_USER;
        let abortContent: string;
        if (cancelledByUser) {
          const message =
            "Command cancelled by user. The user manually stopped this run_shell command because it appeared stuck. Do not retry it automatically.";
          abortContent = body ? `${body}\n\n${message}` : message;
        } else {
          abortContent = body ? `${body}\n\n(Command aborted.)` : "Command aborted.";
        }
        finish({
          content: truncate(abortContent),
          metadata: {
            command: trimmed,
            exitCode: null,
            aborted: true,
            ...(cancelledByUser ? { cancelledByUser: true } : {}),
          },
        });
        return;
      }
      const content = truncate(body || noOutputMsg);
      finish({
        content,
        metadata: {
          command: trimmed,
          exitCode: code,
        },
      });
    });

    if (options?.onStream) {
      emitStream(true);
    }
  });
};

type RunToolExecutorContext = {
  worktreePath: string;
  readFilesThisRun: Set<string>;
  requestShellApproval?: (command: string) => Promise<ShellApprovalDecision>;
  shellAllowlistExtra?: string[];
  hooks?: RunToolContextHooks;
  yoloMode: boolean;
};

class RunToolExecutor {
  constructor(private readonly context: RunToolExecutorContext) {}

  private get worktreePath(): string { return this.context.worktreePath; }
  private get readFilesThisRun(): Set<string> { return this.context.readFilesThisRun; }
  private get requestShellApproval(): RunToolExecutorContext["requestShellApproval"] { return this.context.requestShellApproval; }
  private get shellAllowlistExtra(): string[] | undefined { return this.context.shellAllowlistExtra; }
  private get hooks(): RunToolContextHooks | undefined { return this.context.hooks; }
  private get yoloMode(): boolean { return this.context.yoloMode; }

  execute(call: RunToolCall): Promise<RunToolResult> {
    switch (call.name) {
      case "read_file": return this.executeReadFile(call);
      case "write_file": return this.executeWriteFile(call);
      case "edit_file": return this.executeEditFile(call);
      case "delete_file": return this.executeDeleteFile(call);
      case "list_files": return this.executeListFiles(call);
      case "search_repo": return this.executeSearchRepo(call);
      case "run_shell": return this.executeRunShell(call);
      default: return Promise.reject(new Error(`Unsupported tool: ${call.name}`));
    }
  }

  private async executeReadFile(call: RunToolCall): Promise<RunToolResult> {
    const inputPath = String(call.arguments.path ?? "");
    const startLine = normalizeLineBound(call.arguments.startLine);
    const endLine = normalizeLineBound(call.arguments.endLine);
    const target = await resolveContainedWorktreePath(this.worktreePath, inputPath, "read");
    let fileStat;
    try {
      fileStat = await stat(target);
    } catch (error) {
      if (isMissingPathError(error)) {
        throw new Error(await buildMissingPathMessage(this.worktreePath, "file", inputPath));
      }
      throw error;
    }
    if (!fileStat.isFile()) {
      throw new Error("Target path is not a file.");
    }
    if (fileStat.size > MAX_FILE_BYTES) {
      throw new Error("File is too large to read in one tool call.");
    }
    this.readFilesThisRun.add(toPosix(relative(this.worktreePath, target)));
    const preview = await readFilePreview(target, { startLine, endLine });
    return {
      toolCallId: call.id,
      name: call.name,
      ok: true,
      content: preview.content,
      metadata: {
        path: toPosix(relative(this.worktreePath, target)),
        sizeBytes: fileStat.size,
        lineStart: preview.lineStart,
        lineEnd: preview.lineEnd,
        totalLines: preview.totalLines,
        truncated: preview.truncated,
      },
    };
  }

  private async executeWriteFile(call: RunToolCall): Promise<RunToolResult> {
    const target = await resolveContainedWorktreePath(this.worktreePath, String(call.arguments.path ?? ""), "write");
    const rel = toPosix(relative(this.worktreePath, target));
    if (!rel || rel === "." || (await isGitInternalTarget(this.worktreePath, rel, target))) {
      throw new Error("write_file cannot target the repository root or .git internals.");
    }
    let previousContent: string | null = null;
    try {
      const fileStat = await stat(target);
      if (fileStat.isFile() && fileStat.size <= MAX_FILE_BYTES) {
        previousContent = await readFile(target, "utf8");
      }
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
      if (code !== "ENOENT") {
        throw err;
      }
      previousContent = null;
    }

    await mkdir(dirname(target), { recursive: true });
    const content = String(call.arguments.content ?? "");
    if (content.length > MAX_FILE_BYTES) {
      throw new Error("Refusing to write a file larger than the tool size limit.");
    }
    validateWriteFileRequest({
      rel,
      content,
      previousContent,
      wasReadEarlier: this.readFilesThisRun.has(rel),
    });

    try {
      await writeFile(target, content, "utf8");
      const writtenContent = await readFile(target, "utf8");
      if (writtenContent !== content) {
        throw new Error(`Verification failed after writing ${rel}: file contents did not match the requested content.`);
      }
      validateWriteFileRequest({
        rel,
        content: writtenContent,
        previousContent,
        wasReadEarlier: true,
      });
    } catch (error) {
      if (previousContent === null) {
        await rm(target, { force: true });
      } else {
        await writeFile(target, previousContent, "utf8");
      }
      throw error;
    }
    const unifiedDiff = buildWriteFileUnifiedDiff(rel, previousContent, content);
    return {
      toolCallId: call.id,
      name: call.name,
      ok: true,
      content: `Wrote ${content.length} characters to ${rel}.`,
      metadata: {
        path: rel,
        sizeBytes: content.length,
        ...(unifiedDiff ? { writeFileUnifiedDiff: unifiedDiff } : {}),
      },
    };
  }

  private async executeEditFile(call: RunToolCall): Promise<RunToolResult> {
    const target = await resolveContainedWorktreePath(this.worktreePath, String(call.arguments.file_path ?? ""), "write");
    const rel = toPosix(relative(this.worktreePath, target));
    if (!rel || rel === "." || (await isGitInternalTarget(this.worktreePath, rel, target))) {
      throw new Error("edit_file cannot target the repository root or .git internals.");
    }

    const oldString = String(call.arguments.old_string ?? "");
    const newString = String(call.arguments.new_string ?? "");
    const expectedReplacements = Number(call.arguments.expected_replacements ?? 1);
    if (!Number.isInteger(expectedReplacements) || expectedReplacements < 1) {
      throw new Error("edit_file requires expected_replacements to be an integer >= 1.");
    }
    if (newString.length > MAX_FILE_BYTES) {
      throw new Error("Refusing to write a file larger than the tool size limit.");
    }

    let previousContent: string | null = null;
    try {
      const fileStat = await stat(target);
      if (!fileStat.isFile()) {
        throw new Error("Target path is not a file.");
      }
      if (fileStat.size <= MAX_FILE_BYTES) {
        previousContent = await readFile(target, "utf8");
      } else {
        throw new Error("File is too large to edit in one tool call.");
      }
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
      if (code !== "ENOENT") {
        throw err;
      }
      previousContent = null;
    }

    await mkdir(dirname(target), { recursive: true });

    let nextContent: string;
    let actionSummary: string;
    if (oldString === "") {
      if (previousContent !== null) {
        throw new Error(`Refusing to create ${rel} via edit_file because the file already exists.`);
      }
      nextContent = newString;
      actionSummary = `Created ${rel} via edit_file.`;
    } else {
      if (previousContent === null) {
        throw new Error(`Cannot edit missing file ${rel}. Use write_file or set old_string to empty to create it.`);
      }
      if (!this.readFilesThisRun.has(rel)) {
        throw new Error(`Refusing to edit existing file ${rel} before it has been read in this run. Use read_file first.`);
      }

      const normalizedOriginal = normalizeTextForDiff(previousContent);
      const normalizedOld = normalizeTextForDiff(oldString);
      const normalizedNew = normalizeTextForDiff(newString);
      const actualReplacements = countOccurrences(normalizedOriginal, normalizedOld);
      if (actualReplacements !== expectedReplacements) {
        throw new Error(
          `edit_file expected ${expectedReplacements} replacement${expectedReplacements === 1 ? "" : "s"} in ${rel}, but found ${actualReplacements}.`,
        );
      }

      const normalizedNext = normalizedOriginal.split(normalizedOld).join(normalizedNew);
      const lineEnding = detectLineEnding(previousContent);
      nextContent = lineEnding === "\n" ? normalizedNext : normalizedNext.replace(/\n/g, "\r\n");
      actionSummary = `Updated ${expectedReplacements} occurrence${expectedReplacements === 1 ? "" : "s"} in ${rel}.`;
    }

    validateWriteFileRequest({
      rel,
      content: nextContent,
      previousContent,
      wasReadEarlier: previousContent === null ? true : this.readFilesThisRun.has(rel),
    });

    try {
      await writeFile(target, nextContent, "utf8");
      const writtenContent = await readFile(target, "utf8");
      if (writtenContent !== nextContent) {
        throw new Error(`Verification failed after editing ${rel}: file contents did not match the requested content.`);
      }
      validateWriteFileRequest({
        rel,
        content: writtenContent,
        previousContent,
        wasReadEarlier: true,
      });
    } catch (error) {
      if (previousContent === null) {
        await rm(target, { force: true });
      } else {
        await writeFile(target, previousContent, "utf8");
      }
      throw error;
    }

    const unifiedDiff = buildWriteFileUnifiedDiff(rel, previousContent, nextContent);
    return {
      toolCallId: call.id,
      name: call.name,
      ok: true,
      content: actionSummary,
      metadata: {
        path: rel,
        sizeBytes: nextContent.length,
        ...(unifiedDiff ? { writeFileUnifiedDiff: unifiedDiff } : {}),
      },
    };
  }

  private async executeDeleteFile(call: RunToolCall): Promise<RunToolResult> {
    const inputPath = String(call.arguments.path ?? "");
    const target = await resolveContainedWorktreePath(this.worktreePath, inputPath, "write");
    const rel = toPosix(relative(this.worktreePath, target));
    if (!rel || rel === "." || (await isGitInternalTarget(this.worktreePath, rel, target))) {
      throw new Error("delete_file cannot remove the repository root or .git internals.");
    }
    try {
      await stat(target);
    } catch (error) {
      if (isMissingPathError(error)) {
        throw new Error(await buildMissingPathMessage(this.worktreePath, "file", inputPath));
      }
      throw error;
    }
    await rm(target, { recursive: true, force: true });
    return {
      toolCallId: call.id,
      name: call.name,
      ok: true,
      content: `Deleted ${rel}.`,
      metadata: {
        path: rel,
      },
    };
  }

  private async executeListFiles(call: RunToolCall): Promise<RunToolResult> {
    const inputPath = String(call.arguments.path ?? ".");
    const target = await resolveContainedWorktreePath(this.worktreePath, inputPath, "read");
    let directoryStat;
    try {
      directoryStat = await stat(target);
    } catch (error) {
      if (isMissingPathError(error)) {
        throw new Error(await buildMissingPathMessage(this.worktreePath, "directory", inputPath));
      }
      throw error;
    }
    if (!directoryStat.isDirectory()) {
      throw new Error("Target path is not a directory.");
    }
    const entries: string[] = [];
    const maxEntries = Number(call.arguments.maxEntries ?? MAX_LIST_ENTRIES);
    await listFilesRecursive(this.worktreePath, target, entries, Math.min(maxEntries, MAX_LIST_ENTRIES));
    return {
      toolCallId: call.id,
      name: call.name,
      ok: true,
      content: truncate(entries.length > 0 ? entries.join("\n") : "No files found."),
      metadata: {
        path: toPosix(relative(this.worktreePath, target)) || ".",
        totalEntries: entries.length,
      },
    };
  }

  private async executeSearchRepo(call: RunToolCall): Promise<RunToolResult> {
    const inputPath = String(call.arguments.path ?? ".");
    const target = await resolveContainedWorktreePath(this.worktreePath, inputPath, "read");
    const query = String(call.arguments.query ?? "").trim();
    if (!query) {
      throw new Error("search_repo requires a non-empty query.");
    }
    try {
      const targetStat = await stat(target);
      if (!targetStat.isDirectory()) {
        throw new Error("Target path is not a directory.");
      }
    } catch (error) {
      if (isMissingPathError(error)) {
        throw new Error(await buildMissingPathMessage(this.worktreePath, "directory", inputPath));
      }
      throw error;
    }

    const maxMatches = Math.min(Number(call.arguments.maxMatches ?? MAX_SEARCH_MATCHES), MAX_SEARCH_MATCHES);
    const searchResult = await buildSearchRepoStructuredResult(target, query, maxMatches);

    return {
      toolCallId: call.id,
      name: call.name,
      ok: true,
      content: searchResult.content,
      metadata: {
        path: toPosix(relative(this.worktreePath, target)) || ".",
        query,
        ...searchResult.metadata,
      },
    };
  }

  private async executeRunShell(call: RunToolCall): Promise<RunToolResult> {
    const hooks = this.hooks;
    const shellAbortController = new AbortController();
    hooks?.onShellCommandStart?.({
      callId: call.id,
      command: String(call.arguments.command ?? ""),
      cancel: (reason?: unknown) => shellAbortController.abort(reason),
    });
    const streamOpts =
      hooks?.onShellStream || hooks?.abortSignal || hooks?.onShellCommandStart
        ? {
            onStream: hooks.onShellStream
              ? ({ command, accumulated }: { command: string; accumulated: string }) => {
                  hooks.onShellStream!({
                    callId: call.id,
                    command,
                    output: accumulated,
                  });
                }
              : undefined,
            signal: shellAbortController.signal,
          }
        : undefined;
    try {
      hooks?.abortSignal?.throwIfAborted();
      const result = await runSafeCommand(
        this.worktreePath,
        String(call.arguments.command ?? ""),
        this.requestShellApproval,
        this.shellAllowlistExtra,
        { ...streamOpts, yoloMode: this.yoloMode },
      );
      hooks?.abortSignal?.throwIfAborted();
      return {
        toolCallId: call.id,
        name: call.name,
        ok: result.metadata.exitCode === 0,
        content: result.content,
        metadata: result.metadata,
      };
    } finally {
      hooks?.onShellCommandEnd?.({ callId: call.id });
    }
  }
}

export const createRunToolContext = (
  worktreePath: string,
  mode: RunMode = "code",
  requestShellApproval?: (command: string) => Promise<ShellApprovalDecision>,
  shellAllowlistExtra?: string[],
  hooks?: RunToolContextHooks,
  toolNamesOverride?: readonly RunToolName[],
  options?: RunToolContextOptions,
): HarnessToolContext => {
  const allowedTools = TOOL_ALLOWLIST_BY_MODE[mode];
  const yoloMode = options?.yoloMode === true;
  let effectiveTools = allowedTools;
  if (yoloMode) {
    effectiveTools = new Set(TOOL_DEFINITIONS.map((tool) => tool.name));
  } else if (toolNamesOverride && toolNamesOverride.length > 0) {
    effectiveTools = new Set(mode === "code" ? toolNamesOverride : toolNamesOverride.filter((toolName) => allowedTools.has(toolName)));
  }
  const tools = TOOL_DEFINITIONS.filter((tool) => effectiveTools.has(tool.name));
  const readFilesThisRun = new Set<string>();

  const executor = new RunToolExecutor({
    worktreePath,
    readFilesThisRun,
    requestShellApproval,
    shellAllowlistExtra,
    hooks,
    yoloMode,
  });

  const executeTool = async (call: RunToolCall): Promise<RunToolResult> => {
    try {
      if (!effectiveTools.has(call.name)) {
        throw new Error(`Tool ${call.name} is not available in ${mode} mode.`);
      }
      return await executor.execute(call);
    } catch (error) {
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        content: error instanceof Error ? error.message : String(error),
        metadata: { ...call.arguments },
      };
    }
  };

  return {
    tools,
    executeTool,
  };
};
