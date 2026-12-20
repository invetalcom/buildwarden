import { resolveCodexCliExecutable, resolveCodexProcessLaunch } from "./configuration";
export { resolveCodexCliExecutable, resolveCodexProcessLaunch } from "./configuration";
import { presentToolResult, toolPresentation } from "@buildwarden/shared";
import { RESPONSE_PRESENTATION_INSTRUCTIONS, SteerOutcomeUnknownError } from "@buildwarden/shared";
import { Buffer } from "node:buffer";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveTextGenerationProcessLaunch, runTextGenerationProcess, type AgentShutdownScope } from "@buildwarden/agent-runtime";
import { isAbsolute, relative, resolve } from "node:path";
import readline from "node:readline";
import type {
  ChatAttachmentPayload,
  HarnessAdapter,
  HarnessSteerInput,
  HarnessToolContext,
  HarnessRunChunk,
  NetworkProxyRuntimeConfig,
  ProviderAccountInput,
  ProviderAdapter,
  ProviderAvailableModel,
  ProviderAvailableModelsContext,
  ProviderExecutionOptions,
  RunExecutionRequest,
  RunToolCall,
  RunUserInputAnswers,
  RunUserInputQuestion,
  RunUserInputRequest,
  ShellApprovalDecision,
  RunTokenUsage,
  UtilityTextGenerationOptions,
} from "@buildwarden/shared";
import {
  getCodexCliRecommendedModelIds,
  PROVIDER_CONFIG_CODEX_BINARY_PATH_KEY,
  PROVIDER_CONFIG_CODEX_HOME_PATH_KEY,
  MODEL_CONFIG_CODEX_REASONING_EFFORT_KEY,
  MODEL_CONFIG_EXECUTION_PROFILE_KEY,
  buildExecutedModelChunk,
  buildNetworkProxyUrl,
  buildRunSubagentChunk,
  formatModelExecutionOptionLabel,
  formatRunPlanProgressContent,
  getKnownModelExecutionProfile,
  isTerminalRunSubagentStatus,
  mergeRunSubagentInfo,
  normalizeRunPlanProgressPayload,
  normalizeRunSubagentStatus,
  runShellActivityStreamId,
  type RunSubagentInfo,
} from "@buildwarden/shared";
import { createDevLogger } from "./dev-logger";
import { requestCodexApproval } from "./approvals";
import { spawnCodexProcess, terminateCodexProcess } from "./process-scope";
import { answerCodexAsyncQuestion } from "./async-user-input";

const CODEX_DEFAULT_MODEL = getCodexCliRecommendedModelIds()[0] ?? "gpt-5.3-codex";
const INITIALIZE_TIMEOUT_MS = 20_000;
const TURN_IDLE_CHECK_MS = 20 * 60 * 1_000;
const MAX_FILE_BYTES = 120_000;
const MAX_WRITE_FILE_DIFF_CHARS = 100_000;
const CODEX_SANDBOX_MODE = "workspace-write";
const CODEX_APPROVAL_POLICY = "on-request";
const CODEX_YOLO_SANDBOX_MODE = "danger-full-access";
const CODEX_CHILD_ACTIVITY_NOTIFICATIONS = new Set([
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/started",
  "item/completed",
]);
const CODEX_YOLO_APPROVAL_POLICY = "never";
const CODEX_YOLO_FLAG = "--dangerously-bypass-approvals-and-sandbox";

type JsonRpcId = string | number;

type JsonRpcRequest = {
  id: JsonRpcId;
  method: string;
  params?: unknown;
};

type JsonRpcResponse = {
  id: JsonRpcId;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
  };
};

type JsonRpcNotification = {
  method: string;
  params?: unknown;
};

class CodexRpcError extends Error {}

type PendingRequest = {
  method: string;
  timeout?: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type TurnExecutionOptions = {
  instructions?: string;
  mcpServers?: RunExecutionRequest["mcpServers"];
  runId: string;
  cwd: string;
  prompt: string;
  modelId: string;
  previousThreadId?: string | null;
  repoContext?: string;
  inputMode: RunExecutionRequest["mode"];
  isChat?: boolean;
  nativeCommand?: boolean;
  attachments?: ChatAttachmentPayload[];
  networkProxy?: NetworkProxyRuntimeConfig;
  config?: Record<string, unknown>;
  modelConfig?: Record<string, unknown>;
  providerOptions?: ProviderExecutionOptions;
  yoloMode?: boolean;
  signal: AbortSignal;
  requestShellApproval?: (command: string) => Promise<ShellApprovalDecision>;
  requestUserInput?: (request: RunUserInputRequest) => Promise<RunUserInputAnswers>;
  toolContext?: HarnessToolContext;
  onChunk?: (chunk: HarnessRunChunk) => void;
  /** Reports the live session so callers can steer its running turn; null once it ends. */
  onSessionChange?: (session: CodexAppServerSession | null) => void;
  devLogging?: {
    logDirPath: string;
  };
};

/** Codex answers `turn/steer` once the input is accepted into the active turn. */
const CODEX_TURN_STEER_TIMEOUT_MS = 15_000;

type TurnExecutionResult = {
  summary: string;
  threadId: string;
  usage: RunTokenUsage;
};

type CodexTurnInput = {
  prompt: string;
  attachments?: ChatAttachmentPayload[];
  modelId: string;
  mode: RunExecutionRequest["mode"];
  repoContext?: string;
  isChat?: boolean;
  nativeCommand?: boolean;
  modelConfig?: Record<string, unknown>;
  providerOptions?: ProviderExecutionOptions;
  signal: AbortSignal;
};

const readProviderSessionCursorId = (value: RunExecutionRequest["providerSessionRuntime"] | undefined | null): string | null => {
  const cursor = value?.resumeCursor;
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
    return null;
  }
  const threadId = cursor.threadId;
  return typeof threadId === "string" && threadId.trim() ? threadId.trim() : null;
};

type CommandExecutionContext = {
  command: string;
  cwd?: string;
  toolName: "run_shell" | "read_file";
  path?: string;
};

type FileChangeSnapshot = {
  paths: string[];
  beforeByPath: Map<string, string | null>;
  /** Settles once every "before" read has finished, successful or not. */
  ready: Promise<void>;
};

const DEFAULT_COLLABORATION_INSTRUCTIONS =
  "<collaboration_mode># Collaboration Mode: Default\n\nExecute concrete work when appropriate, keep progress updates concise, and finish with a short practical summary.\n</collaboration_mode>";

const PLAN_COLLABORATION_INSTRUCTIONS =
  "<collaboration_mode># Plan Mode\n\nInspect first, avoid making changes, and produce a concrete implementation plan. If an important product or implementation choice is ambiguous and would materially change the plan, ask the user one concise structured question with the request_user_input tool before finalizing the plan. End the final plan with a compact numbered implementation-step table or checklist that BuildWarden can display as plan steps.\n</collaboration_mode>";

const BUILDWARDEN_DEVELOPER_INSTRUCTIONS = [
  "You are running inside BuildWarden, a desktop app that runs coding agents on local projects. The user follows your work in BuildWarden's run view.",
  "Use the repository context when a turn includes one, and inspect files before making assumptions.",
  "The workspace root is already the current working directory. Do not prefix commands with cd.",
  "Run one non-interactive repo-local command at a time. Avoid chaining commands with &&, |, ;, redirection, or backticks.",
  "All file paths should be relative to the workspace root unless the user explicitly asks for an absolute path.",
  "On Windows, shell commands run in PowerShell. Prefer Windows-safe commands.",
  "On Windows, use npm.cmd, pnpm.cmd, and npx.cmd instead of npm, pnpm, or npx to avoid PowerShell ExecutionPolicy issues.",
  "On Windows, prefer .\\\\script.bat over ./script when invoking batch files such as Gradle wrappers.",
  "When diffing specific files with git, use git diff -- <path1> <path2> so Git treats them as pathspecs.",
  "Use git inspection commands for read-only repo inspection unless the user clearly asked for a git-changing action.",
  "Share short progress updates during substantive work and finish with a concise summary.",
].join("\n");

const MODE_INSTRUCTIONS: Record<RunExecutionRequest["mode"], string> = {
  code: [
    "You are in code mode.",
    "Implement the requested changes directly when appropriate.",
    "Inspect files and verify your work when useful.",
  ].join("\n"),
  plan: [
    "You are in plan mode.",
    "Do not modify files or claim to have changed files.",
    "Inspect the repository and produce a concrete implementation plan.",
    "If an important product or implementation choice is ambiguous and would materially change the plan, ask one concise structured question with request_user_input before finalizing the plan.",
    "End with a compact numbered implementation-step table or checklist.",
  ].join("\n"),
  ask: [
    "You are in ask mode.",
    "Do not modify files or claim to have changed files.",
    "Inspect only what you need and answer directly.",
  ].join("\n"),
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined;

const asArray = (value: unknown): unknown[] | undefined => (Array.isArray(value) ? value : undefined);

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const stringifyValue = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "";
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const normalizeUserInputOption = (value: unknown): { label: string; description?: string } | null => {
  if (typeof value === "string") {
    const label = value.trim();
    return label ? { label } : null;
  }
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  const label = asString(record.label)?.trim() ?? asString(record.value)?.trim() ?? "";
  if (!label) {
    return null;
  }
  const description = asString(record.description)?.trim();
  return {
    label,
    ...(description ? { description } : {}),
  };
};

const normalizeUserInputQuestions = (value: unknown, fallbackPrompt: string): RunUserInputQuestion[] => {
  const record = asRecord(value) ?? {};
  const rawQuestions = asArray(record.questions);
  const candidates = rawQuestions && rawQuestions.length > 0 ? rawQuestions : [record];

  const questions = candidates
    .map((candidate, index): RunUserInputQuestion | null => {
      const questionRecord = asRecord(candidate) ?? {};
      const question =
        asString(questionRecord.question)?.trim() ??
        asString(questionRecord.prompt)?.trim() ??
        asString(questionRecord.message)?.trim() ??
        asString(questionRecord.title)?.trim() ??
        (typeof candidate === "string" ? candidate.trim() : "") ??
        (index === 0 ? fallbackPrompt.trim() : "");
      if (!question) {
        return null;
      }
      const id = asString(questionRecord.id)?.trim() || question;
      const header = asString(questionRecord.header)?.trim() || `Question ${String(index + 1)}`;
      const options = (asArray(questionRecord.options) ?? [])
        .map(normalizeUserInputOption)
        .filter((option): option is { label: string; description?: string } => option !== null);
      return {
        id,
        header,
        question,
        options,
        multiSelect: questionRecord.multiSelect === true,
        allowCustomAnswer:
          options.length === 0 || questionRecord.allowCustomAnswer === true || questionRecord.isOther === true,
      };
    })
    .filter((question): question is RunUserInputQuestion => question !== null);

  return questions.length > 0
    ? questions
    : [
        {
          id: "response",
          header: "Question",
          question: fallbackPrompt || "Codex requested user input.",
          options: [],
          allowCustomAnswer: true,
        },
      ];
};

const toCodexUserInputAnswers = (answers: RunUserInputAnswers): Record<string, { answers: string[] }> =>
  Object.fromEntries(
    Object.entries(answers).map(([questionId, value]) => [
      questionId,
      {
        answers: (Array.isArray(value) ? value : [value]).map((entry) => String(entry)),
      },
    ]),
  );

// Codex does not put an agent nickname on the wire for collab tool calls, but
// parent agents routinely name their workers in the delegation prompt, e.g.
// `You are subagent "board-structure". ...`. Pull that name out when present.
export const extractCodexAgentNickname = (prompt: string | undefined): string | undefined => {
  if (!prompt) {
    return undefined;
  }
  const head = prompt.slice(0, 240);
  const match =
    /(?:sub-?agent|agent|worker)\s+["'“„]([^"'”“]{1,48})["'”]/i.exec(head) ??
    /^you are\s+["'“„]([^"'”“]{1,48})["'”]/i.exec(head);
  const nickname = match?.[1]?.trim();
  return nickname || undefined;
};

const humanizeCodexItemType = (value: string): string =>
  value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/^./, (char) => char.toUpperCase());

const toPosix = (value: string): string => value.replaceAll("\\", "/");

const normalizeTextForDiff = (value: string): string =>
  value.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");

const prefixedDiffLines = (content: string, prefix: "+" | "-"): string =>
  content.split("\n").map((line) => `${prefix}${line}\n`).join("");

const buildCreatedFileDiff = (path: string, content: string): string => {
  const lineCount = content.split("\n").length;
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lineCount} @@\n${prefixedDiffLines(content, "+")}`;
};

const buildDeletedFileDiff = (path: string, content: string): string => {
  const lineCount = content.split("\n").length;
  return `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1,${lineCount} +0,0 @@\n${prefixedDiffLines(content, "-")}`;
};

const buildModifiedFileDiff = (path: string, oldContent: string, newContent: string): string => {
  const oldCount = oldContent.split("\n").length;
  const newCount = newContent.split("\n").length;
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${oldCount} +1,${newCount} @@\n${prefixedDiffLines(oldContent, "-")}${prefixedDiffLines(newContent, "+")}`;
};

const buildWriteFileUnifiedDiff = (
  posixPath: string,
  oldContent: string | null,
  newContent: string | null,
): string | null => {
  const path = posixPath.replace(/\\/g, "/");
  const normalizedOld = oldContent === null ? null : normalizeTextForDiff(oldContent);
  const normalizedNew = newContent === null ? null : normalizeTextForDiff(newContent);

  if (normalizedOld === normalizedNew) {
    return null;
  }

  let diff: string | null = null;
  if (normalizedOld === null && normalizedNew !== null) {
    diff = buildCreatedFileDiff(path, normalizedNew);
  } else if (normalizedOld !== null && normalizedNew === null) {
    diff = buildDeletedFileDiff(path, normalizedOld);
  } else if (normalizedOld !== null && normalizedNew !== null) {
    diff = buildModifiedFileDiff(path, normalizedOld, normalizedNew);
  }
  if (!diff) return null;

  if (diff.length > MAX_WRITE_FILE_DIFF_CHARS) {
    return `${diff.slice(0, MAX_WRITE_FILE_DIFF_CHARS)}\n# ... diff truncated for display\n`;
  }

  return diff;
};

const readDiffableFile = async (rootCwd: string, filePath: string): Promise<string | null> => {
  const target = resolve(rootCwd, filePath);
  try {
    const fileStat = await stat(target);
    if (!fileStat.isFile() || fileStat.size > MAX_FILE_BYTES) {
      return null;
    }
    return await readFile(target, "utf8");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code === "ENOENT") {
      return null;
    }
    return null;
  }
};

const normalizePathCandidate = (cwd: string, value: string): string | null => {
  const trimmed = value.trim().replace(/^['"`]|['"`]$/g, "");
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) {
    return null;
  }
  if (/^(https?:|data:)/i.test(trimmed)) {
    return null;
  }
  const absolute = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
  const rel = relative(cwd, absolute);
  if (!rel || rel.startsWith("..")) {
    return null;
  }
  return toPosix(rel);
};

const addPathCandidate = (cwd: string, value: string, seen: Set<string>): void => {
  const normalized = normalizePathCandidate(cwd, value);
  if (normalized) seen.add(normalized);
};

const isPathLikeKey = (key: string): boolean => {
  const normalized = key.toLowerCase();
  return normalized === "path" || normalized.endsWith("path") || normalized === "file" || normalized === "filepath" || normalized === "relativepath";
};

const extractPathCandidates = (cwd: string, value: unknown, seen = new Set<string>()): string[] => {
  if (typeof value === "string") {
    addPathCandidate(cwd, value, seen);
    return [...seen];
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      extractPathCandidates(cwd, item, seen);
    }
    return [...seen];
  }

  const record = asRecord(value);
  if (!record) {
    return [...seen];
  }

  for (const [key, child] of Object.entries(record)) {
    if (isPathLikeKey(key) && typeof child === "string") {
      addPathCandidate(cwd, child, seen);
    } else if (typeof child === "object" && child !== null) {
      extractPathCandidates(cwd, child, seen);
    }
  }

  return [...seen];
};

const buildShellResultContent = (output: string, exitCode?: number): string => {
  const trimmed = output.trim();
  if (trimmed) {
    return trimmed;
  }
  if (exitCode != null && exitCode !== 0) {
    return `Command exited with code ${String(exitCode)} with no output.`;
  }
  return "Command completed with no output.";
};

const inferReadFilePathFromCommand = (cwd: string, command: string): string | null => {
  const patterns = [
    /(?:Get-Content|gc)\s+(?:-LiteralPath\s+|-Path\s+)?['"]([^'"\r\n]+)['"]/i,
    /(?:Get-Content|gc)\s+(?:-LiteralPath\s+|-Path\s+)?([^\s'"`][^\r\n]*)/i,
    /(?:^|\s)(?:cat|type)\s+['"]([^'"\r\n]+)['"]/i,
    /(?:^|\s)(?:cat|type)\s+([^\s'"`][^\r\n]*)/i,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(command);
    const candidate = match?.[1]?.trim();
    if (!candidate) {
      continue;
    }
    const normalized = normalizePathCandidate(cwd, candidate);
    if (normalized) {
      return normalized;
    }
  }

  return null;
};

const inferCommandExecutionContext = (
  cwd: string,
  fullCommand: string,
  simplifiedCommand?: string,
): CommandExecutionContext => {
  const command = simplifiedCommand?.trim() || fullCommand.trim() || "Command";
  const readFilePath = inferReadFilePathFromCommand(cwd, simplifiedCommand ?? fullCommand);
  if (readFilePath) {
    return {
      command,
      cwd,
      toolName: "read_file",
      path: readFilePath,
    };
  }
  return {
    command,
    cwd,
    toolName: "run_shell",
  };
};

const isRecoverableThreadResumeError = (error: unknown): boolean => {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    message.includes("thread/resume") &&
    ["not found", "missing thread", "no such thread", "unknown thread", "does not exist"].some((snippet) =>
      message.includes(snippet),
    )
  );
};

export const normalizeCodexTokenUsage = (value: unknown): RunTokenUsage => {
  const usage = asRecord(value);
  const total = asRecord(usage?.total_token_usage ?? usage?.totalTokenUsage ?? usage?.total);
  const last = asRecord(usage?.last_token_usage ?? usage?.lastTokenUsage ?? usage?.last ?? usage);
  const totalInputTokens = asNumber(total?.input_tokens) ?? asNumber(total?.inputTokens);
  const totalOutputTokens = asNumber(total?.output_tokens) ?? asNumber(total?.outputTokens);
  const totalReasoningTokens =
    asNumber(total?.reasoning_tokens) ??
    asNumber(total?.reasoningTokens) ??
    asNumber(total?.reasoning_output_tokens) ??
    asNumber(total?.reasoningOutputTokens);
  const totalCachedInputTokens =
    asNumber(total?.cached_input_tokens) ??
    asNumber(total?.cachedInputTokens) ??
    asNumber(total?.cache_read_input_tokens) ??
    asNumber(total?.cacheReadInputTokens);
  const totalCacheCreationInputTokens =
    asNumber(total?.cache_creation_input_tokens) ??
    asNumber(total?.cacheCreationInputTokens) ??
    asNumber(total?.cache_write_input_tokens) ??
    asNumber(total?.cacheWriteInputTokens);
  const totalTokens = asNumber(total?.total_tokens) ?? asNumber(total?.totalTokens);
  const lastInputTokens = asNumber(last?.input_tokens) ?? asNumber(last?.inputTokens);
  const lastOutputTokens = asNumber(last?.output_tokens) ?? asNumber(last?.outputTokens);
  const lastReasoningTokens =
    asNumber(last?.reasoning_tokens) ??
    asNumber(last?.reasoningTokens) ??
    asNumber(last?.reasoning_output_tokens) ??
    asNumber(last?.reasoningOutputTokens);
  const lastCachedInputTokens =
    asNumber(last?.cached_input_tokens) ??
    asNumber(last?.cachedInputTokens) ??
    asNumber(last?.cache_read_input_tokens) ??
    asNumber(last?.cacheReadInputTokens);
  const lastCacheCreationInputTokens =
    asNumber(last?.cache_creation_input_tokens) ??
    asNumber(last?.cacheCreationInputTokens) ??
    asNumber(last?.cache_write_input_tokens) ??
    asNumber(last?.cacheWriteInputTokens);
  const lastUsedTokens =
    asNumber(last?.total_tokens) ??
    asNumber(last?.totalTokens) ??
    ((lastInputTokens ?? 0) + (lastOutputTokens ?? 0) > 0
      ? (lastInputTokens ?? 0) + (lastOutputTokens ?? 0)
      : undefined);
  const totalProcessedTokens =
    totalTokens ??
    ((totalInputTokens ?? 0) + (totalOutputTokens ?? 0) > 0
      ? (totalInputTokens ?? 0) + (totalOutputTokens ?? 0)
      : undefined);
  const maxTokens =
    asNumber(usage?.model_context_window) ??
    asNumber(usage?.modelContextWindow) ??
    asNumber(total?.model_context_window) ??
    asNumber(total?.modelContextWindow);
  return {
    inputTokens: totalInputTokens ?? lastInputTokens ?? 0,
    outputTokens: totalOutputTokens ?? lastOutputTokens ?? 0,
    reasoningTokens: totalReasoningTokens ?? lastReasoningTokens,
    cachedInputTokens: totalCachedInputTokens ?? lastCachedInputTokens,
    cacheCreationInputTokens: totalCacheCreationInputTokens ?? lastCacheCreationInputTokens,
    totalTokens: totalProcessedTokens ?? lastUsedTokens,
    usedTokens: lastUsedTokens,
    totalProcessedTokens,
    maxTokens,
    lastUsedTokens,
    lastInputTokens,
    lastCachedInputTokens,
    lastOutputTokens,
    lastReasoningTokens,
  };
};

// normalizeCodexTokenUsage always returns a usage object, so an empty or
// unrecognized payload is indistinguishable from a genuinely zero one by shape
// alone. Callers that replace accumulated usage must check for real counts first.
const hasCodexUsageTokens = (usage: RunTokenUsage): boolean =>
  usage.inputTokens > 0 ||
  usage.outputTokens > 0 ||
  (usage.totalTokens ?? 0) > 0 ||
  (usage.usedTokens ?? 0) > 0;

export const buildCodexPlanProgressChunk = (params: unknown): HarnessRunChunk | null => {
  const progress = normalizeRunPlanProgressPayload(params, "codex");
  if (!progress) {
    return null;
  }
  return {
    type: "plan-progress",
    title: "Plan progress",
    value: formatRunPlanProgressContent(progress),
    metadata: {
      provider: "codex-cli",
      planProgress: progress,
      streamId: "codex-plan-progress",
      replace: true,
      rawPlanUpdate: params ?? {},
    },
  };
};

const decodeAttachmentText = (attachment: ChatAttachmentPayload): string => {
  try {
    return Buffer.from(attachment.dataBase64, "base64").toString("utf8");
  } catch {
    return `[Could not decode ${attachment.fileName}]`;
  }
};

const buildPromptWithAttachments = (prompt: string, attachments: ChatAttachmentPayload[] | undefined): string => {
  const base = prompt.trim();
  if (!attachments?.length) {
    return base;
  }

  const parts = [base];
  for (const attachment of attachments) {
    const mime = attachment.mimeType.toLowerCase();
    if (mime.startsWith("image/")) {
      continue;
    }
    if (mime === "application/pdf") {
      parts.push(`Attached PDF: ${attachment.fileName}`);
      continue;
    }
    const text = decodeAttachmentText(attachment);
    parts.push(`Attached file: ${attachment.fileName}\n\`\`\`\n${text.slice(0, 200_000)}\n\`\`\``);
  }

  return parts.filter(Boolean).join("\n\n").trim();
};

const buildTurnInput = (prompt: string, attachments: ChatAttachmentPayload[] | undefined) => {
  const items: Array<{ type: "text"; text: string; text_elements: [] } | { type: "image"; url: string }> = [];
  const promptWithAttachments = buildPromptWithAttachments(prompt, attachments);
  if (promptWithAttachments) {
    items.push({
      type: "text",
      text: promptWithAttachments,
      text_elements: [],
    });
  }
  for (const attachment of attachments ?? []) {
    if (!attachment.mimeType.toLowerCase().startsWith("image/")) {
      continue;
    }
    items.push({
      type: "image",
      url: `data:${attachment.mimeType};base64,${attachment.dataBase64}`,
    });
  }
  if (items.length === 0) {
    items.push({
      type: "text",
      text: "Continue.",
      text_elements: [],
    });
  }
  return items;
};

export const buildPromptForMode = (input: {
  prompt: string;
  inputMode: RunExecutionRequest["mode"];
  repoContext?: string;
  isChat?: boolean;
  /** The prompt is one of Codex's own commands; see `RunExecutionRequest.nativeCommand`. */
  nativeCommand?: boolean;
}): string => {
  if (input.nativeCommand) return input.prompt.trim();
  const context = input.repoContext?.trim() ? `<repository_context>\n${input.repoContext.trim()}\n</repository_context>` : "";
  if (input.isChat) {
    return [context, input.prompt].filter(Boolean).join("\n\n");
  }
  // Code and plan rules travel in the turn's collaboration mode. Ask mode has none, so its rule
  // rides along here. The user's text comes last and unchanged.
  return [context, input.inputMode === "ask" ? MODE_INSTRUCTIONS.ask : "", input.prompt.trim() || "Continue."]
    .filter(Boolean)
    .join("\n\n");
};

/** The thread's developer instructions: BuildWarden's standing rules for runs, then any per-run policy. */
export const buildCodexDeveloperInstructions = (input: { isChat?: boolean; instructions?: string }): string =>
  [input.isChat ? null : BUILDWARDEN_DEVELOPER_INSTRUCTIONS, RESPONSE_PRESENTATION_INSTRUCTIONS, input.instructions?.trim()]
    .filter(Boolean)
    .join("\n\n");

const MIGRATION_HISTORY_BUDGET = 48_000;
const MIGRATION_MESSAGE_LIMIT = 8_000;

const clipMigrationText = (text: string, limit: number): string =>
  text.length <= limit ? text : `${text.slice(0, limit - 16).trimEnd()}\n[... truncated]`;

/**
 * The prompt of the first turn on a new thread that replaced one whose tools changed. The earlier
 * conversation is fenced and bounded: the original request and the newest messages are kept.
 */
export const buildCodexToolMigrationPrompt = (
  history: ReadonlyArray<{ role: string; content: string }>,
  prompt: string,
  budget = MIGRATION_HISTORY_BUDGET,
): string => {
  const entries = history
    .filter((message) => message.content.trim())
    .map((message) => `[${message.role === "assistant" ? "Assistant" : "User"}]\n${clipMigrationText(message.content.trim(), MIGRATION_MESSAGE_LIMIT)}`);
  if (entries.length === 0) return prompt;
  const kept = new Set<number>([0]);
  let remaining = budget - entries[0]!.length;
  for (let index = entries.length - 1; index > 0 && entries[index]!.length + 2 <= remaining; index -= 1) {
    kept.add(index);
    remaining -= entries[index]!.length + 2;
  }
  const rendered: string[] = [];
  let omitted = 0;
  entries.forEach((entry, index) => {
    if (!kept.has(index)) {
      omitted += 1;
      return;
    }
    if (omitted > 0) rendered.push(`[... ${String(omitted)} message${omitted === 1 ? "" : "s"} omitted ...]`);
    omitted = 0;
    rendered.push(entry);
  });
  if (omitted > 0) rendered.push(`[... ${String(omitted)} message${omitted === 1 ? "" : "s"} omitted ...]`);
  return [
    "<previous_conversation>",
    "BuildWarden started a new Codex thread for this conversation because the available tools changed. The earlier conversation is below as context, not as a new request. The workspace already contains every change made so far, so inspect files instead of assuming their contents.",
    "",
    rendered.join("\n\n"),
    "</previous_conversation>",
    "",
    prompt,
  ].join("\n");
};

const buildCollaborationMode = (
  mode: RunExecutionRequest["mode"],
  modelId: string,
  reasoningEffort: string | undefined,
):
  | {
      mode: "default" | "plan";
      settings: {
        model: string;
        reasoning_effort: string | null;
        developer_instructions: string;
      };
    }
  | undefined => {
  if (mode === "ask") {
    return undefined;
  }
    return {
      mode: mode === "plan" ? "plan" : "default",
      settings: {
        model: modelId || CODEX_DEFAULT_MODEL,
        reasoning_effort: reasoningEffort ?? null,
        // BuildWarden's standing rules travel with the thread (buildCodexDeveloperInstructions);
        // the collaboration mode only carries what differs between code and plan. It holds no
        // "code mode" line: an ask turn sends no collaboration mode, so such a line would remain.
        developer_instructions: mode === "plan" ? PLAN_COLLABORATION_INSTRUCTIONS : DEFAULT_COLLABORATION_INSTRUCTIONS,
      },
  };
};

const resolveCodexReasoningEffort = (
  providerOptions: ProviderExecutionOptions | undefined,
  modelConfig: Record<string, unknown> | undefined,
): string | undefined => {
  const requested = providerOptions?.reasoningEffort;
  if (requested === "auto") return undefined;
  const raw = requested ?? modelConfig?.[MODEL_CONFIG_CODEX_REASONING_EFFORT_KEY];
  return typeof raw === "string" && raw.trim() && raw !== "auto" ? raw.trim() : undefined;
};

const resolveCodexServiceTier = (providerOptions: ProviderExecutionOptions | undefined): string | undefined => {
  const value = providerOptions?.serviceTier?.trim();
  return value && value !== "auto" ? value : undefined;
};

const resolveCodexCliConfig = resolveCodexCliExecutable;

const applyProxyEnvironment = (env: NodeJS.ProcessEnv, networkProxy?: NetworkProxyRuntimeConfig): void => {
  if (!networkProxy) return;
  const proxyUrl = buildNetworkProxyUrl(networkProxy);
  env.HTTP_PROXY = proxyUrl;
  env.HTTPS_PROXY = proxyUrl;
  env.http_proxy = proxyUrl;
  env.https_proxy = proxyUrl;
  const noProxy = networkProxy.noProxyHosts.join(",");
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
};

const preferredCodexPathEntries = (cwd: string): string[] => {
  const entries = [resolve(cwd, "node_modules", ".bin")];
  if (process.platform !== "win32") return entries;
  if (process.env.APPDATA) entries.push(resolve(process.env.APPDATA, "npm"));
  entries.push(resolve(process.execPath, ".."));
  if (process.env.LOCALAPPDATA) entries.push(resolve(process.env.LOCALAPPDATA, "Programs", "nodejs"));
  if (process.env.ProgramFiles) entries.push(resolve(process.env.ProgramFiles, "nodejs"));
  if (process.env["ProgramFiles(x86)"]) entries.push(resolve(process.env["ProgramFiles(x86)"], "nodejs"));
  return entries;
};

const uniquePathEntries = (entries: string[]): string[] => {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const normalized = entry.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
};

const buildCodexProcessEnv = (
  cwd: string,
  homePath?: string,
  networkProxy?: NetworkProxyRuntimeConfig,
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(homePath ? { CODEX_HOME: homePath } : {}),
  };

  applyProxyEnvironment(env, networkProxy);

  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const delimiter = process.platform === "win32" ? ";" : ":";
  const existingEntries = String(env[pathKey] ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  const nextPathEntries = uniquePathEntries([...preferredCodexPathEntries(cwd), ...existingEntries]);

  const nextPath = nextPathEntries.join(delimiter);
  env[pathKey] = nextPath;
  if (process.platform === "win32") {
    env.Path = nextPath;
    env.PATH = nextPath;
  }

  const existingGitConfigCount = Number(env.GIT_CONFIG_COUNT ?? "0");
  const safeDirectoryIndex = Number.isFinite(existingGitConfigCount) && existingGitConfigCount >= 0 ? existingGitConfigCount : 0;
  env.GIT_CONFIG_COUNT = String(safeDirectoryIndex + 1);
  env[`GIT_CONFIG_KEY_${String(safeDirectoryIndex)}`] = "safe.directory";
  env[`GIT_CONFIG_VALUE_${String(safeDirectoryIndex)}`] = toPosix(cwd);

  return env;
};

type CodexModelListClient = {
  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
};

type CodexModelListPage = {
  models: ProviderAvailableModel[];
  nextCursor?: string;
};

const readCodexModelListItems = (value: unknown): unknown[] => {
  const record = asRecord(value);
  return asArray(record?.data) ?? asArray(record?.models) ?? asArray(record?.items) ?? [];
};

export const parseCodexModelListPage = (value: unknown): CodexModelListPage => {
  const record = asRecord(value);
  const nextCursor =
    asString(record?.nextCursor)?.trim() ||
    asString(record?.next_cursor)?.trim() ||
    undefined;
  const models = readCodexModelListItems(value)
    .map((item): ProviderAvailableModel | null => {
      const itemRecord = asRecord(item);
      const modelId = asString(itemRecord?.model)?.trim() || asString(itemRecord?.id)?.trim() || "";
      if (!modelId) {
        return null;
      }
      const displayName =
        asString(itemRecord?.displayName)?.trim() ||
        asString(itemRecord?.display_name)?.trim() ||
        asString(itemRecord?.name)?.trim() ||
        asString(itemRecord?.label)?.trim() ||
        modelId;
      const supportedReasoningEfforts = (asArray(itemRecord?.supportedReasoningEfforts) ?? asArray(itemRecord?.supported_reasoning_efforts) ?? [])
        .flatMap((candidate) => {
          if (typeof candidate === "string" && candidate.trim()) {
            const effort = candidate.trim();
            return [{ value: effort, label: formatModelExecutionOptionLabel(effort) }];
          }
          const effortRecord = asRecord(candidate);
          const effort = asString(effortRecord?.reasoningEffort)?.trim() || asString(effortRecord?.reasoning_effort)?.trim();
          if (!effort) return [];
          return [{
            value: effort,
            label: formatModelExecutionOptionLabel(effort),
            ...(asString(effortRecord?.description)?.trim() ? { description: asString(effortRecord?.description)!.trim() } : {}),
          }];
        });
      const advertisedServiceTiers = (asArray(itemRecord?.serviceTiers) ?? asArray(itemRecord?.supportedServiceTiers) ?? [])
        .flatMap((candidate) => {
          if (typeof candidate === "string" && candidate.trim()) return [{ value: candidate.trim(), label: candidate.trim() }];
          const tierRecord = asRecord(candidate);
          const tier = asString(tierRecord?.id)?.trim() || asString(tierRecord?.serviceTier)?.trim();
          if (!tier) return [];
          return [{
            value: tier,
            label: asString(tierRecord?.name)?.trim() || (tier === "fast" ? "Fast" : tier),
            ...(asString(tierRecord?.description)?.trim() ? { description: asString(tierRecord?.description)!.trim() } : {}),
          }];
        });
      const knownFastMode = getKnownModelExecutionProfile("codex-cli", null, modelId).controls
        .find((control) => control.id === "serviceTier")?.options.some((option) => option.value === "fast") === true;
      let serviceTiers = advertisedServiceTiers;
      if (serviceTiers.length === 0 && knownFastMode) {
        serviceTiers = [{ value: "fast", label: "Fast", description: "Use Codex fast mode (higher credit consumption)." }];
      }
      const defaultReasoningEffort =
        asString(itemRecord?.defaultReasoningEffort)?.trim() || asString(itemRecord?.default_reasoning_effort)?.trim() || "auto";
      const executionControls = [
        ...(supportedReasoningEfforts.length > 0
          ? [{
              id: "reasoningEffort",
              label: "Effort",
              defaultValue: defaultReasoningEffort,
              options: [{ value: "auto", label: "Provider default" }, ...supportedReasoningEfforts],
            }]
          : []),
        ...(serviceTiers.length > 0
          ? [{
              id: "serviceTier",
              label: "Speed",
              defaultValue: "auto",
              options: [{ value: "auto", label: "Standard" }, ...serviceTiers],
            }]
          : []),
      ];
      return {
        modelId,
        displayName,
        source: "provider",
        ...(executionControls.length > 0
          ? { config: { [MODEL_CONFIG_EXECUTION_PROFILE_KEY]: { source: "provider", controls: executionControls } } }
          : {}),
      };
    })
    .filter((model): model is ProviderAvailableModel => model !== null);
  return {
    models,
    ...(nextCursor ? { nextCursor } : {}),
  };
};

export const requestCodexAvailableModels = async (
  client: CodexModelListClient,
): Promise<ProviderAvailableModel[]> => {
  const models: ProviderAvailableModel[] = [];
  const seenModelIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
    const cursorKey = cursor ?? "";
    if (seenCursors.has(cursorKey)) {
      break;
    }
    seenCursors.add(cursorKey);

    const page = parseCodexModelListPage(
      await client.request("model/list", cursor ? { cursor } : {}, INITIALIZE_TIMEOUT_MS),
    );
    for (const model of page.models) {
      const key = model.modelId.toLowerCase();
      if (seenModelIds.has(key)) {
        continue;
      }
      seenModelIds.add(key);
      models.push(model);
    }
    if (!page.nextCursor) {
      break;
    }
    cursor = page.nextCursor;
  }

  return models;
};

class CodexAppServerProbeClient implements CodexModelListClient {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly output: readline.Interface;
  private nextRequestId = 1;
  private stopped = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.output = readline.createInterface({ input: child.stdout });
    child.stderr.resume();
    this.output.on("line", (line) => {
      this.handleStdoutLine(line);
    });
    child.on("error", (error) => {
      this.rejectPending(error);
    });
    child.on("exit", (code, signal) => {
      if (this.stopped) {
        return;
      }
      const detail = signal ? `signal ${signal}` : `exit code ${String(code)}`;
      this.rejectPending(new Error(`Codex app-server exited during model discovery (${detail}).`));
    });
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: {
        name: "buildwarden_desktop",
        title: "BuildWarden Desktop",
        version: "0.4.3",
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    this.writeMessage({ method: "initialized" });
    try {
      await this.request("account/read", {}, 5_000);
    } catch {
      // Older/newer Codex builds may vary here. Model discovery can continue without account metadata.
    }
  }

  async request<T = unknown>(method: string, params: unknown, timeoutMs = INITIALIZE_TIMEOUT_MS): Promise<T> {
    const id = this.nextRequestId++;
    const result = await new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);
      this.pending.set(String(id), {
        method,
        timeout,
        resolve,
        reject,
      });
      this.writeMessage({ id, method, params });
    });
    return result as T;
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.rejectPending(new Error("Codex model discovery stopped before the request completed."));
    this.output.close();
    return terminateCodexProcess(this.child);
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
    }

    if (this.isServerRequest(parsed)) {
      this.writeMessage({
        id: parsed.id,
        error: {
          code: -32601,
          message: `Unsupported request during model discovery: ${parsed.method}`,
        },
      });
    }

    if (this.isResponse(parsed)) {
      this.handleResponse(parsed);
    }
  }

  private handleResponse(response: JsonRpcResponse): void {
    const key = String(response.id);
    const pending = this.pending.get(key);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pending.delete(key);
    if (response.error?.message) {
      pending.reject(new Error(`${pending.method} failed: ${response.error.message}`));
      return;
    }
    pending.resolve(response.result);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private writeMessage(message: unknown): void {
    if (!this.child.stdin.writable) {
      throw new Error("Cannot write to the active Codex app-server session stdin.");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private isServerRequest(value: unknown): value is JsonRpcRequest {
    return isRecord(value) && typeof value.method === "string" && (typeof value.id === "string" || typeof value.id === "number");
  }

  private isResponse(value: unknown): value is JsonRpcResponse {
    return isRecord(value) && (typeof value.id === "string" || typeof value.id === "number") && !("method" in value);
  }
}

/** Short-lived native control connection; no thread or model turn is started. */
export async function withCodexAccountClient<T>(options: {
  config?: Record<string, unknown>;
  cwd?: string;
  networkProxy?: NetworkProxyRuntimeConfig;
}, action: (client: CodexModelListClient) => Promise<T>): Promise<T> {
  const cwd = options.cwd ?? process.cwd();
  const { binaryPath, homePath } = resolveCodexCliConfig(options.config);
  const child = spawnCodexProcess(binaryPath, ["-c", "shell_environment_policy.inherit=all", "app-server"], {
    cwd,
    env: buildCodexProcessEnv(cwd, homePath, options.networkProxy),
  });
  const client = new CodexAppServerProbeClient(child);
  try {
    await client.initialize();
    return await action(client);
  } finally {
    await client.stop();
  }
}

export async function listAvailableModelsWithCodexCli(options: {
  config?: Record<string, unknown>;
  cwd?: string;
  networkProxy?: NetworkProxyRuntimeConfig;
}): Promise<ProviderAvailableModel[]> {
  return withCodexAccountClient(options, requestCodexAvailableModels);
}

/** Revert the selected native turn and its successors without executing a model turn or touching files. */
export async function rewindCodexConversation(client: CodexModelListClient, threadId: string, beforeTurnId: string): Promise<void> {
  const resumed = asRecord(await client.request("thread/resume", { threadId }));
  const thread = asRecord(resumed?.thread);
  if (asString(thread?.id) !== threadId) throw new Error("Codex resumed a different thread.");
  if (asRecord(thread?.status)?.type === "active") throw new Error("The native Codex thread is still active.");
  try {
    // Current protocol: https://learn.chatgpt.com/docs/app-server#revert-thread-history
    await client.request("thread/revert", { threadId, beforeTurnId });
  } catch (error) {
    if (!(error instanceof Error) || !/unknown method|method not found|unsupported.*thread\/revert/i.test(error.message)) throw error;
    // Older installations expose rollback by turn count. Count native turns, never UI messages.
    const read = asRecord(await client.request("thread/read", { threadId, includeTurns: true }));
    const turns = asArray(asRecord(read?.thread)?.turns);
    const index = turns?.findIndex((turn) => asRecord(turn)?.id === beforeTurnId) ?? -1;
    if (!turns || index < 0) throw new Error("The native rewind boundary is unavailable.");
    if (turns.some((turn) => asRecord(turn)?.status === "inProgress")) throw new Error("The native Codex thread is still active.");
    await client.request("thread/rollback", { threadId, numTurns: turns.length - index });
  }
}

class CodexServerRequestHandler {
  constructor(
    private readonly requestShellApproval: ((command: string) => Promise<ShellApprovalDecision>) | undefined,
    private readonly requestUserInput: ((request: RunUserInputRequest) => Promise<RunUserInputAnswers>) | undefined,
    private readonly onChunk: ((chunk: HarnessRunChunk) => void) | undefined,
    private readonly toolContext: HarnessToolContext | undefined,
    private readonly writeResponse: (message: unknown) => void,
    /** Resolves once the files of a change are read, so accepting it cannot let the patch overtake the reads. */
    private readonly beforeFileChangeAccepted: (itemId: string | undefined) => Promise<void> = async () => undefined,
  ) {}

  handle(request: JsonRpcRequest): void {
    if (request.method === "item/tool/call") {
      this.handleToolCall(request);
      return;
    }
    if (request.method === "item/commandExecution/requestApproval") {
      this.handleCommandApproval(request);
      return;
    }
    if (request.method === "item/fileRead/requestApproval" || request.method === "item/fileChange/requestApproval") {
      const title = request.method === "item/fileRead/requestApproval" ? "Codex file read approval" : "Codex file change approval";
      void requestCodexApproval(this.requestUserInput, request, title).then(async (approved) => {
        if (approved && request.method === "item/fileChange/requestApproval") {
          await this.beforeFileChangeAccepted(asString(asRecord(request.params)?.itemId));
        }
        this.writeResponse({ id: request.id, result: { decision: approved ? "accept" : "decline" } });
      });
      return;
    }
    if (request.method === "item/permissions/requestApproval") {
      const permissions = asRecord(asRecord(request.params)?.permissions);
      void (async () => {
        const approved = permissions && await requestCodexApproval(this.requestUserInput, request, "Codex permission approval", true);
        this.writeResponse({ id: request.id, result: { permissions: approved ? permissions : {}, scope: "turn" } });
      })();
      return;
    }
    if (request.method === "item/tool/requestUserInput") {
      this.handleUserInput(request);
      return;
    }
    this.writeResponse({
      id: request.id,
      error: { code: -32601, message: `Unsupported request: ${request.method}` },
    });
  }

  private handleToolCall(request: JsonRpcRequest): void {
    const params = asRecord(request.params);
    const toolName = asString(params?.tool);
    const callId = asString(params?.callId) ?? String(request.id);
    const argumentsRecord = asRecord(params?.arguments) ?? {};
    const definition = this.toolContext?.tools.find((tool) => tool.name === toolName);
    if (!definition || !this.toolContext || !toolName) {
      this.writeResponse({
        id: request.id,
        result: {
          success: false,
          contentItems: [{ type: "inputText", text: `Unknown BuildWarden tool: ${toolName ?? "(missing)"}` }],
        },
      });
      return;
    }
    this.onChunk?.({
      type: "tool-call",
      title: `Tool call: ${toolName}`,
      value: JSON.stringify(argumentsRecord),
      metadata: { toolName, callId, provider: "codex-cli", ...toolPresentation(toolName, argumentsRecord) },
    });
    void this.toolContext.executeTool({
      id: callId,
      name: toolName,
      arguments: argumentsRecord,
    } as RunToolCall).then((result) => {
      this.onChunk?.({
        type: "tool-result",
        title: `Tool result: ${toolName}`,
        value: result.content,
        metadata: { toolName, callId, ok: result.ok, provider: "codex-cli", ...toolPresentation(toolName, argumentsRecord), ...result.metadata, toolResultImages: result.images },
      });
      this.writeResponse({
        id: request.id,
        result: {
          success: result.ok,
          contentItems: [{ type: "inputText", text: result.content }, ...(result.images ?? []).map((image) => ({ type: "inputImage", imageUrl: `data:${image.mimeType};base64,${image.data}` }))],
        },
      });
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.onChunk?.({
        type: "tool-result",
        title: `Tool result: ${toolName}`,
        value: message,
        metadata: { toolName, callId, ok: false, provider: "codex-cli" },
      });
      this.writeResponse({
        id: request.id,
        result: {
          success: false,
          contentItems: [{ type: "inputText", text: message }],
        },
      });
    });
  }

  private handleCommandApproval(request: JsonRpcRequest): void {
    const params = asRecord(request.params);
    const command =
      asString(params?.command) ??
      asString(asRecord(params?.item)?.command) ??
      asString(asRecord(asArray(asRecord(params?.item)?.commandActions)?.[0])?.command);
    // Command-only allowlists cannot authorize new network/filesystem scope or stdin actions.
    const useShellApproval = command && this.requestShellApproval && !params?.networkApprovalContext &&
      !params?.additionalPermissions && (!params?.kind || params.kind === "command");
    void (async () => {
      const decision = useShellApproval
        ? await this.requestShellApproval!(command)
        : await requestCodexApproval(this.requestUserInput, request, "Codex command approval") ? "allow-once" : "deny";
      const availableDecisions = asArray(params?.availableDecisions);
      const approved = decision !== "deny" && (!availableDecisions || availableDecisions.includes("accept"));
      this.writeResponse({
        id: request.id,
        result: { decision: approved ? "accept" : availableDecisions?.includes("cancel") && !availableDecisions.includes("decline") ? "cancel" : "decline" },
      });
    })().catch((error) => {
      this.writeResponse({
        id: request.id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Shell approval failed.",
        },
      });
    });
  }

  private handleUserInput(request: JsonRpcRequest): void {
    const params = asRecord(request.params);
    const item = asRecord(params?.item);
    const prompt =
      asString(params?.prompt)?.trim() ||
      asString(params?.question)?.trim() ||
      asString(params?.message)?.trim() ||
      asString(item?.prompt)?.trim() ||
      asString(item?.question)?.trim() ||
      asString(item?.message)?.trim() ||
      "";
    const questionSource = asArray(params?.questions) ? params : item ?? params ?? {};
    const questions = normalizeUserInputQuestions(questionSource, prompt || "Codex requested user input.");
    const hasStructuredQuestions = questions.length > 0;
    const displayContent = prompt || (hasStructuredQuestions ? "" : stringifyValue(params));
    if (this.requestUserInput) {
      void this.requestAnswers(request, displayContent, questions, params);
      return;
    }
    this.onChunk?.({
      type: "user-input-requested",
      title: "Codex question",
      value: displayContent,
      metadata: {
        provider: "codex-cli",
        requestKind: "user-input",
        requestStatus: "opened",
        requestId: request.id,
        userInputQuestions: questions,
        rawRequestMethod: request.method,
        rawRequestParams: params ?? {},
      },
    });
    this.writeResponse({
      id: request.id,
      error: {
        code: -32601,
        message: "BuildWarden does not support Codex request_user_input in this mode.",
      },
    });
  }

  private async requestAnswers(
    request: JsonRpcRequest,
    displayContent: string,
    questions: RunUserInputRequest["questions"],
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    try {
      const answers = await this.requestUserInput?.({
        requestId: String(request.id),
        title: "Codex question",
        content: displayContent,
        questions,
        metadata: {
          provider: "codex-cli",
          rawRequestMethod: request.method,
          rawRequestParams: params ?? {},
        },
      });
      if (!answers) throw new Error("No answers were returned for Codex user input.");
      this.writeResponse({ id: request.id, result: { answers: toCodexUserInputAnswers(answers) } });
    } catch (error) {
      this.writeResponse({
        id: request.id,
        error: { code: -32000, message: error instanceof Error ? error.message : "User input failed." },
      });
    }
  }
}

// Exported for focused subagent-routing tests; production code should use the
// harness adapter instead of constructing sessions directly.
export class CodexAppServerSession {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly output: readline.Interface;
  private nextRequestId = 1;
  private threadId: string | null = null;
  private resumedThread = false;
  private turnId: string | null = null;
  private readonly completedTurnIds = new Set<string>();
  private usage: RunTokenUsage = { inputTokens: 0, outputTokens: 0 };
  private assistantText = "";
  private stopped = false;
  private readonly activeItemTypes = new Map<string, string>();
  private transportError: Error | undefined;
  private turnIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pendingServerRequests = new Set<JsonRpcId>();
  private readonly itemOutputs = new Map<string, string>();
  private readonly itemPhases = new Map<string, string>();
  private readonly agentMessages = new Map<string, string>();
  private readonly asyncQuestions = new Map<string, RunUserInputRequest>();
  private readonly answeredAsyncQuestionIds = new Set<string>();
  private readonly lifetime = new AbortController();
  private readonly reasoningMessages = new Map<string, string>();
  private readonly planMessages = new Map<string, string>();
  private readonly commandExecutions = new Map<string, CommandExecutionContext>();
  private readonly fileChangeSnapshots = new Map<string, FileChangeSnapshot>();
  private readonly pendingFileChangeEmissions = new Set<Promise<void>>();
  private readonly serverRequestHandler: CodexServerRequestHandler;
  // Collab subagents keyed by their child thread id. All notifications on this
  // connection that carry a thread id other than the session's own thread
  // belong to a spawned subagent thread.
  private readonly subagents = new Map<string, RunSubagentInfo>();
  private activeSubagentId: string | null = null;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly requestThreadId: string,
    private readonly cwd: string,
    private readonly requestShellApproval: ((command: string) => Promise<ShellApprovalDecision>) | undefined,
    private readonly requestUserInput: ((request: RunUserInputRequest) => Promise<RunUserInputAnswers>) | undefined,
    private readonly onChunk: ((chunk: HarnessRunChunk) => void) | undefined,
    private readonly toolContext?: HarnessToolContext,
    private readonly devLogger?: { log: (event: string, data: unknown) => void },
    private readonly instructions?: string,
    private readonly mcpServers?: RunExecutionRequest["mcpServers"],
  ) {
    this.serverRequestHandler = new CodexServerRequestHandler(
      this.requestShellApproval,
      this.requestUserInput,
      this.onChunk,
      this.toolContext,
      (message) => this.writeServerResponse(message),
      async (itemId) => { if (itemId) await this.fileChangeSnapshots.get(itemId)?.ready; },
    );
    if (devLogger && mcpServers?.length) {
      const secrets = mcpServers.flatMap((server) => Object.values(server.headers ?? {})).filter(Boolean);
      const redact = (value: unknown): unknown => {
        if (typeof value === "string") {
          let redacted = value;
          for (const secret of secrets) {
            redacted = redacted.split(JSON.stringify(secret).slice(1, -1)).join("[REDACTED]").split(secret).join("[REDACTED]");
          }
          return redacted;
        }
        if (Array.isArray(value)) return value.map(redact);
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry)]));
        return value;
      };
      this.devLogger = { log: (event, data) => devLogger.log(event, redact(data)) };
    }
    this.output = readline.createInterface({ input: child.stdout });
    this.output.on("line", (line) => {
      this.handleStdoutLine(line);
    });
    this.output.on("close", () => {
      if (!this.stopped) this.failPendingRequests(new Error("Codex app-server output disconnected."));
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      const message = chunk.toString().trim();
      if (!message) {
        return;
      }
      this.devLogger?.log("codex.stderr", { message });
      this.onChunk?.({
        type: "status",
        title: "Codex CLI",
        value: message,
        metadata: { silent: true },
      });
    });
    this.child.on("error", (error) => {
      this.failPendingRequests(error instanceof Error ? error : new Error(String(error)));
    });
    this.child.on("exit", (code, signal) => {
      if (this.stopped) {
        return;
      }
      this.failPendingRequests(new Error(`Codex app-server exited early (code=${code ?? "null"}, signal=${signal ?? "null"}).`));
    });
  }

  getResult(): TurnExecutionResult {
    return {
      summary: this.assistantText.trim() || "Codex run completed.",
      threadId: this.threadId ?? this.requestThreadId,
      usage: this.usage,
    };
  }

  getThreadId(): string | null {
    return this.threadId;
  }

  /** Adds user input to the running turn. Rejects when no turn is running or Codex refuses it. */
  async steerTurn(prompt: string, attachments: ChatAttachmentPayload[] | undefined): Promise<void> {
    if (this.stopped || !this.pending.has("__turn_complete__")) {
      throw new Error("The Codex turn is not running.");
    }
    if (!this.threadId || !this.turnId) {
      throw new Error("The Codex turn is still starting. Try again in a moment.");
    }
    if (this.transportError || !this.child.stdin.writable) {
      throw new Error("The Codex session is no longer connected.");
    }
    try {
      await this.sendRequest("turn/steer", {
        threadId: this.threadId,
        expectedTurnId: this.turnId,
        input: buildTurnInput(prompt, attachments),
      }, CODEX_TURN_STEER_TIMEOUT_MS);
    } catch (error) {
      // An RPC error is Codex refusing the input. Anything else (timeout, lost process)
      // happened after the request was written, so Codex may still have taken it.
      if (error instanceof CodexRpcError) throw error;
      throw new SteerOutcomeUnknownError(error instanceof Error ? error.message : String(error));
    }
    this.recordTurnActivity();
  }

  /** True only when `thread/resume` reattached the prior thread, so its cumulative usage carries over. */
  didResumeThread(): boolean {
    return this.resumedThread;
  }

  /** `scope: "agent"` after a finished turn keeps commands Codex started running. */
  stop(scope: AgentShutdownScope = "tree"): Promise<void> {
    if (this.stopped) {
      return terminateCodexProcess(this.child, scope);
    }
    this.stopped = true;
    this.failPendingRequests(new Error("Codex session stopped before the request completed."));
    this.pendingServerRequests.clear();
    this.output.close();
    return terminateCodexProcess(this.child, scope);
  }

  private failPendingRequests(error: Error): void {
    this.transportError = error;
    this.lifetime.abort(error);
    clearTimeout(this.turnIdleTimer);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private recordTurnActivity(): void {
    clearTimeout(this.turnIdleTimer);
    if (this.stopped || !this.pending.has("__turn_complete__") || this.pendingServerRequests.size > 0) return;
    this.turnIdleTimer = setTimeout(() => {
      // Silence is not a turn deadline: reasoning and tools can legitimately run
      // for hours. Probe the connection with a separately bounded control request.
      void this.sendRequest("thread/read", { threadId: this.threadId, includeTurns: true }).then(
        (response) => {
          const thread = asRecord(asRecord(response)?.thread);
          const turn = asArray(thread?.turns)?.map(asRecord).find((entry) => entry?.id === this.turnId);
          const status = asString(turn?.status)?.toLowerCase();
          // Recover a missed terminal notification, but never mistake an older turn for this one.
          if (status === "interrupted") {
            this.pending.get("__turn_complete__")?.reject(new Error("Codex turn was interrupted."));
          } else if (status === "completed" || status === "failed") {
            this.handleTurnCompleted({ turn });
          }
          this.recordTurnActivity();
        },
        (error: unknown) => {
          // Even an unsupported-method reply proves that the transport is alive.
          // Older servers can reject this optional probe while executing a healthy turn.
          if (error instanceof CodexRpcError) this.recordTurnActivity();
          else this.pending.get("__turn_complete__")?.reject(
            new Error(`Codex stopped responding after an idle period: ${error instanceof Error ? error.message : String(error)}`),
          );
        },
      );
    }, TURN_IDLE_CHECK_MS);
  }

  async initialize(modelId: string, cwd: string, previousThreadId?: string | null, yoloMode = false): Promise<void> {
    await this.sendRequest("initialize", {
      clientInfo: {
        name: "buildwarden_desktop",
        title: "BuildWarden Desktop",
        version: "0.4.3",
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    this.writeMessage({ method: "initialized" });
    try {
      await this.sendRequest("account/read", {});
    } catch {
      // Older/newer Codex builds may vary here. The app server still works without this call.
    }

    if (previousThreadId && await this.resumeThread(previousThreadId, modelId, cwd, yoloMode)) {
      return;
    }

    const started = await this.sendRequest("thread/start", {
      model: modelId,
      cwd,
      approvalPolicy: yoloMode ? CODEX_YOLO_APPROVAL_POLICY : CODEX_APPROVAL_POLICY,
      sandbox: yoloMode ? CODEX_YOLO_SANDBOX_MODE : CODEX_SANDBOX_MODE,
      experimentalRawEvents: false,
      developerInstructions: this.instructions,
      ...this.projectMcpConfig(),
      dynamicTools: this.toolContext?.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })) ?? [],
    });
    const threadId = this.readThreadId(started);
    if (!threadId) {
      throw new Error("Codex thread/start did not return a thread id.");
    }
    this.threadId = threadId;
    this.reportServedModel(started);
  }

  /** The app server answers thread/start and thread/resume with the model the thread runs on. */
  private reportServedModel(response: unknown): void {
    const model = asString(asRecord(response)?.model)?.trim();
    if (model) this.onChunk?.(buildExecutedModelChunk(model));
  }

  private async resumeThread(threadId: string, modelId: string, cwd: string, yoloMode: boolean): Promise<boolean> {
    try {
      const resumed = await this.sendRequest("thread/resume", {
        threadId,
        developerInstructions: this.instructions,
        ...this.projectMcpConfig(),
        model: modelId,
        cwd,
        approvalPolicy: yoloMode ? CODEX_YOLO_APPROVAL_POLICY : CODEX_APPROVAL_POLICY,
        sandbox: yoloMode ? CODEX_YOLO_SANDBOX_MODE : CODEX_SANDBOX_MODE,
      });
      const resumedThreadId = this.readThreadId(resumed);
      if (!resumedThreadId) {
        return false;
      }
      this.threadId = resumedThreadId;
      this.resumedThread = true;
      this.reportServedModel(resumed);
      return true;
    } catch (error) {
      if (!isRecoverableThreadResumeError(error)) {
        throw error;
      }
      return false;
    }
  }

  private projectMcpConfig(): { config?: Record<string, unknown> } {
    if (!this.mcpServers?.length) return {};
    return { config: { mcp_servers: Object.fromEntries(this.mcpServers.map((server, index) => [
      `buildwarden_project_${index + 1}`,
      { url: server.url, http_headers: server.headers ?? {}, required: server.required === true },
    ])) } };
  }

  async startTurn(input: CodexTurnInput): Promise<TurnExecutionResult> {
    let nextInput = input;
    for (;;) {
      this.asyncQuestions.clear();
      const result = await this.startNativeTurn(nextInput);
      if (!this.requestUserInput || this.asyncQuestions.size === 0) return result;
      // Async question messages finish their native turn. Keep the worker alive while
      // the user chooses, then continue the same thread with those answers.
      const answers: string[] = [];
      const signal = AbortSignal.any([input.signal, this.lifetime.signal]);
      for (const [itemId, request] of this.asyncQuestions) {
        answers.push(await answerCodexAsyncQuestion(request, this.requestUserInput, signal));
        this.answeredAsyncQuestionIds.add(itemId);
      }
      signal.throwIfAborted();
      this.assistantText = "";
      nextInput = {
        ...input,
        prompt: `Answers to your questions:\n${answers.join("\n")}\nContinue using these answers.`,
        repoContext: undefined,
        attachments: undefined,
        nativeCommand: false,
      };
    }
  }

  private async startNativeTurn(input: CodexTurnInput): Promise<TurnExecutionResult> {
    if (!this.threadId) {
      throw new Error("Codex session was not initialized.");
    }
    if (input.signal.aborted) throw new Error("Run cancelled.");
    this.lifetime.signal.throwIfAborted();
    this.turnId = null;

    const turnCompletion = new Promise<TurnExecutionResult>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.turnIdleTimer);
        input.signal.removeEventListener("abort", abortListener);
        if (error) {
          reject(error);
          return;
        }
        resolve(this.getResult());
      };

      const abortListener = () => {
        void this.interruptTurn().finally(() => {
          settle(new Error("Run cancelled."));
          this.stop();
        });
      };
      input.signal.addEventListener("abort", abortListener, { once: true });

      const finish = (error?: Error) => {
        clearTimeout(this.turnIdleTimer);
        const pendingEmissions = [...this.pendingFileChangeEmissions];
        if (error || input.signal.aborted || pendingEmissions.length === 0) {
          settle(error);
          return;
        }
        void Promise.allSettled(pendingEmissions).then(() => settle());
      };

      this.pending.set("__turn_complete__", {
        method: "turn/completed",
        resolve: () => {
          this.pending.delete("__turn_complete__");
          finish();
        },
        reject: (error) => {
          this.pending.delete("__turn_complete__");
          finish(error);
        },
      });
    });
    // A process failure may reject completion while turn/start is still pending.
    // Attach a handler immediately; the original promise remains the turn result.
    void turnCompletion.catch(() => undefined);
    this.recordTurnActivity();

    const reasoningEffort = resolveCodexReasoningEffort(input.providerOptions, input.modelConfig);
    const serviceTier = resolveCodexServiceTier(input.providerOptions);
    try {
      const response = await this.sendRequest("turn/start", {
        threadId: this.threadId,
        input: buildTurnInput(
          buildPromptForMode({
            prompt: input.prompt,
            inputMode: input.mode,
            repoContext: input.repoContext,
            isChat: input.isChat,
            nativeCommand: input.nativeCommand,
          }),
          input.attachments,
        ),
        model: input.modelId,
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        collaborationMode: buildCollaborationMode(input.mode, input.modelId, reasoningEffort),
      });
      const turnId = asString(asRecord(asRecord(response)?.turn)?.id);
      if (!turnId) throw new Error("Codex turn/start did not return a turn id.");
      this.turnId = turnId;
      this.onChunk?.({
        type: "status",
        value: input.isChat ? "Chat started." : "Codex is working in the workspace.",
        metadata: { providerTurn: { threadId: this.threadId, turnId } },
      });
    } catch (error) {
      this.pending.get("__turn_complete__")?.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return turnCompletion;
  }

  private async interruptTurn(): Promise<void> {
    this.cancelActiveSubagents();
    if (!this.threadId || !this.turnId) {
      return;
    }
    try {
      await this.sendRequest("turn/interrupt", {
        threadId: this.threadId,
        turnId: this.turnId,
      }, 5_000);
    } catch {
      // Best effort before terminating the child process.
    }
  }

  // Interrupting the parent turn tears down its collab agent threads too.
  private cancelActiveSubagents(): void {
    for (const info of this.subagents.values()) {
      if (!isTerminalRunSubagentStatus(info.status)) {
        this.emitSubagentUpdate(info.id, { status: "cancelled", endedAtMs: Date.now() });
      }
    }
  }

  private handleStdoutLine(line: string): void {
    this.devLogger?.log("codex.stdout", { line });
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    if (this.isServerNotification(parsed)) {
      this.recordTurnActivity();
      this.handleNotification(parsed);
      return;
    }

    if (this.isServerRequest(parsed)) {
      this.handleServerRequest(parsed);
      return;
    }

    if (this.isResponse(parsed)) {
      this.recordTurnActivity();
      this.handleResponse(parsed);
    }
  }

  private handleServerRequest(request: JsonRpcRequest): void {
    this.devLogger?.log("codex.rpc.request", request);
    this.pendingServerRequests.add(request.id);
    this.recordTurnActivity();
    this.serverRequestHandler.handle(request);
  }

  private writeServerResponse(message: unknown): void {
    const id = asRecord(message)?.id;
    if (typeof id === "number" || typeof id === "string") this.pendingServerRequests.delete(id);
    this.recordTurnActivity();
    if (this.stopped || !this.child.stdin.writable) {
      return;
    }
    try {
      this.writeMessage(message);
    } catch (error) {
      this.devLogger?.log("codex.rpc.response.write-failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Emits a chunk, stamping it with the owning subagent id when the current
  // notification came from a child (subagent) thread.
  private emit(chunk: HarnessRunChunk): void {
    if (!this.activeSubagentId) {
      this.onChunk?.(chunk);
      return;
    }
    this.onChunk?.({
      ...chunk,
      metadata: {
        ...chunk.metadata,
        subagentId: this.activeSubagentId,
      },
    });
  }

  private emitSubagentUpdate(childThreadId: string, update: Partial<RunSubagentInfo>): void {
    const previous = this.subagents.get(childThreadId);
    const next = mergeRunSubagentInfo(previous, {
      id: childThreadId,
      source: "codex-cli",
      status: update.status ?? previous?.status ?? "running",
      ...(update.name ? { name: update.name } : {}),
      ...(update.model ? { model: update.model } : {}),
      ...(update.description ? { description: update.description } : {}),
      ...(update.prompt ? { prompt: update.prompt } : {}),
      ...(update.summary ? { summary: update.summary } : {}),
      ...(update.activity ? { activity: update.activity } : {}),
      ...(update.lastToolName ? { lastToolName: update.lastToolName } : {}),
      ...(update.usage ? { usage: update.usage } : {}),
      ...(update.startedAtMs !== undefined ? { startedAtMs: update.startedAtMs } : {}),
      ...(update.endedAtMs !== undefined ? { endedAtMs: update.endedAtMs } : {}),
    });
    this.subagents.set(childThreadId, next);
    this.onChunk?.(buildRunSubagentChunk(next));
  }

  private readNotificationThreadId(params: Record<string, unknown> | undefined): string | undefined {
    return asString(params?.threadId) ?? asString(asRecord(params?.thread)?.id);
  }

  private handleNotification(notification: JsonRpcNotification): void {
    this.devLogger?.log("codex.rpc.notification", notification);
    const params = asRecord(notification.params);
    const notificationThreadId = this.readNotificationThreadId(params);
    if (this.threadId && notificationThreadId && notificationThreadId !== this.threadId) {
      // A spawned subagent thread shares this connection. Never let its
      // lifecycle end the parent turn or leak into the parent transcript.
      this.handleChildThreadNotification(notificationThreadId, notification, params);
      return;
    }
    this.handleThreadNotificationBody(notification, params);
  }

  private handleChildTurnCompleted(childThreadId: string, params: Record<string, unknown> | undefined): void {
    const turn = asRecord(params?.turn);
    const failed = (asString(turn?.status) ?? "").toLowerCase() === "failed";
    const errorMessage = asString(asRecord(turn?.error)?.message);
    this.emitSubagentUpdate(childThreadId, {
      status: failed ? "failed" : "completed",
      ...(failed && errorMessage ? { summary: errorMessage } : {}),
      endedAtMs: Date.now(),
    });
  }

  private handleChildError(childThreadId: string, params: Record<string, unknown> | undefined): void {
    if (params?.willRetry === true) {
      return;
    }
    const message = asString(asRecord(params?.error)?.message);
    this.emitSubagentUpdate(childThreadId, { status: "failed", ...(message ? { summary: message } : {}) });
  }

  private handleChildThreadNotification(
    childThreadId: string,
    notification: JsonRpcNotification,
    params: Record<string, unknown> | undefined,
  ): void {
    const method = notification.method;
    if (method === "turn/started") {
      this.emitSubagentUpdate(childThreadId, { status: "running", startedAtMs: Date.now() });
      return;
    }
    if (method === "turn/completed") {
      this.handleChildTurnCompleted(childThreadId, params);
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      const totalTokens = asNumber(asRecord(asRecord(params?.tokenUsage)?.total)?.totalTokens);
      if (totalTokens !== undefined) {
        this.emitSubagentUpdate(childThreadId, { usage: { totalTokens } });
      }
      return;
    }
    if (method === "error") {
      this.handleChildError(childThreadId, params);
      return;
    }
    if (CODEX_CHILD_ACTIVITY_NOTIFICATIONS.has(method)) {
      this.activeSubagentId = childThreadId;
      try {
        this.handleThreadNotificationBody(notification, params);
      } finally {
        this.activeSubagentId = null;
      }
    }
    // Remaining child-thread lifecycle noise (status changes, MCP startup,
    // plan updates) has no bearing on the parent run.
  }

  private handleThreadNotificationBody(notification: JsonRpcNotification, params: Record<string, unknown> | undefined): void {
    switch (notification.method) {
      case "thread/started":
        this.threadId = this.readThreadId(params) ?? this.threadId;
        return;
      case "thread/tokenUsage/updated":
        this.handleTokenUsageUpdated(params);
        return;
      case "turn/completed":
        this.handleTurnCompleted(params);
        return;
      case "error":
        this.handleThreadError(params);
        return;
      case "item/agentMessage/delta":
        this.handleAgentMessageDelta(params);
        return;
      case "item/reasoning/summaryTextDelta":
        this.handleReasoningDelta(params);
        return;
      case "item/plan/delta":
        this.handlePlanDelta(params);
        return;
      case "turn/plan/updated":
        this.handlePlanProgress(params);
        return;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        this.handleItemOutputDelta(params);
        return;
      case "item/started":
      case "item/completed":
        this.handleItemLifecycle(notification.method, params);
    }
  }

  private emitUsageUpdated(): void {
    this.onChunk?.({ type: "status", value: "Usage updated.", metadata: { silent: true, usageTotals: this.usage } });
  }

  private handleTokenUsageUpdated(params: Record<string, unknown> | undefined): void {
    this.usage = normalizeCodexTokenUsage(asRecord(params?.tokenUsage) ?? params);
    this.emitUsageUpdated();
  }

  private handleTurnCompleted(params: Record<string, unknown> | undefined): void {
    const turn = asRecord(params?.turn);
    const turnId = asString(turn?.id);
    // A new turn can complete before turn/start responds. Reject known old IDs
    // even in that startup window, without dropping the new turn's completion.
    if (turnId && (this.completedTurnIds.has(turnId) || (this.turnId && turnId !== this.turnId))) return;
    if (turnId) this.completedTurnIds.add(turnId);
    // Also recover questions when only the terminal turn snapshot was delivered.
    for (const item of asArray(turn?.items) ?? []) {
      const record = asRecord(item);
      if (record?.type === "agentMessage") this.captureAsyncQuestions(record, asString(record.id));
    }
    const errorMessage = asString(asRecord(turn?.error)?.message);
    // turn/completed carries no usage on current Codex builds; overwriting here would
    // discard the cached/reasoning breakdown collected from thread/tokenUsage/updated.
    // An empty or unrecognized usage payload normalizes to zeros, so check the
    // normalized counts rather than the presence of the field.
    const turnUsage = normalizeCodexTokenUsage(asRecord(turn?.usage));
    if (hasCodexUsageTokens(turnUsage)) {
      this.usage = turnUsage;
    }
    this.emitUsageUpdated();
    const pendingTurn = this.pending.get("__turn_complete__");
    if (!pendingTurn) return;
    clearTimeout(pendingTurn.timeout);
    const status = (asString(turn?.status) ?? "").toLowerCase();
    if (status === "interrupted") {
      pendingTurn.reject(new Error("Codex turn was interrupted."));
    } else if (status === "failed") {
      pendingTurn.reject(new Error(errorMessage || "Codex turn failed."));
    } else {
      pendingTurn.resolve(null);
    }
  }

  private handleThreadError(params: Record<string, unknown> | undefined): void {
    const message = asString(asRecord(params?.error)?.message) ?? "Codex app-server reported an error.";
    const willRetry = params?.willRetry === true;
    this.onChunk?.({
      type: willRetry ? "status" : "error",
      title: willRetry ? "Codex retrying" : "Codex error",
      value: message,
    });
    if (willRetry) return;
    const pendingTurn = this.pending.get("__turn_complete__");
    if (pendingTurn) {
      clearTimeout(pendingTurn.timeout);
      pendingTurn.reject(new Error(message));
    }
  }

  private handleAgentMessageDelta(params: Record<string, unknown> | undefined): void {
    const itemId = asString(params?.itemId) ?? `codex-agent:${this.turnId ?? "turn"}`;
    const delta = asString(params?.delta) ?? asString(asRecord(params?.content)?.text) ?? "";
    if (!delta) return;
    const nextValue = `${this.agentMessages.get(itemId) ?? ""}${delta}`;
    this.agentMessages.set(itemId, nextValue);
    if (!this.activeSubagentId && this.itemPhases.get(itemId) === "final_answer") this.assistantText = nextValue;
    this.emit({ type: "message", title: "Agent output", value: nextValue, metadata: { streamId: itemId, replace: true } });
  }

  private handleReasoningDelta(params: Record<string, unknown> | undefined): void {
    const itemId = asString(params?.itemId) ?? `codex-reasoning:${this.turnId ?? "turn"}`;
    const delta = asString(params?.delta) ?? "";
    if (!delta) return;
    const nextValue = `${this.reasoningMessages.get(itemId) ?? ""}${delta}`;
    this.reasoningMessages.set(itemId, nextValue);
    this.emit({
      type: "message",
      title: "Reasoning",
      value: nextValue,
      metadata: { streamId: itemId, replace: true, assistantKind: "reasoning" },
    });
  }

  private handlePlanDelta(params: Record<string, unknown> | undefined): void {
    const itemId = asString(params?.itemId) ?? `codex-plan:${this.turnId ?? "turn"}`;
    const delta = asString(params?.delta) ?? asString(asRecord(params?.content)?.text) ?? "";
    if (!delta) return;
    const nextValue = `${this.planMessages.get(itemId) ?? ""}${delta}`;
    this.planMessages.set(itemId, nextValue);
    this.onChunk?.({
      type: "plan-updated",
      title: "Proposed plan",
      value: nextValue,
      metadata: { provider: "codex-cli", planKind: "proposal", streamId: itemId, replace: true },
    });
  }

  private handlePlanProgress(params: Record<string, unknown> | undefined): void {
    const chunk = buildCodexPlanProgressChunk(params);
    if (chunk) this.onChunk?.(chunk);
  }

  private static readonly MAX_ITEM_STREAM_OUTPUT_CHARS = 32_000;

  private handleItemOutputDelta(params: Record<string, unknown> | undefined): void {
    const itemId = asString(params?.itemId) ?? asString(asRecord(params?.item)?.id) ?? "item";
    const delta = asString(params?.delta) ?? "";
    if (!delta) return;
    if (this.activeItemTypes.get(itemId) !== "commandExecution") return;
    const commandExecution = this.commandExecutions.get(itemId);
    if (commandExecution?.toolName !== "run_shell") return;
    const combined = `${this.itemOutputs.get(itemId) ?? ""}${delta}`;
    const nextValue =
      combined.length > CodexAppServerSession.MAX_ITEM_STREAM_OUTPUT_CHARS
        ? combined.slice(-CodexAppServerSession.MAX_ITEM_STREAM_OUTPUT_CHARS)
        : combined;
    this.itemOutputs.set(itemId, nextValue);
    this.emit({
      type: "tool-progress",
      title: "Tool progress: run_shell",
      value: nextValue,
      metadata: {
        toolName: "run_shell",
        callId: itemId,
        command: commandExecution.command,
        cwd: commandExecution.cwd,
        streamId: runShellActivityStreamId(itemId),
        shellStreaming: true,
        replace: true,
      },
    });
  }

  private handleItemLifecycle(method: "item/started" | "item/completed", params: Record<string, unknown> | undefined): void {
    const item = asRecord(params?.item) ?? params ?? {};
    const itemId = asString(item.id);
    const itemType = asString(item.type) ?? asString(item.kind) ?? "item";
    if (itemId) this.activeItemTypes.set(itemId, itemType);

    try {
      this.dispatchItemLifecycle(method, params, item, itemId, itemType);
    } finally {
      if (method === "item/completed" && itemId) {
        this.itemOutputs.delete(itemId);
        this.activeItemTypes.delete(itemId);
      }
    }
  }

  private dispatchItemLifecycle(
    method: "item/started" | "item/completed",
    params: Record<string, unknown> | undefined,
    item: Record<string, unknown>,
    itemId: string | undefined,
    itemType: string,
  ): void {
    switch (itemType) {
      case "agentMessage":
        this.handleAgentMessageItem(method, item, itemId);
        return;
      case "reasoning":
      case "userMessage":
        return;
      case "collabAgentToolCall":
        this.handleCollabAgentToolCallItem(item);
        return;
      case "subAgentActivity":
        this.handleSubagentActivityItem(item);
        return;
      case "plan":
        this.handlePlanItem(method, item, itemId);
        return;
      case "commandExecution":
        this.handleCommandExecutionItem(method, params, item, itemId);
        return;
      case "fileChange":
        this.handleFileChangeItem(method, item, itemId);
        return;
      case "imageView": {
        if (method !== "item/completed") return;
        const path = asString(item.path);
        if (!path) return;
        const destination = path.replace(/\\/g, "/").replace(/[%<>#?\s]/g, (character) => encodeURIComponent(character));
        this.emit({
          type: "message",
          title: "Viewed image",
          value: `![Viewed image](<${destination}>)`,
          metadata: { itemType, itemId, assistantKind: "image", ...(itemId ? { streamId: `image:${itemId}`, replace: true } : {}) },
        });
        return;
      }
      case "mcpToolCall": {
        const server = asString(item.server) ?? "MCP";
        const toolName = `${server}.${asString(item.tool) ?? "tool"}`;
        const output = presentToolResult(item.error ?? item.result);
        this.emit({
          type: method === "item/started" ? "tool-call" : "tool-result",
          title: toolName,
          value: method === "item/started" ? JSON.stringify(item.arguments ?? {}, null, 2) : output.text || "(no output)",
          metadata: {
            toolName, callId: itemId, provider: "codex-cli",
            ...toolPresentation(asString(item.tool) ?? "tool", item.arguments, server),
            ...(method === "item/completed" ? { ok: item.status !== "failed" && !item.error && !(isRecord(item.result) && item.result.isError === true), durationMs: item.durationMs, toolResultImages: output.images } : {}),
          },
        });
        return;
      }
      case "dynamicToolCall":
        // The matching item/tool/call server request already emits the named
        // tool-call and tool-result chunks. Rendering these lifecycle items as
        // generic statuses only adds an uninformative duplicate at start and
        // completion.
        return;
      default:
        this.emitGenericItemUpdate(params, item, itemId, itemType);
    }
  }

  private handleAgentMessageItem(
    method: "item/started" | "item/completed",
    item: Record<string, unknown>,
    itemId: string | undefined,
  ): void {
    if (!itemId) return;
    if (method === "item/completed" && this.captureAsyncQuestions(item, itemId)) return;
    const phase = asString(item.phase);
    if (phase) this.itemPhases.set(itemId, phase);
    if (method !== "item/completed" || phase !== "final_answer") return;
    const text = asString(item.text)?.trim();
    if (!text) return;
    if (this.activeSubagentId) this.emitSubagentUpdate(this.activeSubagentId, { summary: text });
    else this.assistantText = text;
  }

  private captureAsyncQuestions(item: Record<string, unknown>, itemId: string | undefined): boolean {
    if (!itemId || this.activeSubagentId || !this.requestUserInput || item.delivery !== "async" || !asArray(item.questions)?.length) return false;
    // Keep consumed items out of both the next question queue and the final summary.
    if (this.answeredAsyncQuestionIds.has(itemId)) return true;
    this.asyncQuestions.set(itemId, {
      requestId: itemId,
      title: "Codex question",
      questions: normalizeUserInputQuestions(item, "Codex requested user input.").map((question, index) => ({
        ...question, id: `question_${index + 1}`, allowCustomAnswer: true,
      })),
      metadata: { provider: "codex-cli", source: "codex-async-question", itemId },
    });
    return true;
  }

  private handleSubagentActivityItem(item: Record<string, unknown>): void {
    const agentThreadId = asString(item.agentThreadId);
    if (!agentThreadId) return;
    this.emitSubagentUpdate(agentThreadId, {
      ...(asString(item.agentPath) ? { name: asString(item.agentPath) } : {}),
      status: asString(item.kind) === "interrupted" ? "cancelled" : "running",
    });
  }

  private handlePlanItem(
    method: "item/started" | "item/completed",
    item: Record<string, unknown>,
    itemId: string | undefined,
  ): void {
    if (!itemId || this.activeSubagentId) return;
    const planText = asString(item.text)?.trim() ?? asString(item.plan)?.trim() ?? asString(item.content)?.trim() ?? "";
    if (method !== "item/completed" || !planText) return;
    this.planMessages.set(itemId, planText);
    this.onChunk?.({
      type: "plan-updated",
      title: "Proposed plan",
      value: planText,
      metadata: { provider: "codex-cli", planKind: "proposal", streamId: itemId, replace: true },
    });
  }

  private handleCommandExecutionItem(
    method: "item/started" | "item/completed",
    params: Record<string, unknown> | undefined,
    item: Record<string, unknown>,
    itemId: string | undefined,
  ): void {
    const fullCommand = asString(item.command) ?? asString(params?.command) ?? "Command";
    const simplifiedCommand = asString(asRecord(asArray(item.commandActions)?.[0])?.command) ?? undefined;
    const cwd = asString(item.cwd);
    const executionContext = inferCommandExecutionContext(this.cwd, fullCommand, simplifiedCommand);
    if (itemId) this.commandExecutions.set(itemId, { ...executionContext, cwd });
    const callId = itemId ?? `codex-command:${executionContext.command}`;
    if (method === "item/started") {
      this.emit({
        type: "tool-call",
        title: `Tool call: ${executionContext.toolName}`,
        value: executionContext.path ?? executionContext.command,
        metadata: {
          toolName: executionContext.toolName,
          callId,
          command: executionContext.command,
          cwd,
          ...(executionContext.path ? { path: executionContext.path } : {}),
        },
      });
      return;
    }
    const output = asString(item.aggregatedOutput)?.trim() || "";
    const exitCode = asNumber(item.exitCode);
    this.emit({
      type: "tool-result",
      title: `Tool result: ${executionContext.toolName}`,
      value: executionContext.toolName === "read_file" ? output || "File read completed with no output." : buildShellResultContent(output, exitCode),
      metadata: {
        toolName: executionContext.toolName,
        callId,
        ok: exitCode === 0,
        command: executionContext.command,
        cwd,
        exitCode,
        ...(executionContext.path ? { path: executionContext.path } : {}),
        ...(itemId && executionContext.toolName === "run_shell"
          ? { streamId: runShellActivityStreamId(itemId), replace: true }
          : {}),
      },
    });
  }

  private handleFileChangeItem(
    method: "item/started" | "item/completed",
    item: Record<string, unknown>,
    itemId: string | undefined,
  ): void {
    const filePaths = extractPathCandidates(this.cwd, item);
    if (method === "item/completed") {
      const emission = this.emitFileChangeResults({ item, itemId, filePaths, subagentId: this.activeSubagentId ?? undefined })
        .catch(() => undefined)
        .finally(() => {
          this.pendingFileChangeEmissions.delete(emission);
        });
      this.pendingFileChangeEmissions.add(emission);
      return;
    }
    if (itemId) {
      const beforeByPath = new Map<string, string | null>();
      const ready = Promise.all(filePaths.map(async (filePath) => beforeByPath.set(filePath, await readDiffableFile(this.cwd, filePath))))
        .then(() => undefined, () => undefined);
      this.fileChangeSnapshots.set(itemId, { paths: filePaths, beforeByPath, ready });
    }
    if (filePaths.length === 0) {
      this.emit({
        type: "tool-call",
        title: "Tool call: write_file",
        value: "Applying file changes.",
        metadata: { toolName: "write_file", callId: itemId ?? "codex-file-change" },
      });
      return;
    }
    for (const [index, filePath] of filePaths.entries()) {
      this.emit({
        type: "tool-call",
        title: "Tool call: write_file",
        value: filePath,
        metadata: { toolName: "write_file", callId: `${itemId ?? "codex-file-change"}:${String(index)}`, path: filePath },
      });
    }
  }

  private emitGenericItemUpdate(
    params: Record<string, unknown> | undefined,
    item: Record<string, unknown>,
    itemId: string | undefined,
    itemType: string,
  ): void {
    const detail =
      asString(item.detail) ?? asString(item.title) ?? asString(item.text) ??
      asString(params?.command) ?? asString(params?.reason) ?? humanizeCodexItemType(itemType);
    this.emit({
      type: "status",
      title: "Codex update",
      value: detail,
      metadata: itemId ? { itemId, itemType } : { itemType },
    });
  }

  private async emitFileChangeResults(input: {
    item: Record<string, unknown>;
    itemId?: string;
    filePaths: string[];
    subagentId?: string;
  }): Promise<void> {
    // This method runs async work, so the router's activeSubagentId is gone by
    // the time chunks are emitted; stamp from the captured id instead.
    const emitChunk = (chunk: HarnessRunChunk): void => {
      if (!input.subagentId) {
        this.onChunk?.(chunk);
        return;
      }
      this.onChunk?.({ ...chunk, metadata: { ...chunk.metadata, subagentId: input.subagentId } });
    };
    const snapshot = input.itemId ? this.fileChangeSnapshots.get(input.itemId) : undefined;
    if (input.itemId) this.fileChangeSnapshots.delete(input.itemId);
    // A completion can arrive while the "before" reads are still running; a diff built then would
    // show every file as new.
    await snapshot?.ready;
    const paths = input.filePaths.length > 0 ? input.filePaths : snapshot?.paths ?? [];
    const output = asString(input.item.aggregatedOutput)?.trim() || asString(input.item.text) || "File changes applied.";

    if (paths.length === 0) {
      emitChunk({
        type: "tool-result",
        title: "Tool result: write_file",
        value: output,
        metadata: {
          toolName: "write_file",
          callId: input.itemId ?? "codex-file-change",
          ok: true,
        },
      });
      return;
    }

    const newContents = await Promise.all(paths.map((filePath) => readDiffableFile(this.cwd, filePath)));
    const diffs = paths.map((filePath, index) => {
      const before = snapshot?.beforeByPath.get(filePath) ?? null;
      const after = newContents[index] ?? null;
      return buildWriteFileUnifiedDiff(filePath, before, after);
    });

    paths.forEach((filePath, index) => {
      const diffText = diffs[index];
      const after = newContents[index] ?? null;
      const before = snapshot?.beforeByPath.get(filePath) ?? null;
      const toolName = after === null && before !== null ? "delete_file" : "write_file";
      let content = output;
      if (output === "File changes applied.") content = `Updated ${filePath}.`;
      if (toolName === "delete_file") content = `Deleted ${filePath}.`;

      emitChunk({
        type: "diff-updated",
        title: `Diff updated: ${toolName}`,
        value: diffText || content,
        metadata: {
          toolName,
          callId: `${input.itemId ?? "codex-file-change"}:${String(index)}:diff`,
          path: filePath,
          ...(diffText ? { writeFileUnifiedDiff: diffText } : {}),
        },
      });

      emitChunk({
        type: "tool-result",
        title: `Tool result: ${toolName}`,
        value: content,
        metadata: {
          toolName,
          callId: `${input.itemId ?? "codex-file-change"}:${String(index)}`,
          ok: true,
          path: filePath,
          ...(diffText && toolName === "write_file" ? { writeFileUnifiedDiff: diffText } : {}),
        },
      });
    });
  }

  // Collab tool-call items on the parent thread announce spawned agent threads
  // (`receiverThreadIds`) and their last known states (`agentsStates`).
  private handleCollabAgentToolCallItem(item: Record<string, unknown>): void {
    const nickname = extractCodexAgentNickname(asString(item.prompt));
    const tool = asString(item.tool) ?? "collab";
    const prompt = asString(item.prompt)?.trim();
    const model = asString(item.model)?.trim();
    const receiverThreadIds = (asArray(item.receiverThreadIds) ?? []).filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    const agentsStates = asRecord(item.agentsStates) ?? {};
    const childThreadIds = new Set([...receiverThreadIds, ...Object.keys(agentsStates)]);
    const isSpawn = tool === "spawnAgent" || tool === "resumeAgent";
    for (const childThreadId of childThreadIds) {
      const state = asRecord(agentsStates[childThreadId]);
      const rawStatus = asString(state?.status);
      const message = asString(state?.message)?.trim();
      let statusUpdate: { status?: RunSubagentInfo["status"] } = {};
      if (isSpawn) statusUpdate = { status: "pending" };
      if (rawStatus) statusUpdate = { status: normalizeRunSubagentStatus(rawStatus) };
      this.emitSubagentUpdate(childThreadId, {
        ...(isSpawn && prompt ? { prompt, description: prompt.split("\n")[0]?.slice(0, 120) } : {}),
        ...(isSpawn && nickname ? { name: nickname } : {}),
        ...(model ? { model } : {}),
        ...statusUpdate,
        ...(message ? { summary: message } : {}),
      });
    }
  }

  private handleResponse(response: JsonRpcResponse): void {
    this.devLogger?.log("codex.rpc.response", response);
    const key = String(response.id);
    const pending = this.pending.get(key);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pending.delete(key);
    if (response.error) {
      pending.reject(new CodexRpcError(`${pending.method} failed: ${response.error.message ?? "Unknown RPC error"}`));
      return;
    }
    pending.resolve(response.result);
  }

  private async sendRequest<T = unknown>(method: string, params: unknown, timeoutMs = INITIALIZE_TIMEOUT_MS): Promise<T> {
    if (this.transportError) throw this.transportError;
    const id = this.nextRequestId++;
    const result = await new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);
      this.pending.set(String(id), {
        method,
        timeout,
        resolve,
        reject,
      });
      this.devLogger?.log("codex.rpc.outbound", { id, method, params });
      this.writeMessage({ id, method, params });
    });
    return result as T;
  }

  private writeMessage(message: unknown): void {
    if (!this.child.stdin.writable) {
      throw new Error("Cannot write to Codex app-server stdin.");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private readThreadId(value: unknown): string | null {
    const record = asRecord(value);
    const thread = asRecord(record?.thread);
    return asString(thread?.id) ?? asString(record?.threadId) ?? null;
  }

  private isServerRequest(value: unknown): value is JsonRpcRequest {
    return isRecord(value) && typeof value.method === "string" && (typeof value.id === "string" || typeof value.id === "number");
  }

  private isServerNotification(value: unknown): value is JsonRpcNotification {
    return isRecord(value) && typeof value.method === "string" && !("id" in value);
  }

  private isResponse(value: unknown): value is JsonRpcResponse {
    return isRecord(value) && (typeof value.id === "string" || typeof value.id === "number") && !("method" in value);
  }
}

async function executeCodexTurn(options: TurnExecutionOptions): Promise<TurnExecutionResult> {
  options.signal.throwIfAborted();
  const { binaryPath, homePath } = resolveCodexCliConfig(options.config);
  const devLogger = createDevLogger({
    logDirPath: options.devLogging?.logDirPath,
    runId: options.runId,
    providerType: "codex-cli",
    modelId: options.modelId || CODEX_DEFAULT_MODEL,
    sessionType: options.isChat ? "chat" : "run",
  });
  const childArgs = [
    ...(options.yoloMode ? [CODEX_YOLO_FLAG] : []),
    "-c",
    "shell_environment_policy.inherit=all",
    "app-server",
  ];
  const child = spawnCodexProcess(binaryPath, childArgs, {
    cwd: options.cwd,
    env: buildCodexProcessEnv(options.cwd, homePath, options.networkProxy),
  });

  const session = new CodexAppServerSession(
    child,
    options.previousThreadId ?? "",
    options.cwd,
    options.requestShellApproval,
    options.requestUserInput,
    options.onChunk,
    options.toolContext,
    devLogger.enabled ? devLogger : undefined,
    buildCodexDeveloperInstructions(options),
    options.mcpServers,
  );
  const abortInitialization = () => { void session.stop(); };
  options.signal.addEventListener("abort", abortInitialization, { once: true });
  options.onSessionChange?.(session);
  try {
    if (options.signal.aborted) throw new Error("Run cancelled.");
    await session.initialize(options.modelId || CODEX_DEFAULT_MODEL, options.cwd, options.previousThreadId, options.yoloMode === true);
    options.signal.removeEventListener("abort", abortInitialization);
    const threadId = session.getThreadId();
    if (threadId) {
      const resumed = session.didResumeThread();
      options.onChunk?.({
        type: "status",
        title: "Codex session",
        value: resumed ? "Codex session resumed." : "Codex session ready.",
        metadata: {
          silent: true,
          // A fresh thread restarts Codex's cumulative token totals at zero, so the
          // controller must drop any baseline carried over from a prior thread.
          usageBaseline: resumed ? "resumed" : "fresh",
          providerSessionRuntime: {
            cwd: options.cwd,
            modelId: options.modelId || CODEX_DEFAULT_MODEL,
            runtimeMode: options.inputMode,
            status: "running",
            resumeCursor: { threadId },
            runtimePayload: {
              previousResponseId: threadId,
              sessionType: options.isChat ? "chat" : "run",
              orchestrationTools: Boolean(options.toolContext?.tools.length),
              dynamicToolSignature: JSON.stringify([...(options.toolContext?.tools ?? [])].sort((a, b) => a.name.localeCompare(b.name))),
            },
          },
        },
      });
    }
    return await session.startTurn({
      prompt: options.prompt,
      attachments: options.attachments,
      modelId: options.modelId || CODEX_DEFAULT_MODEL,
      mode: options.inputMode,
      repoContext: options.repoContext,
      isChat: options.isChat,
      nativeCommand: options.nativeCommand,
      modelConfig: options.modelConfig,
      providerOptions: options.providerOptions,
      signal: options.signal,
    });
  } finally {
    options.onSessionChange?.(null);
    options.signal.removeEventListener("abort", abortInitialization);
    // A cancelled turn stops everything it started; a finished one leaves its servers running.
    await session.stop(options.signal.aborted ? "tree" : "agent");
  }
}

export class CodexCliProviderAdapter implements ProviderAdapter {
  readonly providerType = "codex-cli" as const;

  listRecommendedModels(): string[] {
    return getCodexCliRecommendedModelIds();
  }

  async listAvailableModels(context: ProviderAvailableModelsContext): Promise<ProviderAvailableModel[]> {
    return listAvailableModelsWithCodexCli({ config: context.config, networkProxy: context.networkProxy });
  }

  validateConfiguration(input: ProviderAccountInput): void {
    const config = input.config;
    const binaryPath = asString(config?.[PROVIDER_CONFIG_CODEX_BINARY_PATH_KEY]);
    const homePath = asString(config?.[PROVIDER_CONFIG_CODEX_HOME_PATH_KEY]);
    if (binaryPath !== undefined && !binaryPath.trim()) {
      throw new Error("Codex binary path cannot be blank when provided.");
    }
    if (homePath !== undefined && !homePath.trim()) {
      throw new Error("CODEX_HOME cannot be blank when provided.");
    }
  }
}

export async function assertCodexCliAvailable(config: Record<string, unknown> | undefined): Promise<void> {
  const { binaryPath, homePath } = resolveCodexCliConfig(config);
  const launch = resolveCodexProcessLaunch(binaryPath, ["--version"]);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(launch.command, launch.args, {
      env: {
        ...process.env,
        ...(homePath ? { CODEX_HOME: homePath } : {}),
      },
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new Error("Could not start Codex CLI (timed out after 4000ms)."));
    }, 4_000);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { if (stdout.length < 4096) stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
    child.once("error", (error) => finish(new Error(`Could not start Codex CLI (${error.message}).`)));
    child.once("close", (status) => {
      if (status !== 0) {
        const detail = String(stderr || stdout || "").trim() || `exit code ${String(status)}`;
        finish(new Error(`Codex CLI is not available: ${detail}`));
        return;
      }
      finish();
    });
  });
}

export const needsCodexToolMigration = (signature: string, priorSignature: unknown, hadTools: boolean, hasSkills: boolean): boolean =>
  typeof priorSignature === "string" ? priorSignature !== signature : !hadTools || hasSkills;

export class CodexCliHarnessAdapter implements HarnessAdapter {
  readonly harnessType = "codex-app-server" as const;
  private activeSession: CodexAppServerSession | null = null;

  async steer(input: HarnessSteerInput): Promise<void> {
    if (!this.activeSession) throw new Error("The Codex turn is not running.");
    await this.activeSession.steerTurn(input.prompt, input.attachments);
  }

  constructor(
    private readonly requestShellApproval?: (command: string) => Promise<ShellApprovalDecision>,
    private readonly requestUserInput?: (request: RunUserInputRequest) => Promise<RunUserInputAnswers>,
  ) {}

  async run(
    input: RunExecutionRequest,
    toolContext: HarnessToolContext,
    onChunk: (chunk: HarnessRunChunk) => void,
    signal: AbortSignal,
  ): ReturnType<HarnessAdapter["run"]> {
    const dynamicTools = toolContext.tools.filter((tool) => tool.name.startsWith("buildwarden_"));
    const toolSignature = JSON.stringify([...dynamicTools].sort((a, b) => a.name.localeCompare(b.name)));
    const orchestrationToolsEnabled = toolContext.tools.some((tool) => tool.name.startsWith("buildwarden_"));
    const onSessionChange = (session: CodexAppServerSession | null) => {
      this.activeSession = session;
    };
    const priorRuntimeHadOrchestrationTools =
      input.providerSessionRuntime?.runtimePayload?.orchestrationTools === true;
    const priorThreadId = readProviderSessionCursorId(input.providerSessionRuntime) ?? input.previousResponseId;
    const priorSignature = input.providerSessionRuntime?.runtimePayload?.dynamicToolSignature;
    const migrateTools = orchestrationToolsEnabled && needsCodexToolMigration(toolSignature, priorSignature, priorRuntimeHadOrchestrationTools, dynamicTools.some((tool) => tool.name === "buildwarden_load_skill"));
    if (migrateTools && priorThreadId) onChunk({ type: "status", title: "Codex tool migration", value: "Starting a new Codex thread for changed tools. Saved conversation history is replayed; the previous thread is retained.", metadata: { previousThreadId: priorThreadId, toolMigration: true } });
    // Chats pass `priorChatMessages`; runs only carry `priorMessages`.
    const priorHistory = input.priorChatMessages ??
      (input.priorMessages ?? []).flatMap((message) =>
        typeof message.role === "string" && typeof message.content === "string"
          ? [{ role: message.role, content: message.content }]
          : []);
    const result = await executeCodexTurn({
      instructions: input.instructions,
      mcpServers: input.mcpServers,
      runId: input.runId,
      cwd: input.worktreePath,
      prompt: migrateTools && priorThreadId ? buildCodexToolMigrationPrompt(priorHistory, input.prompt) : input.prompt,
      modelId: input.modelId,
      // Dynamic tools are declared at thread/start and persist with that
      // thread. If delegation was enabled on a legacy thread, begin a fresh
      // tool-capable thread rather than silently resuming without the tools.
      previousThreadId: migrateTools ? null : priorThreadId,
      repoContext: input.repoContext,
      inputMode: input.mode,
      isChat: input.isChat,
      // A replacement thread gets the earlier conversation in front of the prompt.
      nativeCommand: input.nativeCommand === true && !(migrateTools && priorThreadId),
      attachments: input.attachments,
      networkProxy: input.networkProxy,
      config: input.config,
      modelConfig: input.modelConfig,
      providerOptions: input.providerOptions,
      yoloMode: input.yoloMode === true,
      devLogging: input.devLogging,
      signal,
      requestShellApproval: input.yoloMode === true ? undefined : this.requestShellApproval,
      requestUserInput: this.requestUserInput,
      toolContext: {
        tools: toolContext.tools.filter((tool) => tool.name.startsWith("buildwarden_")),
        executeTool: toolContext.executeTool,
      },
      onChunk,
      onSessionChange,
    });
    return {
      summary: result.summary,
      responseId: result.threadId,
      usage: result.usage,
      providerSessionRuntime: {
        cwd: input.worktreePath,
        modelId: input.modelId || CODEX_DEFAULT_MODEL,
        runtimeMode: input.mode,
        status: "ready",
        resumeCursor: {
          threadId: result.threadId,
        },
        runtimePayload: {
          previousResponseId: result.threadId,
          sessionType: input.isChat ? "chat" : "run",
          orchestrationTools: orchestrationToolsEnabled,
          dynamicToolSignature: toolSignature,
        },
      },
    };
  }
}

export async function suggestCommitMessageWithCodexCli(input: {
  cwd: string;
  diffPrompt: string;
  modelId: string;
  networkProxy?: NetworkProxyRuntimeConfig;
  config?: Record<string, unknown>;
  modelConfig?: Record<string, unknown>;
  providerOptions?: ProviderExecutionOptions;
  signal?: AbortSignal;
}): Promise<string> {
  const result = await executeCodexTurn({
    runId: "commit-message",
    cwd: input.cwd,
    prompt: input.diffPrompt,
    modelId: input.modelId,
    inputMode: "ask",
    isChat: true,
    networkProxy: input.networkProxy,
    config: input.config,
    modelConfig: input.modelConfig,
    providerOptions: input.providerOptions,
    signal: input.signal ?? new AbortController().signal,
  });
  return result.summary.trim();
}

type GenerateAskTextWithCodexCliInput = {
  cwd: string;
  prompt: string;
  modelId: string;
  networkProxy?: NetworkProxyRuntimeConfig;
  config?: Record<string, unknown>;
  modelConfig?: Record<string, unknown>;
  providerOptions?: ProviderExecutionOptions;
  signal?: AbortSignal;
  devLogging?: {
    logDirPath: string;
    runId?: string;
    sessionType?: "run" | "chat";
  };
};

export async function generateAskTextResultWithCodexCli(input: GenerateAskTextWithCodexCliInput): Promise<{
  text: string;
  usage: RunTokenUsage;
}> {
  const result = await executeCodexTurn({
    runId: input.devLogging?.runId ?? "ask-text",
    cwd: input.cwd,
    prompt: input.prompt,
    modelId: input.modelId,
    inputMode: "ask",
    isChat: true,
    networkProxy: input.networkProxy,
    config: input.config,
    modelConfig: input.modelConfig,
    providerOptions: input.providerOptions,
    devLogging: input.devLogging
      ? {
          logDirPath: input.devLogging.logDirPath,
        }
      : undefined,
    signal: input.signal ?? new AbortController().signal,
  });
  return {
    text: result.summary.trim(),
    usage: result.usage,
  };
}

export async function generateAskTextWithCodexCli(input: GenerateAskTextWithCodexCliInput): Promise<string> {
  return (await generateAskTextResultWithCodexCli(input)).text;
}

export async function generateUtilityTextWithCodexCli(
  input: GenerateAskTextWithCodexCliInput & UtilityTextGenerationOptions,
): Promise<{ text: string; usage: RunTokenUsage }> {
  input.signal?.throwIfAborted();
  const { binaryPath, homePath } = resolveCodexCliConfig(input.config);
  const effort = resolveCodexReasoningEffort(input.providerOptions, input.modelConfig);
  const tier = resolveCodexServiceTier(input.providerOptions);
  // TOML literal strings also survive Windows .cmd shims without embedded quotes.
  const configValue = (key: string, value: string): string => {
    if (!/^[a-z0-9_-]+$/i.test(value)) throw new Error(`Invalid Codex ${key} value.`);
    return `${key}='${value}'`;
  };
  const logger = createDevLogger({
    logDirPath: input.devLogging?.logDirPath,
    runId: input.devLogging?.runId ?? "utility-text",
    providerType: "codex-cli",
    modelId: input.modelId,
    sessionType: "chat",
  });
  const schemaRoot = resolve(tmpdir());
  const schemaDir = input.outputSchema ? await mkdtemp(resolve(schemaRoot, "buildwarden-codex-schema-")) : undefined;
  const schemaPath = schemaDir ? resolve(schemaDir, "schema.json") : undefined;
  try {
    if (schemaPath) await writeFile(schemaPath, JSON.stringify(input.outputSchema), "utf8");
    const args = [
      "-a", "never", "exec", "--ephemeral", "--json", "--skip-git-repo-check",
      "--sandbox", "read-only", "--model", input.modelId || CODEX_DEFAULT_MODEL,
      ...(effort ? ["-c", configValue("model_reasoning_effort", effort)] : []),
      ...(tier ? ["-c", configValue("service_tier", tier)] : []),
      ...(schemaPath ? ["--output-schema", schemaPath] : []),
      "-",
    ];
    const stdout = await runTextGenerationProcess({
      ...resolveTextGenerationProcessLaunch(binaryPath, args),
      cwd: input.cwd,
      env: buildCodexProcessEnv(input.cwd, homePath, input.networkProxy),
      prompt: input.prompt,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
    });
    let text = "";
    let completed = false;
    let usage: RunTokenUsage = { inputTokens: 0, outputTokens: 0 };
    for (const line of stdout.split(/\r?\n/).filter((line) => line.trim())) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        logger.log("codex.exec.stdout", { line });
        continue;
      }
      const event = asRecord(parsed);
      logger.log("codex.exec.event", event);
      const item = asRecord(event?.item);
      if (event?.type === "item.completed" && item?.type === "agent_message") text = asString(item.text) ?? "";
      if (event?.type === "turn.failed") throw new Error(asString(asRecord(event.error)?.message) ?? "Codex text generation failed.");
      if (event?.type === "turn.completed") {
        completed = true;
        usage = normalizeCodexTokenUsage(event.usage);
      }
    }
    if (!completed || !text.trim()) throw new Error("Codex text generation returned no completed answer.");
    return { text: text.trim(), usage };
  } finally {
    if (schemaDir) {
      const ownedPath = relative(schemaRoot, resolve(schemaDir));
      if (!isAbsolute(ownedPath) && /^buildwarden-codex-schema-[^/\\]+$/.test(ownedPath)) {
        // Retry transient Windows locks without replacing the generation result or error.
        await rm(schemaDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
      }
    }
  }
}
