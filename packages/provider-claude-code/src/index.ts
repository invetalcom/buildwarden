import { ClaudeBackgroundWork } from "./background-work";
export { readClaudeBackgroundAgentTasks } from "./background-work";
import { hasClaudeManagedMcpConfig, resolveClaudeCodeBinaryPath } from "./configuration";
export { resolveClaudeCodeBinaryPath, readClaudeCodeReleaseChannel } from "./configuration";
import { presentToolResult, requestOneTimeApproval, RESPONSE_PRESENTATION_INSTRUCTIONS, toolPresentation } from "@buildwarden/shared";
import {
  agentProcessChain,
  listProcesses,
  prewarmProcessList,
  processTree,
  terminateAgentProcesses,
  type AgentShutdownScope,
  type ProcessListEntry,
} from "@buildwarden/agent-runtime";
import { Buffer } from "node:buffer";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import {
  query,
  createSdkMcpServer,
  tool,
  type CanUseTool,
  type ModelInfo,
  type OnUserDialog,
  type Options as ClaudeAgentOptions,
  type PermissionResult,
  type PermissionUpdate,
  type SDKUserMessage,
  type SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { createDevLogger } from "./dev-logger";
import {
  ClaudeCompactionWatch,
  applyClaudeCompactionPolicy,
  claudeCompactionThreshold,
  createClaudeCompactionPolicy,
  resolveClaudeAutoCompactWindow,
  withReportedClaudeContextUsage,
} from "./compaction";
export {
  ClaudeCompactionWatch,
  applyClaudeCompactionPolicy,
  createClaudeCompactionPolicy,
  resolveClaudeAutoCompactWindow,
  withReportedClaudeContextUsage,
} from "./compaction";
import type {
  ChatAttachmentPayload,
  HarnessAdapter,
  HarnessSteerInput,
  HarnessRunChunk,
  HarnessToolContext,
  NetworkProxyRuntimeConfig,
  ProviderAccountInput,
  ProviderAdapter,
  ProviderAvailableModel,
  ProviderAvailableModelsContext,
  ProviderExecutionOptions,
  RunExecutionRequest,
  RunUserInputAnswers,
  RunUserInputQuestion,
  RunUserInputRequest,
  ShellApprovalDecision,
  RunPlanProgressPayload,
  RunTokenUsage,
  UtilityTextGenerationOptions,
} from "@buildwarden/shared";
import {
  MODEL_CONFIG_EXECUTION_PROFILE_KEY,
  PROVIDER_CONFIG_CLAUDE_BINARY_PATH_KEY,
  MIN_CLAUDE_AUTO_COMPACT_WINDOW,
  PROVIDER_CONFIG_CLAUDE_AUTO_COMPACT_WINDOW_KEY,
  PROVIDER_CONFIG_CLAUDE_LAUNCH_ARGS_KEY,
  buildExecutedModelChunk,
  buildNetworkProxyUrl,
  buildRunSubagentChunk,
  formatModelExecutionOptionLabel,
  formatRunPlanProgressContent,
  getKnownModelExecutionProfile,
  isTerminalRunSubagentStatus,
  mergeRunSubagentInfo,
  normalizeRunPlanProgressPayload,
  normalizeRunPlanStepStatus,
  normalizeRunSubagentStatus,
  type RunSubagentInfo,
} from "@buildwarden/shared";

const CLAUDE_DEFAULT_MODEL = "sonnet";
const TURN_TIMEOUT_MS = 20 * 60 * 1_000;
const MODEL_DISCOVERY_TIMEOUT_MS = 15_000;

type ClaudeCodeModelCatalogEntry = {
  modelId: string;
  displayName: string;
  minimumCliVersion?: string;
};

/**
 * Fallback list used only when live discovery via the Claude Agent SDK fails
 * (see {@link listAvailableModelsWithClaudeCode}); the CLI has no list-models
 * command, so this cannot be derived from the binary directly.
 */
const CLAUDE_CODE_MODEL_CATALOG: readonly ClaudeCodeModelCatalogEntry[] = [
  { modelId: "sonnet", displayName: "Claude Code Sonnet (auto)" },
  { modelId: "opus", displayName: "Claude Code Opus (auto)" },
  { modelId: "haiku", displayName: "Claude Code Haiku (auto)" },
  { modelId: "opusplan", displayName: "Claude Code Opus Plan (auto)" },
  { modelId: "fable", displayName: "Claude Code Fable (auto)" },
  { modelId: "sonnet[1m]", displayName: "Claude Code Sonnet 1M (auto)" },
  { modelId: "opus[1m]", displayName: "Claude Code Opus 1M (auto)" },
  { modelId: "claude-fable-5", displayName: "Claude Fable 5" },
  { modelId: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" },
  { modelId: "claude-opus-4-8", displayName: "Claude Opus 4.8", minimumCliVersion: "2.1.154" },
  { modelId: "claude-opus-4-7", displayName: "Claude Opus 4.7", minimumCliVersion: "2.1.111" },
  { modelId: "claude-haiku-4-5", displayName: "Claude Haiku 4.5" },
  { modelId: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5 (2025-10-01)" },
] as const;

type ClaudeCodeResolvedConfig = {
  binaryPath: string;
  launchArgs: string[];
  autoCompactWindow: number;
};

type ClaudeSdkExtraArgs = NonNullable<ClaudeAgentOptions["extraArgs"]>;

type ClaudeTurnExecutionOptions = {
  instructions?: string;
  runId: string;
  cwd: string;
  prompt: string;
  modelId: string;
  previousSessionId?: string | null;
  /** Session-cumulative per-model usage reported at the end of the previous turn of this session. */
  previousSessionModelUsage?: Record<string, RunTokenUsage>;
  repoContext?: string;
  inputMode: RunExecutionRequest["mode"];
  isChat?: boolean;
  /** The prompt is one of Claude Code's own commands; see `RunExecutionRequest.nativeCommand`. */
  nativeCommand?: boolean;
  attachments?: ChatAttachmentPayload[];
  networkProxy?: NetworkProxyRuntimeConfig;
  config?: Record<string, unknown>;
  providerOptions?: ProviderExecutionOptions;
  yoloMode?: boolean;
  signal: AbortSignal;
  requestShellApproval?: (command: string) => Promise<ShellApprovalDecision>;
  requestUserInput?: (request: RunUserInputRequest) => Promise<RunUserInputAnswers>;
  toolContext?: HarnessToolContext;
  mcpServers?: RunExecutionRequest["mcpServers"];
  devLogging?: RunExecutionRequest["devLogging"];
  onChunk?: (chunk: HarnessRunChunk) => void;
  /** Keeps the turn's input open so `steer` can add messages while it runs. */
  steering?: ClaudeTurnInput;
};

const jsonSchemaToZod = (schema: unknown): z.ZodType => {
  if (!isRecord(schema)) return z.unknown();
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const values = schema.enum.filter((value): value is string => typeof value === "string");
    if (values.length === schema.enum.length && values.length > 0) {
      return z.enum(values as [string, ...string[]]);
    }
  }
  switch (schema.type) {
    case "string":
      return z.string();
    case "number":
      return z.number();
    case "integer":
      return z.number().int();
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(jsonSchemaToZod(schema.items));
    case "object": {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const required = new Set(Array.isArray(schema.required) ? schema.required.filter((value): value is string => typeof value === "string") : []);
      return z.object(Object.fromEntries(
        Object.entries(properties).map(([name, value]) => {
          const field = jsonSchemaToZod(value);
          return [name, required.has(name) ? field : field.optional()];
        }),
      ));
    }
    default:
      return z.unknown();
  }
};

const jsonSchemaToZodShape = (schema: Record<string, unknown>): Record<string, z.ZodType> => {
  const objectSchema = jsonSchemaToZod(schema);
  return objectSchema instanceof z.ZodObject ? objectSchema.shape : {};
};

export const buildClaudeOrchestrationMcpServer = (toolContext: HarnessToolContext) => {
  const orchestrationTools = toolContext.tools.filter((definition) => definition.name.startsWith("buildwarden_"));
  if (orchestrationTools.length === 0) return null;
  return createSdkMcpServer({
    name: "buildwarden",
    version: "1.0.0",
    alwaysLoad: true,
    tools: orchestrationTools.map((definition) => tool(
      definition.name,
      definition.description,
      jsonSchemaToZodShape(definition.inputSchema),
      async (args) => {
        const result = await toolContext.executeTool({
          id: crypto.randomUUID(),
          name: definition.name,
          arguments: args as Record<string, unknown>,
        });
        return {
          content: [{ type: "text" as const, text: result.content }, ...(result.images ?? []).map((image) => ({ type: "image" as const, ...image }))],
          isError: !result.ok,
        };
      },
      { alwaysLoad: true },
    )),
  });
};

type ClaudeTurnExecutionResult = {
  summary: string;
  sessionId: string | null;
  usage: RunTokenUsage;
  /** Session-cumulative per-model usage, persisted so the next resumed turn can subtract it. */
  sessionModelUsage?: Record<string, RunTokenUsage>;
};

export type ClaudeCodeSlashCommand = {
  name: string;
  description?: string;
  argumentHint?: string;
  aliases?: string[];
};

export type ClaudeCodeProcessLaunch = {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
};

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asArray = (value: unknown): unknown[] | undefined => (Array.isArray(value) ? value : undefined);

const asFiniteNumber = (value: unknown): number => {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
};

const asOptionalFiniteNumber = (value: unknown): number | undefined => {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
};

const readClaudeResumeSessionId = (value: RunExecutionRequest["providerSessionRuntime"] | undefined | null): string | null => {
  const cursor = value?.resumeCursor;
  if (!isRecord(cursor)) {
    return null;
  }
  const resume = asString(cursor.resume) ?? asString(cursor.sessionId);
  return resume?.trim() || null;
};

/** Per-model cumulative usage stored with the provider session by the previous turn. */
export const readClaudeSessionModelUsage = (
  value: RunExecutionRequest["providerSessionRuntime"] | undefined | null,
): Record<string, RunTokenUsage> | undefined => {
  const stored = value?.runtimePayload?.sessionModelUsage;
  if (!isRecord(stored)) return undefined;
  const usage: Record<string, RunTokenUsage> = {};
  for (const [model, entry] of Object.entries(stored)) {
    if (!isRecord(entry)) continue;
    const counts = usageTokenCounts({
      inputTokens: asFiniteNumber(entry.inputTokens),
      outputTokens: asFiniteNumber(entry.outputTokens),
      cachedInputTokens: asFiniteNumber(entry.cachedInputTokens),
      cacheCreationInputTokens: asFiniteNumber(entry.cacheCreationInputTokens),
      reasoningTokens: asFiniteNumber(entry.reasoningTokens),
    });
    usage[model] = counts;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
};

export const buildClaudeCodeArgs = (input: {
  modelId: string;
  inputMode: RunExecutionRequest["mode"];
  providerOptions?: ProviderExecutionOptions;
  previousSessionId?: string | null;
  launchArgs?: string[];
  yoloMode?: boolean;
}): string[] => {
  let permissionMode: ClaudeAgentOptions["permissionMode"] = "plan";
  if (input.inputMode === "code") permissionMode = "acceptEdits";
  if (input.yoloMode === true) permissionMode = "bypassPermissions";
  const effort = resolveClaudeCodeEffort(input.providerOptions);
  const settings = resolveClaudeCodeSettings(input.providerOptions);
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    normalizeClaudeCodeModelId(input.modelId || CLAUDE_DEFAULT_MODEL),
    ...(effort ? ["--effort", effort] : []),
    ...(settings ? ["--settings", JSON.stringify(settings)] : []),
    "--permission-mode",
    permissionMode,
    ...(input.yoloMode === true ? ["--dangerously-skip-permissions"] : []),
    ...(input.previousSessionId ? ["--resume", input.previousSessionId] : []),
    ...(input.launchArgs ?? []),
  ];
};

const resolveClaudeCodeConfig = (config: Record<string, unknown> | undefined): ClaudeCodeResolvedConfig => {
  const binaryPath = resolveClaudeCodeBinaryPath(config);
  const rawLaunchArgs = asString(config?.[PROVIDER_CONFIG_CLAUDE_LAUNCH_ARGS_KEY])?.trim() || "";
  const configuredAutoCompactWindow = asOptionalFiniteNumber(config?.[PROVIDER_CONFIG_CLAUDE_AUTO_COMPACT_WINDOW_KEY]);
  return {
    binaryPath,
    launchArgs: splitLaunchArgs(rawLaunchArgs),
    autoCompactWindow: resolveClaudeAutoCompactWindow(configuredAutoCompactWindow),
  };
};

type LaunchArgParserState = { current: string; quote: '"' | "'" | null; escaping: boolean };

const consumeLaunchArgChar = (
  state: LaunchArgParserState,
  char: string,
  next: string | undefined,
  args: string[],
): void => {
  if (state.escaping) {
    state.current += char;
    state.escaping = false;
    return;
  }
  if (state.quote === "'") {
    if (char === "'") state.quote = null;
    else state.current += char;
    return;
  }
  if (state.quote === '"') {
    if (char === "\\" && next === '"') {
      state.escaping = true;
      return;
    }
    if (char === '"') state.quote = null;
    else state.current += char;
    return;
  }
  if (char === "\\" && (next === '"' || next === "'" || (process.platform !== "win32" && next !== undefined && (next === "\\" || /\s/.test(next))))) {
    state.escaping = true;
    return;
  }
  if (char === '"' || char === "'") {
    state.quote = char;
    return;
  }
  if (/\s/.test(char)) {
    if (state.current) args.push(state.current);
    state.current = "";
    return;
  }
  state.current += char;
};

export const splitLaunchArgs = (value: string): string[] => {
  const args: string[] = [];
  const state: LaunchArgParserState = { current: "", quote: null, escaping: false };

  for (let index = 0; index < value.length; index += 1) {
    consumeLaunchArgChar(state, value[index]!, value[index + 1], args);
  }
  if (state.escaping) state.current += "\\";
  if (state.current) args.push(state.current);
  return args;
};

/**
 * Quotes one argument for cmd.exe and the program a shim starts, which splits its command line by the
 * Microsoft C runtime rules: quotes are doubled, and backslashes are doubled where they come before a
 * quote, the closing one included. Otherwise `C:\work dir\` would escape its closing quote and take
 * the next argument with it.
 *
 * cmd.exe replaces `%NAME%` with a set variable even inside quotes, and only a caret outside them
 * stops it, so each `%` is written as `"^%"`: the quote closes, `^%` gives a literal `%`, and the
 * quote opens again. The program still reads one argument. A shim's `%*` does not expand its
 * arguments a second time.
 */
const quoteWindowsShellArg = (value: string): string =>
  `"${value.replace(/(\\*)"/g, '$1$1""').replace(/(\\*)%/g, '$1$1"^%"').replace(/(\\+)$/, "$1$1")}"`;

export const normalizeClaudeCodeModelId = (modelId: string): string => {
  const trimmed = modelId.trim();
  const legacyModelMap: Record<string, string> = {
    "claude-sonnet-4.5": "claude-sonnet-4-6",
    "claude-haiku-4.5": "claude-haiku-4-5",
    "claude-sonnet-4-5": "claude-sonnet-4-6",
    "claude-opus-4-1": "claude-opus-4-7",
  };
  return legacyModelMap[trimmed] ?? trimmed;
};

const resolveClaudeCodeEffort = (providerOptions: ProviderExecutionOptions | undefined): string | undefined => {
  const effort = providerOptions?.anthropicEffort?.trim();
  const supportedEfforts = new Set(["low", "medium", "high", "xhigh", "max"]);
  return effort && effort !== "auto" && supportedEfforts.has(effort) ? effort : undefined;
};

const resolveClaudeCodeSettings = (
  providerOptions: ProviderExecutionOptions | undefined,
  autoCompactWindow?: number,
): Record<string, boolean | number> | undefined => {
  const settings: Record<string, boolean | number> = {};
  if (autoCompactWindow !== undefined) settings.autoCompactWindow = autoCompactWindow;
  if (providerOptions?.workflowMode === "ultracode") settings.ultracode = true;
  if (providerOptions?.speed === "fast") {
    settings.fastMode = true;
    settings.fastModePerSessionOptIn = true;
  } else if (providerOptions?.speed === "standard") {
    settings.fastMode = false;
    settings.fastModePerSessionOptIn = true;
  }
  return Object.keys(settings).length > 0 ? settings : undefined;
};

const buildClaudeExecutionProfile = (modelId: string, supportedEfforts?: readonly string[], supportsFastMode?: boolean) => {
  if (supportedEfforts === undefined && supportsFastMode === undefined) {
    return {
      [MODEL_CONFIG_EXECUTION_PROFILE_KEY]: {
        ...getKnownModelExecutionProfile("claude-code", null, modelId),
        source: "catalog",
      },
    };
  }
  const validEfforts = new Set(["low", "medium", "high", "xhigh", "max"]);
  const efforts = [...new Set((supportedEfforts ?? []).map((value) => value.trim()).filter((value) => validEfforts.has(value)))];
  const effortOptions = efforts.map((value) => ({
    value,
    label: formatModelExecutionOptionLabel(value),
  }));
  return {
    [MODEL_CONFIG_EXECUTION_PROFILE_KEY]: {
      source: "provider",
      controls: [
        ...(effortOptions.length > 0
          ? [{
              id: "reasoningEffort",
              label: "Effort",
              defaultValue: "auto",
              options: [{ value: "auto", label: "Provider default" }, ...effortOptions],
            }]
          : []),
        ...(supportsFastMode === true
          ? [{
              id: "speed",
              label: "Speed",
              defaultValue: "auto",
              options: [
                { value: "auto", label: "Provider default" },
                { value: "standard", label: "Standard" },
                { value: "fast", label: "Fast" },
              ],
            }]
          : []),
      ],
    },
  };
};

export const resolveClaudeCodeProcessLaunch = (binaryPath: string, args: string[]): ClaudeCodeProcessLaunch => {
  if (process.platform !== "win32") {
    return { command: binaryPath, args };
  }

  const hasPathSeparator = /[\\/]/.test(binaryPath);
  const isCommandShim = /\.(?:cmd|bat)$/i.test(binaryPath);
  if (!hasPathSeparator || isCommandShim) {
    const command = hasPathSeparator ? quoteWindowsShellArg(binaryPath) : binaryPath;
    const commandLine = [command, ...args.map(quoteWindowsShellArg)].join(" ");
    return {
      command: process.env.ComSpec || "cmd.exe",
      // cmd /s /c strips the first and last quote from the command string when both are present,
      // so wrap the full command line in outer quotes to preserve quotes on spaced paths and args.
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { command: binaryPath, args };
};

/**
 * The SDK starts its executable without a shell, and Node cannot start a `.cmd` or `.bat` wrapper
 * (what an npm install puts on PATH) that way on Windows. Every `query()` spreads these options so
 * such a wrapper runs through cmd.exe, as `resolveClaudeCodeProcessLaunch` does for direct launches.
 * The SDK reads stderr only from processes it starts itself, so this one reads it: a full pipe would
 * block the CLI. `onStderr` gets the text, as the SDK's `stderr` option would.
 *
 * The SDK stops its process with `kill()` and, when the query was aborted, then aborts the spawn
 * signal. Either would end only cmd.exe and leave the CLI below it running, so both go through
 * {@link stopClaudeCodeShim} instead. Each shim goes into `shims`, whose owner ends what is left of
 * it when its turn ends (see {@link ClaudeCodeShims}).
 */
export const claudeCodeSpawnOptions = (
  binaryPath: string,
  onStderr?: (data: string) => void,
  shims?: ClaudeCodeShims,
): Pick<ClaudeAgentOptions, "spawnClaudeCodeProcess"> => {
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/i.test(binaryPath)) return {};
  return {
    spawnClaudeCodeProcess: (options) => {
      const args = options.args[0] === binaryPath ? options.args.slice(1) : options.args;
      const launch = resolveClaudeCodeProcessLaunch(binaryPath, args);
      const child = spawn(launch.command, launch.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (data: string) => onStderr?.(data));
      child.stderr.on("error", () => undefined);
      const killShell = child.kill.bind(child);
      let stopping: Promise<void> | null = null;
      // A cancel widens a stop that already runs for a finished query, so the scope is read as it goes.
      let tree = false;
      const stop = (scope: AgentShutdownScope): Promise<void> => {
        if (scope === "tree") tree = true;
        return (stopping ??= stopClaudeCodeShim(child, killShell, () => (tree ? "tree" : "agent")));
      };
      const onAbort = () => void stop("tree");
      options.signal.addEventListener("abort", onAbort, { once: true });
      child.once("exit", () => options.signal.removeEventListener("abort", onAbort));
      // An aborted query aborts the signal right after this kill; wait for that to pick the scope.
      child.kill = () => {
        queueMicrotask(() => void stop(options.signal.aborted ? "tree" : "agent"));
        return true;
      };
      if (options.signal.aborted) onAbort();
      shims?.add(child, stop, () => stopping);
      // A finished turn lists processes to end only the CLI; get that ready meanwhile.
      prewarmProcessList();
      return child;
    },
  };
};

/** How long a shim may take to exit after its query closed before {@link ClaudeCodeShims} ends it. */
const SHIM_EXIT_GRACE_MS = 2_000;

/**
 * The cmd.exe shims a turn's queries started, so the turn can end what is left of them before it
 * settles. The SDK ends a CLI that did not exit once its input closed only seconds later, on timers
 * that do not keep the process alive, and a turn runs in a worker that the host ends as soon as the
 * turn has settled: neither those timers nor a stop they started would run to the end, and the CLI
 * would keep running.
 */
export class ClaudeCodeShims {
  readonly #shims: Array<{
    child: ChildProcess;
    stop: (scope: AgentShutdownScope) => Promise<void>;
    stopping: () => Promise<void> | null;
  }> = [];

  add(child: ChildProcess, stop: (scope: AgentShutdownScope) => Promise<void>, stopping: () => Promise<void> | null): void {
    this.#shims.push({ child, stop, stopping });
  }

  /**
   * Waits for each shim: for its stop, if one has started, and otherwise up to `graceMs` for it to
   * exit. One that still runs then is stopped, and the stop is waited for. It ends only the CLI,
   * unless the turn was cancelled (`cancel` aborted), also while this runs: then it ends everything
   * below the shell, a stop already under way included. Call it after the query was closed, which
   * closes the CLI's input.
   */
  async settle(cancel: AbortSignal, graceMs = SHIM_EXIT_GRACE_MS): Promise<void> {
    const shims = this.#shims.splice(0);
    const onCancel = () => {
      for (const { stop } of shims) void stop("tree").catch(() => undefined);
    };
    cancel.addEventListener("abort", onCancel, { once: true });
    try {
      await Promise.all(shims.map(async ({ child, stop, stopping }) => {
        const hasExited = () => child.exitCode !== null || child.signalCode !== null;
        if (!stopping() && !hasExited()) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            new Promise<void>((resolve) => child.once("exit", () => resolve())),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); }),
          ]).finally(() => clearTimeout(timer));
        }
        if (stopping() || !hasExited()) await stop(cancel.aborted ? "tree" : "agent").catch(() => undefined);
      }));
    } finally {
      cancel.removeEventListener("abort", onCancel);
    }
  }
}

/** What {@link stopClaudeCodeShim} runs; replaceable in tests. */
export type ClaudeCodeShimStopDeps = {
  listProcesses?: () => Promise<ProcessListEntry[] | null>;
  /** Ends the shell and the CLI only; resolves whether none of them is left. */
  endAgent?: (pid: number, list: () => Promise<ProcessListEntry[] | null>) => Promise<boolean>;
  /** Runs taskkill with these arguments; rejects when it fails. */
  runTaskkill?: (args: string[]) => Promise<void>;
};

const runTaskkill = (args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), args,
      { windowsHide: true, timeout: 5_000 }, (error) => (error ? reject(error) : resolve()));
  });

/** Waits between attempts to read a process list that was unavailable. */
const LIST_RETRY_DELAYS_MS = [250, 1_000];

/**
 * A fresh process list, tried again when it is unavailable: an unavailable list is not an empty one,
 * and giving up at once could leave the CLI running. Null when every attempt failed.
 */
const listWithRetry = async (list: () => Promise<ProcessListEntry[] | null>): Promise<ProcessListEntry[] | null> => {
  for (let attempt = 0; ; attempt += 1) {
    const listed = await list().catch(() => null);
    const delay = LIST_RETRY_DELAYS_MS[attempt];
    if (listed || delay === undefined) return listed;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
};

const mayBeRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ESRCH";
  }
};

/**
 * Ends a cmd.exe shim and the Claude CLI below it. A finished query ends only the CLI, so a dev server
 * it started keeps running, as when the SDK kills a CLI it started itself. A cancelled one ends
 * everything below the shell. Without a process list, or when the CLI survives, the whole tree ends.
 * `scope` may be a function, read as the stop goes, so a cancel can widen a stop already under way.
 */
export const stopClaudeCodeShim = async (
  child: ChildProcess,
  killShell: (signal?: NodeJS.Signals) => boolean,
  scope: AgentShutdownScope | (() => AgentShutdownScope),
  deps: ClaudeCodeShimStopDeps = {},
): Promise<void> => {
  const currentScope = typeof scope === "function" ? scope : () => scope;
  const hasExited = () => child.exitCode !== null || child.signalCode !== null;
  if (hasExited()) return;
  const pid = child.pid;
  if (pid === undefined) {
    killShell("SIGKILL");
    return;
  }
  const list = deps.listProcesses ?? (() => listProcesses());
  // Read before anything ends: once the shell has exited, a list no longer links the CLI to it.
  const processes = await list().catch(() => null);
  const endAgent = deps.endAgent ?? ((root, listed) => terminateAgentProcesses(root, { list: listed }));
  if (currentScope() === "agent" && processes && await endAgent(pid, async () => processes).catch(() => false)) {
    // A cancel that came meanwhile still ends what the CLI started, found through the list above.
    if (currentScope() === "agent") return;
  }
  // Ending only the agent may have ended the shell and left the CLI running; then the CLI is the
  // root of the tree to end. On a cancel the shell may also have exited while the list was read;
  // then whatever ran below it and still runs is.
  const roots = hasExited() ? await survivingProcesses(pid, processes, list, currentScope()) : [pid];
  if (roots.length === 0) return;
  try {
    await (deps.runTaskkill ?? runTaskkill)(["/T", "/F", ...roots.flatMap((root) => ["/PID", String(root)])]);
  } catch {
    // taskkill could not run, timed out or was refused. Ending only the shell would leave the CLI
    // running, so every process of the trees is ended by itself, the shell last.
    const current = await listWithRetry(list);
    const targets = new Set<number>();
    for (const root of current ? roots : []) {
      // What was below the root before taskkill ran and still runs as it did. taskkill may have
      // ended the shell meanwhile, and a list read now no longer links the CLI to it.
      for (const target of processTree(root, processes ?? [])) {
        if (sameProcess(processes, current!, target)) targets.add(target);
      }
      // What is below the root now, if the root is still the same process: its PID may belong to
      // another by now, and so would the children listed below it. The shell's cannot while it
      // runs: Node holds its process handle, and Windows does not reuse the PID of a process with
      // an open handle. A CLI root counts while the list shows it as before.
      if (root === pid ? !hasExited() : sameProcess(processes, current!, root)) {
        for (const target of processTree(root, current!)) targets.add(target);
      }
    }
    targets.delete(pid);
    for (const target of targets) {
      try { process.kill(target, "SIGKILL"); } catch { /* Already exited. */ }
    }
    if (!hasExited()) {
      try { killShell("SIGKILL"); } catch { /* Already exited. */ }
    }
  }
};

/**
 * The processes below an exited shell, from a list read while it ran, that still run: the CLI's
 * for a finished query, all of them for a cancelled one. A PID counts only while a fresh list still
 * shows it as the same process, since an ended process's PID may already belong to another. Only
 * the topmost are returned: taskkill /T ends the rest with them, and a PID it already ended would
 * make it fail.
 */
const survivingProcesses = async (
  shellPid: number,
  processes: ProcessListEntry[] | null,
  list: () => Promise<ProcessListEntry[] | null>,
  scope: AgentShutdownScope,
): Promise<number[]> => {
  if (!processes) return [];
  const below = scope === "tree" ? processTree(shellPid, processes) : agentProcessChain(shellPid, processes);
  const candidates = below.filter((pid) => pid !== shellPid && mayBeRunning(pid));
  if (candidates.length === 0) return [];
  // Without a fresh list no PID can be checked, and one may belong to another process by now.
  const current = await listWithRetry(list);
  if (!current) return [];
  const survivors = candidates.filter((pid) => sameProcess(processes, current, pid));
  return survivors.filter((pid) => !survivors.some((other) => other !== pid && processTree(other, processes).includes(pid)));
};

/**
 * Whether both lists show `pid` as the same process: with the same name and command line, and with
 * the same creation time when both lists have one. The name and command line alone would accept
 * another run of the same command that took over the PID.
 */
const sameProcess = (before: ProcessListEntry[] | null, now: ProcessListEntry[], pid: number): boolean => {
  const earlier = before?.find((entry) => entry.pid === pid);
  const current = now.find((entry) => entry.pid === pid);
  if (!earlier || !current || earlier.name !== current.name || earlier.commandLine !== current.commandLine) return false;
  return typeof earlier.createdAtMs !== "number" || typeof current.createdAtMs !== "number" || earlier.createdAtMs === current.createdAtMs;
};

type ParsedClaudeCodeVersion = {
  major: number;
  minor: number;
  patch: number;
};

export const parseClaudeCodeVersion = (output: string): string | null => {
  const match = /(\d{1,10})\.(\d{1,10})\.(\d{1,10})/.exec(output);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
};

const parseVersionParts = (version: string): ParsedClaudeCodeVersion | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
};

const compareClaudeCodeVersions = (left: string, right: string): number => {
  const leftParts = parseVersionParts(left);
  const rightParts = parseVersionParts(right);
  if (!leftParts || !rightParts) {
    return 0;
  }
  if (leftParts.major !== rightParts.major) {
    return leftParts.major - rightParts.major;
  }
  if (leftParts.minor !== rightParts.minor) {
    return leftParts.minor - rightParts.minor;
  }
  return leftParts.patch - rightParts.patch;
};

const isClaudeCodeVersionAtLeast = (version: string, minimumVersion: string): boolean =>
  compareClaudeCodeVersions(version, minimumVersion) >= 0;

export const getClaudeCodeAvailableModelsForVersion = (version: string | null): ProviderAvailableModel[] =>
  CLAUDE_CODE_MODEL_CATALOG.map((entry) => {
    const unavailableReason =
      version && entry.minimumCliVersion && !isClaudeCodeVersionAtLeast(version, entry.minimumCliVersion)
        ? `Requires Claude Code v${entry.minimumCliVersion} or later (current v${version}).`
        : undefined;
    return {
      modelId: entry.modelId,
      displayName: entry.displayName,
      source: "curated",
      config: buildClaudeExecutionProfile(entry.modelId),
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  });

const killProbeChildTree = (child: { pid?: number; kill: () => boolean }): void => {
  let fellBack = false;
  const fallbackKill = (): void => {
    if (fellBack) return;
    fellBack = true;
    try { child.kill(); } catch { /* ignore */ }
  };
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      const killer = spawn(
        join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/pid", String(child.pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      killer.once("error", fallbackKill);
      killer.once("close", (code) => {
        if (code !== 0) fallbackKill();
      });
      killer.unref();
      return;
    } catch {
      // Fall through to direct child.kill().
    }
  }
  fallbackKill();
};

const readClaudeVersionOutput = (launch: ClaudeCodeProcessLaunch, timeoutMs: number): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      windowsHide: true,
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      killProbeChildTree(child);
      reject(new Error("Claude Code version probe timed out."));
    }, timeoutMs);

    const settle = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      callback();
    };

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      settle(() => reject(new Error(`Could not start Claude Code (${error.message}).`)));
    });
    child.on("close", (code) => {
      settle(() => {
        if (code !== 0) {
          const detail = String(stderr || stdout || "").trim() || `exit code ${String(code)}`;
          reject(new Error(`Claude Code is not available: ${detail}`));
          return;
        }
        resolve(`${stdout}\n${stderr}`);
      });
    });
  });

export const parseClaudeCodeSupportedModels = (models: readonly ModelInfo[]): ProviderAvailableModel[] => {
  const seen = new Set<string>();
  const result: ProviderAvailableModel[] = [];
  for (const model of models) {
    const modelId = model.value?.trim();
    if (!modelId || seen.has(modelId.toLowerCase())) {
      continue;
    }
    seen.add(modelId.toLowerCase());
    result.push({
      modelId,
      displayName: model.displayName?.trim() || modelId,
      source: "provider",
      ...(model.supportsEffort || model.supportedEffortLevels?.length || model.supportsFastMode
        ? { config: buildClaudeExecutionProfile(modelId, model.supportedEffortLevels, model.supportsFastMode) }
        : {}),
    });
  }
  return result;
};

export async function discoverClaudeCodeModels(input: {
  config?: Record<string, unknown>;
  networkProxy?: NetworkProxyRuntimeConfig;
  timeoutMs?: number;
}): Promise<ProviderAvailableModel[]> {
  const { binaryPath, launchArgs } = resolveClaudeCodeConfig(input.config);
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), Math.max(1_000, input.timeoutMs ?? MODEL_DISCOVERY_TIMEOUT_MS));
  const prompt = createAbortablePrompt(abortController.signal);
  const claudeQuery = query({
    prompt,
    options: {
      persistSession: false,
      pathToClaudeCodeExecutable: binaryPath,
      ...claudeCodeSpawnOptions(binaryPath),
      abortController,
      settingSources: ["user", "project", "local"],
      allowedTools: [],
      env: buildClaudeProcessEnv(input.networkProxy),
      stderr: () => {},
      ...launchArgsToSdkOptions(launchArgs),
    },
  });

  try {
    return parseClaudeCodeSupportedModels(await claudeQuery.supportedModels());
  } finally {
    clearTimeout(timeout);
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
    claudeQuery.close();
  }
}

export const listAvailableModelsWithClaudeCode = async (
  config: Record<string, unknown> | undefined,
  networkProxy?: NetworkProxyRuntimeConfig,
): Promise<ProviderAvailableModel[]> => {
  try {
    const discovered = await discoverClaudeCodeModels({ config, networkProxy });
    if (discovered.length > 0) {
      return discovered;
    }
  } catch (error) {
    // Discovery needs a CLI recent enough to answer the supported-models
    // control request; fall back to the curated catalog below.
    console.warn(
      "[buildwarden:provider-claude-code] Live model discovery failed; falling back to the curated catalog.",
      error,
    );
  }
  const { binaryPath } = resolveClaudeCodeConfig(config);
  const launch = resolveClaudeCodeProcessLaunch(binaryPath, ["--version"]);
  const version = parseClaudeCodeVersion(await readClaudeVersionOutput(launch, 4_000));
  return getClaudeCodeAvailableModelsForVersion(version);
};

const buildClaudeProcessEnv = (networkProxy?: NetworkProxyRuntimeConfig): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };

  if (networkProxy) {
    const proxyUrl = buildNetworkProxyUrl(networkProxy);
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    const noProxy = networkProxy.noProxyHosts.join(",");
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
  }

  return env;
};

const parseClaudeLaunchArgument = (current: string | undefined, following: string | undefined): { name: string; value: string | null; consumedNext: boolean } | null => {
  if (!current?.startsWith("--")) return null;
  const equalsIndex = current.indexOf("=");
  const name = equalsIndex >= 0 ? current.slice(2, equalsIndex) : current.slice(2);
  if (!name) return null;
  if (equalsIndex >= 0) return { name, value: current.slice(equalsIndex + 1), consumedNext: false };
  const hasFollowingValue = Boolean(following && !following.startsWith("--"));
  return { name, value: hasFollowingValue ? following! : null, consumedNext: hasFollowingValue };
};

const launchArgsToSdkOptions = (launchArgs: string[]): Pick<ClaudeAgentOptions, "additionalDirectories" | "extraArgs"> => {
  const extraArgs: ClaudeSdkExtraArgs = {};
  const additionalDirectories: string[] = [];

  for (let index = 0; index < launchArgs.length; index += 1) {
    const parsed = parseClaudeLaunchArgument(launchArgs[index], launchArgs[index + 1]);
    if (!parsed) continue;
    if (parsed.consumedNext) index += 1;
    extraArgs[parsed.name] = parsed.value;

    if ((parsed.name === "add-dir" || parsed.name === "addDir") && parsed.value) {
      additionalDirectories.push(parsed.value);
    }
  }

  return {
    ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
    ...(Object.keys(extraArgs).length > 0 ? { extraArgs } : {}),
  };
};

const waitForAbortSignal = (signal: AbortSignal): Promise<void> => {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
};

const createAbortablePrompt = async function* (signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
  await waitForAbortSignal(signal);
  yield* [] as SDKUserMessage[];
};

const normalizeClaudeSlashCommand = (command: SlashCommand): { key: string; value: ClaudeCodeSlashCommand } | null => {
  const name = command.name.trim();
  if (!name) return null;
  const description = command.description.trim();
  const argumentHint = command.argumentHint.trim();
  return {
    key: name.toLowerCase(),
    value: {
      name,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      ...(command.aliases?.length ? { aliases: command.aliases } : {}),
    },
  };
};

const mergeClaudeSlashCommand = (existing: ClaudeCodeSlashCommand | undefined, next: ClaudeCodeSlashCommand): ClaudeCodeSlashCommand => ({
  ...next,
  ...(existing?.description && !next.description ? { description: existing.description } : {}),
  ...(existing?.argumentHint && !next.argumentHint ? { argumentHint: existing.argumentHint } : {}),
  ...(existing?.aliases?.length && !next.aliases?.length ? { aliases: existing.aliases } : {}),
});

const normalizeClaudeSlashCommands = (commands: readonly SlashCommand[] | undefined): ClaudeCodeSlashCommand[] => {
  const byName = new Map<string, ClaudeCodeSlashCommand>();

  for (const command of commands ?? []) {
    const normalized = normalizeClaudeSlashCommand(command);
    if (!normalized) continue;
    byName.set(normalized.key, mergeClaudeSlashCommand(byName.get(normalized.key), normalized.value));
  }

  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
};

/** Read the SDK's subscription control endpoint without submitting a prompt. */
export async function readClaudeSubscription(input: {
  config?: Record<string, unknown>;
  cwd: string;
  networkProxy?: NetworkProxyRuntimeConfig;
}): Promise<{ account: unknown; usage: unknown; version: string | null }> {
  const { binaryPath } = resolveClaudeCodeConfig(input.config);
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 20_000);
  let q: ReturnType<typeof query> | undefined;
  try {
    q = query({
      prompt: createAbortablePrompt(abortController.signal),
      options: {
        // Run launch arguments (resume, hooks, MCP, prompts) do not belong in a limits probe.
        cwd: input.cwd, persistSession: false, pathToClaudeCodeExecutable: binaryPath, abortController,
        ...claudeCodeSpawnOptions(binaryPath),
        settingSources: ["user"], settings: { disableAllHooks: true }, tools: [], allowedTools: [], mcpServers: {},
        ...(hasClaudeManagedMcpConfig() ? {} : { strictMcpConfig: true }),
        env: { ...buildClaudeProcessEnv(input.networkProxy), ENABLE_CLAUDEAI_MCP_SERVERS: "false", FORCE_CODE_TERMINAL: undefined, CLAUDE_CODE_AUTO_CONNECT_IDE: "0", CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1" },
        stderr: () => {},
      },
    });
    const init = await q.initializationResult();
    const usage = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
    const launch = resolveClaudeCodeProcessLaunch(binaryPath, ["--version"]);
    const version = await readClaudeVersionOutput(launch, 4_000).then(parseClaudeCodeVersion).catch(() => null);
    return { account: init.account, usage, version };
  } finally {
    clearTimeout(timeout);
    abortController.abort();
    q?.close();
  }
}

export async function listClaudeCodeSlashCommands(input: {
  cwd?: string;
  config?: Record<string, unknown>;
  networkProxy?: NetworkProxyRuntimeConfig;
  timeoutMs?: number;
}): Promise<ClaudeCodeSlashCommand[]> {
  const { binaryPath, launchArgs } = resolveClaudeCodeConfig(input.config);
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), Math.max(1_000, input.timeoutMs ?? 6_000));
  const prompt = createAbortablePrompt(abortController.signal);
  const claudeQuery = query({
    prompt,
    options: {
      ...(input.cwd ? { cwd: input.cwd } : {}),
      persistSession: false,
      pathToClaudeCodeExecutable: binaryPath,
      ...claudeCodeSpawnOptions(binaryPath),
      abortController,
      settingSources: ["user", "project", "local"],
      allowedTools: [],
      env: buildClaudeProcessEnv(input.networkProxy),
      stderr: () => {},
      ...launchArgsToSdkOptions(launchArgs),
    },
  });

  try {
    const init = await claudeQuery.initializationResult();
    return normalizeClaudeSlashCommands(init.commands);
  } finally {
    clearTimeout(timeout);
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
    claudeQuery.close();
  }
}

const modeInstruction = (mode: RunExecutionRequest["mode"]): string => {
  if (mode === "code") {
    return "You are in code mode. Implement the requested changes directly when appropriate, then verify your work when useful.";
  }
  if (mode === "plan") {
    return "You are in plan mode. Do not modify files. Inspect the repository and produce a concrete implementation plan.";
  }
  return "You are in ask mode. Do not modify files. Inspect only what you need and answer directly.";
};

const CLAUDE_RUN_INSTRUCTIONS = [
  "You are running inside BuildWarden, a desktop app that runs coding agents on local projects. The user follows your work in BuildWarden's run view.",
  "The workspace root is the current working directory. Inspect files before making assumptions, and keep the final answer concise.",
].join("\n");

/**
 * A chat has no mode, permission or plan approval controls. Claude runs it outside plan mode, so
 * this rule keeps it from changing files, while the BuildWarden tools it is given stay usable.
 */
export const CLAUDE_CHAT_INSTRUCTIONS = [
  "You are in a BuildWarden chat, not a run. Chats have no mode, permission or plan approval controls, so never propose a plan for approval: answer directly.",
  "Do not create, edit or delete files, and only run commands that change nothing. When the user wants files changed, explain that a BuildWarden run does that.",
  "The buildwarden_* tools you are given are allowed here; use them when the user asks for what they do.",
].join("\n");

/**
 * What BuildWarden appends to Claude Code's own system prompt. Runs and chats keep the `claude_code`
 * preset, so the agent keeps its identity and tool guidance; without a preset the SDK sends an empty
 * system prompt. One-off text helpers (no tools) keep the bare prompt they always had. A run's mode
 * rule is here too, so it also holds for a turn that is a native command sent unchanged.
 */
export const buildClaudeSystemPromptAppend = (
  options: Pick<ClaudeTurnExecutionOptions, "isChat" | "toolContext" | "instructions" | "inputMode">,
): string | undefined => {
  if (options.isChat && !options.toolContext) return undefined;
  const session = options.isChat ? CLAUDE_CHAT_INSTRUCTIONS : [CLAUDE_RUN_INSTRUCTIONS, modeInstruction(options.inputMode)].join("\n");
  return [session, RESPONSE_PRESENTATION_INSTRUCTIONS, options.instructions?.trim()]
    .filter(Boolean)
    .join("\n\n");
};

export const buildClaudePrompt = (options: ClaudeTurnExecutionOptions): string => {
  // Native commands such as `/compact` or `/review` must reach Claude Code verbatim: any text in
  // front of them turns the command into ordinary model input.
  if (options.nativeCommand && !options.attachments?.length) {
    return options.prompt.trim();
  }
  const parts: string[] = [];

  if (options.repoContext?.trim()) {
    parts.push(`<repository_context>\n${options.repoContext.trim()}\n</repository_context>`);
  }

  if (options.attachments?.length) {
    parts.push(buildAttachmentPrompt(options.attachments));
  }

  if (options.isChat) {
    const text = options.prompt.trim() || "See the attached files.";
    // Claude Code runs a message that starts with a slash as a command; only a known command may.
    parts.push(parts.length === 0 && text.startsWith("/") ? `<message>\n${text}\n</message>` : text);
  } else parts.push(`<task>\n${options.prompt.trim() || "(no task provided)"}\n</task>`);
  return parts.join("\n\n");
};

const buildAttachmentPrompt = (attachments: ChatAttachmentPayload[]): string => {
  const lines: string[] = ["<attachments>"];
  for (const attachment of attachments) {
    const name = attachment.fileName.trim() || "attachment";
    const mime = attachment.mimeType || "application/octet-stream";
    if (mime.startsWith("text/") || mime === "application/json") {
      const text = Buffer.from(attachment.dataBase64, "base64").toString("utf8").slice(0, 80_000);
      lines.push(`--- ${name} (${mime}) ---\n${text}`);
    } else {
      lines.push(`[Attached file: ${name}, mime ${mime}. Binary/image attachments are not expanded for Claude Code CLI.]`);
    }
  }
  lines.push("</attachments>");
  return lines.join("\n\n");
};

const CLAUDE_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const claudeImageBlocks = (attachments: ChatAttachmentPayload[] | undefined) => (attachments ?? []).flatMap((attachment) => {
  const mime = attachment.mimeType;
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/gif" && mime !== "image/webp") return [];
  return [{ type: "image", source: { type: "base64", media_type: mime, data: attachment.dataBase64 } } as const];
});

const buildClaudeInitialUserMessage = (options: ClaudeTurnExecutionOptions): SDKUserMessage => {
  const images = claudeImageBlocks(options.attachments);
  const text = buildClaudePrompt({
    ...options,
    attachments: options.attachments?.filter((attachment) => !CLAUDE_IMAGE_MIME_TYPES.has(attachment.mimeType)),
  });
  return {
    type: "user", session_id: options.previousSessionId ?? "", parent_tool_use_id: null,
    message: { role: "user", content: images.length ? [{ type: "text", text }, ...images] : text },
  };
};

export const buildClaudeSdkPrompt = (options: ClaudeTurnExecutionOptions): string | AsyncIterable<SDKUserMessage> => {
  if (options.steering) {
    options.steering.start(buildClaudeInitialUserMessage(options));
    return options.steering;
  }
  if (!claudeImageBlocks(options.attachments).length) return buildClaudePrompt(options);
  const message = buildClaudeInitialUserMessage(options);
  return (async function* (): AsyncGenerator<SDKUserMessage> {
    yield message;
  })();
};

/** How long a finished turn waits for the CLI to pick up steered input it has not answered yet. */
const CLAUDE_STEER_DRAIN_GRACE_MS = 5_000;
/** How long a steer waits for foreground subagents to move to the background before it is sent anyway. */
export const CLAUDE_BACKGROUND_MOVE_TIMEOUT_MS = 5_000;
/** How long a finished turn keeps the session open for background subagents still working. */
export const CLAUDE_BACKGROUND_WAIT_MAX_MS = 30 * 60 * 1_000;
/**
 * How long the session stays open after its last background subagent finished. Claude Code tells
 * the model about finished background work, and the model may answer it in a follow-on turn.
 */
export const CLAUDE_BACKGROUND_FOLLOW_ON_GRACE_MS = 30_000;

/**
 * What a turn whose result is in does with its input stream. Closing it ends the CLI, and with it
 * every background subagent still running, so the turn stays open while they work.
 */
export const claudeIdleTurnAction = (state: {
  /** Background subagents that are still running. */
  runningBackgroundSubagents: number;
  /** Steered messages the CLI has not answered yet. */
  unansweredSteers: boolean;
  /** The last background subagent just finished and the model has not answered it yet. */
  awaitingFollowOn: boolean;
}): "wait-for-subagents" | "await-follow-on" | "drain-steers" | "close" => {
  if (state.runningBackgroundSubagents > 0) return "wait-for-subagents";
  if (state.awaitingFollowOn) return "await-follow-on";
  if (state.unansweredSteers) return "drain-steers";
  return "close";
};

/**
 * The input stream of one Claude turn. The first message starts the turn; `steer` pushes more
 * user messages while it runs. Claude Code folds queued input into the running turn at its next
 * step, or answers it in a follow-on turn, and stamps each reply with the uuid of the message it
 * answers. The turn ends once every steered message was answered (or, for CLIs that do not
 * stamp replies, once the CLI stays idle after its result), which closes this stream.
 */
export class ClaudeTurnInput implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;
  private sessionId = "";
  /** Steered uuids the CLI has not answered yet. */
  private readonly unanswered = new Set<string>();
  /** Steers waiting for the SDK to take them from this stream. */
  private readonly undelivered = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  /**
   * Moves foreground subagents to the background. Claude Code reads steered input only between
   * steps, and a foreground subagent holds its parent's step until it finishes.
   */
  private backgroundMover: (() => Promise<void>) | null = null;

  setBackgroundMover(mover: (() => Promise<void>) | null): void {
    this.backgroundMover = mover;
  }

  start(message: SDKUserMessage): void {
    this.sessionId = message.session_id ?? "";
    this.enqueue(message);
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /** Resolves once the message is written to the CLI's input; rejects if the turn ends first. */
  async steer(input: { prompt: string; attachments?: ChatAttachmentPayload[] }): Promise<void> {
    if (this.closed) throw new Error("The Claude turn is not running.");
    if (this.backgroundMover) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Best effort: a mover that fails or stalls must not hold the message back.
      await Promise.race([
        this.backgroundMover().catch(() => undefined),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, CLAUDE_BACKGROUND_MOVE_TIMEOUT_MS); }),
      ]);
      clearTimeout(timer);
      if (this.closed) throw new Error("The Claude turn is not running.");
    }
    const uuid = crypto.randomUUID();
    const textAttachments = (input.attachments ?? []).filter((attachment) => !CLAUDE_IMAGE_MIME_TYPES.has(attachment.mimeType));
    const text = textAttachments.length ? `${input.prompt}\n\n${buildAttachmentPrompt(textAttachments)}` : input.prompt;
    const images = claudeImageBlocks(input.attachments);
    const delivered = new Promise<void>((resolve, reject) => this.undelivered.set(uuid, { resolve, reject }));
    this.unanswered.add(uuid);
    this.enqueue({
      type: "user", session_id: this.sessionId, parent_tool_use_id: null, uuid, priority: "next",
      message: { role: "user", content: images.length ? [{ type: "text", text }, ...images] : text },
    });
    return delivered;
  }

  /** Records the steered message an assistant reply answers. */
  markAnswered(userMessageUuid: unknown): void {
    if (typeof userMessageUuid === "string") this.unanswered.delete(userMessageUuid);
  }

  get hasUnansweredSteers(): boolean {
    return this.unanswered.size > 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.undelivered.values()) reject(new Error("The Claude turn ended before it accepted the message."));
    this.undelivered.clear();
    this.queue.length = 0;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = null;
  }

  private enqueue(message: SDKUserMessage): void {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      this.deliver(message);
      waiter({ value: message, done: false });
      return;
    }
    this.queue.push(message);
  }

  private deliver(message: SDKUserMessage): void {
    if (!message.uuid) return;
    this.undelivered.get(message.uuid)?.resolve();
    this.undelivered.delete(message.uuid);
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const message = this.queue.shift();
        if (message) {
          this.deliver(message);
          return Promise.resolve({ value: message, done: false });
        }
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.waiter = resolve; });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

type ClaudeUsageReadOptions = {
  includeContext?: boolean;
  contextWindow?: number;
};

const readClaudeContextWindow = (value: unknown): number | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  // modelUsage also lists helper models (title generation, summaries) that run on
  // their own context window. The run's own model does the bulk of the work, so
  // pick the busiest entry rather than the largest window.
  let busiest: { tokens: number; contextWindow: number } | undefined;
  for (const entry of Object.values(value)) {
    if (!isRecord(entry)) {
      continue;
    }
    const contextWindow = asOptionalFiniteNumber(entry.contextWindow ?? entry.context_window);
    if (contextWindow === undefined || contextWindow <= 0) {
      continue;
    }
    const tokens =
      asFiniteNumber(entry.inputTokens ?? entry.input_tokens) +
      asFiniteNumber(entry.cacheReadInputTokens ?? entry.cache_read_input_tokens) +
      asFiniteNumber(entry.cacheCreationInputTokens ?? entry.cache_creation_input_tokens) +
      asFiniteNumber(entry.outputTokens ?? entry.output_tokens);
    if (!busiest || tokens > busiest.tokens) {
      busiest = { tokens, contextWindow };
    }
  }
  return busiest?.contextWindow;
};

const processedTotal = (usage: RunTokenUsage): number =>
  usage.totalTokens ?? usage.totalProcessedTokens ?? usage.inputTokens + usage.outputTokens;

type OptionalUsageKey = "cachedInputTokens" | "cacheCreationInputTokens" | "reasoningTokens" | "totalTokens";

const assignPositiveUsage = (usage: RunTokenUsage, key: OptionalUsageKey, value: number): void => {
  if (value > 0) usage[key] = value;
};

const readUsage = (value: unknown, options: ClaudeUsageReadOptions = {}): RunTokenUsage => {
  if (!isRecord(value)) {
    return { inputTokens: 0, outputTokens: 0 };
  }
  const baseInputTokens = asFiniteNumber(value.input_tokens ?? value.inputTokens);
  const outputTokens = asFiniteNumber(value.output_tokens ?? value.outputTokens);
  const reasoningTokens = asFiniteNumber(
    value.reasoning_tokens ?? value.reasoningTokens ?? value.thinking_tokens ?? value.thinkingTokens,
  );
  const cacheReadInputTokens = asFiniteNumber(value.cache_read_input_tokens ?? value.cacheReadInputTokens ?? value.cachedInputTokens);
  const cacheCreationInputTokens = asFiniteNumber(value.cache_creation_input_tokens ?? value.cacheCreationInputTokens);
  const inputTokens = baseInputTokens + cacheReadInputTokens + cacheCreationInputTokens;
  const totalTokens = asOptionalFiniteNumber(value.total_tokens ?? value.totalTokens) ?? inputTokens + outputTokens;
  const usage: RunTokenUsage = {
    inputTokens,
    outputTokens,
  };
  assignPositiveUsage(usage, "cachedInputTokens", cacheReadInputTokens);
  assignPositiveUsage(usage, "cacheCreationInputTokens", cacheCreationInputTokens);
  assignPositiveUsage(usage, "reasoningTokens", reasoningTokens);
  assignPositiveUsage(usage, "totalTokens", totalTokens);
  if (options.includeContext && totalTokens > 0) {
    const maxTokens =
      typeof options.contextWindow === "number" && Number.isFinite(options.contextWindow) && options.contextWindow > 0
        ? options.contextWindow
        : undefined;
    const usedTokens = maxTokens !== undefined ? Math.min(totalTokens, maxTokens) : totalTokens;
    usage.usedTokens = usedTokens;
    usage.lastUsedTokens = usedTokens;
    usage.totalProcessedTokens = totalTokens;
    usage.lastInputTokens = inputTokens;
    usage.lastOutputTokens = outputTokens;
    if (cacheReadInputTokens > 0) {
      usage.lastCachedInputTokens = cacheReadInputTokens;
    }
    if (reasoningTokens > 0) {
      usage.lastReasoningTokens = reasoningTokens;
    }
    if (maxTokens !== undefined) {
      usage.maxTokens = maxTokens;
    }
  }
  return usage;
};

const addUsage = (left: RunTokenUsage, right: RunTokenUsage): RunTokenUsage => {
  const reasoningTokens = (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0);
  const cachedInputTokens = (left.cachedInputTokens ?? 0) + (right.cachedInputTokens ?? 0);
  const cacheCreationInputTokens = (left.cacheCreationInputTokens ?? 0) + (right.cacheCreationInputTokens ?? 0);
  const totalTokens = processedTotal(left) + processedTotal(right);
  const hasRightContext = right.usedTokens !== undefined || right.lastUsedTokens !== undefined;
  const contextSource = hasRightContext ? right : left;
  const usage: RunTokenUsage = {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
    ...(totalTokens > 0 ? { totalTokens } : {}),
    ...(totalTokens > 0 ? { totalProcessedTokens: totalTokens } : {}),
  };
  if (contextSource.usedTokens !== undefined) {
    usage.usedTokens = contextSource.usedTokens;
  }
  if (contextSource.maxTokens !== undefined) {
    usage.maxTokens = contextSource.maxTokens;
  }
  if (contextSource.lastUsedTokens !== undefined) {
    usage.lastUsedTokens = contextSource.lastUsedTokens;
  }
  if (contextSource.lastInputTokens !== undefined) {
    usage.lastInputTokens = contextSource.lastInputTokens;
  }
  if (contextSource.lastCachedInputTokens !== undefined) {
    usage.lastCachedInputTokens = contextSource.lastCachedInputTokens;
  }
  if (contextSource.lastOutputTokens !== undefined) {
    usage.lastOutputTokens = contextSource.lastOutputTokens;
  }
  if (contextSource.lastReasoningTokens !== undefined) {
    usage.lastReasoningTokens = contextSource.lastReasoningTokens;
  }
  return usage;
};

// Context occupancy can never exceed the window, whichever source measured it.
const capUsedTokens = (usedTokens: number, maxTokens: number | undefined): number =>
  maxTokens === undefined ? usedTokens : Math.min(usedTokens, maxTokens);

const addClaudeUsageContext = (usage: RunTokenUsage, contextWindow?: number): RunTokenUsage => {
  const total = processedTotal(usage);
  const maxTokens = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : undefined;
  const usedTokens = capUsedTokens(total, maxTokens);
  usage.usedTokens = usedTokens;
  usage.lastUsedTokens = usedTokens;
  usage.totalProcessedTokens = total;
  usage.lastInputTokens = usage.inputTokens;
  usage.lastOutputTokens = usage.outputTokens;
  if (usage.cachedInputTokens !== undefined) usage.lastCachedInputTokens = usage.cachedInputTokens;
  if (usage.reasoningTokens !== undefined) usage.lastReasoningTokens = usage.reasoningTokens;
  if (maxTokens !== undefined) usage.maxTokens = maxTokens;
  return usage;
};

// One assistant message is one API call, so its prompt (uncached input + cache
// reads + cache writes) plus its completion is what currently occupies the
// context window. Cumulative run totals are a much larger, different number —
// every turn re-reads the whole cached prompt — so they must not land here.
const applyClaudeCallContext = (usage: RunTokenUsage, call: RunTokenUsage): RunTokenUsage => {
  const usedTokens = call.inputTokens + call.outputTokens;
  if (usedTokens <= 0) {
    return usage;
  }
  const next: RunTokenUsage = {
    ...usage,
    usedTokens: capUsedTokens(usedTokens, usage.maxTokens),
    lastUsedTokens: usedTokens,
    lastInputTokens: call.inputTokens,
    lastOutputTokens: call.outputTokens,
  };
  if (call.cachedInputTokens !== undefined) next.lastCachedInputTokens = call.cachedInputTokens;
  if (call.reasoningTokens !== undefined) next.lastReasoningTokens = call.reasoningTokens;
  return next;
};

const readModelUsage = (value: unknown, options: ClaudeUsageReadOptions = {}): RunTokenUsage | null => {
  if (!isRecord(value)) {
    return null;
  }
  let usage: RunTokenUsage = { inputTokens: 0, outputTokens: 0 };
  for (const entry of Object.values(value)) {
    if (isRecord(entry)) {
      usage = addUsage(usage, readUsage(entry));
    }
  }
  if (options.includeContext && processedTotal(usage) > 0) addClaudeUsageContext(usage, options.contextWindow);
  return usage.inputTokens > 0 || usage.outputTokens > 0 ? usage : null;
};

const hasUsageTokens = (usage: RunTokenUsage | null | undefined): usage is RunTokenUsage =>
  Boolean(usage && (usage.inputTokens > 0 || usage.outputTokens > 0 || (usage.usedTokens ?? 0) > 0 || (usage.totalTokens ?? 0) > 0));

const readClaudeUsageKey = (event: Record<string, unknown>, message: Record<string, unknown>): string | undefined => {
  const messageId = asString(message.id);
  if (messageId) {
    return `message:${messageId}`;
  }

  const requestId =
    asString(event.requestId) ??
    asString(event.request_id) ??
    asString(message.requestId) ??
    asString(message.request_id);
  if (requestId) {
    return `request:${requestId}`;
  }

  return undefined;
};

type ClaudeUsageUpdate = {
  usage?: RunTokenUsage;
  usageIsDelta?: boolean;
  usageIsContextSnapshot?: boolean;
  usageKey?: string;
};

const mergeClaudeContextSnapshot = (current: RunTokenUsage, update: RunTokenUsage): RunTokenUsage => {
  const totalProcessedTokens = Math.max(
    current.totalProcessedTokens ?? processedTotal(current),
    update.totalProcessedTokens ?? processedTotal(update),
  );
  // Snapshots come from task_progress/task_notification, whose usage describes the
  // subagent ({total_tokens, tool_uses, duration_ms}) rather than the parent thread.
  // Never let it overwrite a real per-call context measurement.
  if (current.usedTokens !== undefined) {
    return { ...current, totalProcessedTokens, maxTokens: update.maxTokens ?? current.maxTokens };
  }
  return {
    ...current,
    usedTokens: update.usedTokens,
    totalProcessedTokens,
    maxTokens: update.maxTokens ?? current.maxTokens,
    lastUsedTokens: update.lastUsedTokens ?? update.usedTokens ?? current.lastUsedTokens,
    lastInputTokens: update.lastInputTokens ?? current.lastInputTokens,
    lastCachedInputTokens: update.lastCachedInputTokens ?? current.lastCachedInputTokens,
    lastOutputTokens: update.lastOutputTokens ?? current.lastOutputTokens,
    lastReasoningTokens: update.lastReasoningTokens ?? current.lastReasoningTokens,
  };
};

const mergeClaudeAbsoluteUsage = (current: RunTokenUsage, update: RunTokenUsage): RunTokenUsage => {
  if (current.usedTokens === undefined && current.lastUsedTokens === undefined) {
    return update;
  }
  return {
    ...update,
    usedTokens: current.usedTokens,
    maxTokens: update.maxTokens ?? current.maxTokens,
    lastUsedTokens: current.lastUsedTokens ?? current.usedTokens,
    lastInputTokens: current.lastInputTokens,
    lastCachedInputTokens: current.lastCachedInputTokens,
    lastOutputTokens: current.lastOutputTokens,
    lastReasoningTokens: current.lastReasoningTokens,
    totalProcessedTokens: Math.max(update.totalProcessedTokens ?? processedTotal(update), current.totalProcessedTokens ?? 0),
  };
};

const calculateClaudeUsageDelta = (usage: RunTokenUsage, previous: RunTokenUsage): RunTokenUsage | null => {
  const delta: RunTokenUsage = {
    inputTokens: Math.max(0, usage.inputTokens - previous.inputTokens),
    outputTokens: Math.max(0, usage.outputTokens - previous.outputTokens),
  };
  const optionalDeltas = {
    reasoningTokens: Math.max(0, (usage.reasoningTokens ?? 0) - (previous.reasoningTokens ?? 0)),
    cachedInputTokens: Math.max(0, (usage.cachedInputTokens ?? 0) - (previous.cachedInputTokens ?? 0)),
    cacheCreationInputTokens: Math.max(0, (usage.cacheCreationInputTokens ?? 0) - (previous.cacheCreationInputTokens ?? 0)),
    totalTokens: Math.max(
      0,
      (usage.totalTokens ?? usage.inputTokens + usage.outputTokens) -
        (previous.totalTokens ?? previous.inputTokens + previous.outputTokens),
    ),
  };
  for (const [key, value] of Object.entries(optionalDeltas) as Array<[
    "reasoningTokens" | "cachedInputTokens" | "cacheCreationInputTokens" | "totalTokens",
    number,
  ]>) {
    if (value > 0) delta[key] = value;
  }
  return delta.inputTokens <= 0 && delta.outputTokens <= 0 && optionalDeltas.totalTokens <= 0 ? null : delta;
};

export const mergeClaudeUsageUpdate = (
  current: RunTokenUsage,
  previousDeltaUsageByKey: Map<string, RunTokenUsage>,
  update: ClaudeUsageUpdate,
): { usage: RunTokenUsage; changed: boolean; appliedDelta?: RunTokenUsage } => {
  if (!update.usage) {
    return { usage: current, changed: false };
  }

  if (update.usageIsContextSnapshot) {
    return { usage: mergeClaudeContextSnapshot(current, update.usage), changed: true };
  }

  if (!update.usageIsDelta) {
    return { usage: mergeClaudeAbsoluteUsage(current, update.usage), changed: true };
  }

  if (update.usageKey) {
    const previous = previousDeltaUsageByKey.get(update.usageKey);
    previousDeltaUsageByKey.set(update.usageKey, update.usage);
    if (previous) {
      const delta = calculateClaudeUsageDelta(update.usage, previous);
      if (!delta) {
        return { usage: current, changed: false };
      }
      return { usage: applyClaudeCallContext(addUsage(current, delta), update.usage), changed: true, appliedDelta: delta };
    }
  }

  return {
    usage: applyClaudeCallContext(addUsage(current, update.usage), update.usage),
    changed: true,
    appliedDelta: update.usage,
  };
};

const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";

/** Concrete model id from a Claude event field; `<synthetic>` marks locally generated, unbilled messages. */
const readClaudeModelId = (value: unknown): string | undefined => {
  const model = asString(value)?.trim();
  return model && model !== CLAUDE_SYNTHETIC_MODEL ? model : undefined;
};

const usageTokenCounts = (usage: RunTokenUsage): RunTokenUsage => ({
  inputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
  ...(usage.cachedInputTokens ? { cachedInputTokens: usage.cachedInputTokens } : {}),
  ...(usage.cacheCreationInputTokens ? { cacheCreationInputTokens: usage.cacheCreationInputTokens } : {}),
  ...(usage.reasoningTokens ? { reasoningTokens: usage.reasoningTokens } : {}),
});

const addUsageTokenCounts = (left: RunTokenUsage, right: RunTokenUsage): RunTokenUsage => usageTokenCounts({
  inputTokens: left.inputTokens + right.inputTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  cachedInputTokens: (left.cachedInputTokens ?? 0) + (right.cachedInputTokens ?? 0),
  cacheCreationInputTokens: (left.cacheCreationInputTokens ?? 0) + (right.cacheCreationInputTokens ?? 0),
  reasoningTokens: (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0),
});

/** Per-model totals from a result event's `modelUsage`, keyed by concrete model id. */
const readClaudeModelBreakdown = (value: unknown): Record<string, RunTokenUsage> | undefined => {
  if (!isRecord(value)) return undefined;
  const breakdown: Record<string, RunTokenUsage> = {};
  for (const [model, entry] of Object.entries(value)) {
    const modelId = readClaudeModelId(model);
    const usage = readUsage(entry);
    if (modelId && hasUsageTokens(usage)) breakdown[modelId] = usageTokenCounts(usage);
  }
  return Object.keys(breakdown).length > 0 ? breakdown : undefined;
};

const subtractUsageTokenCounts = (total: RunTokenUsage, previous: RunTokenUsage): RunTokenUsage => usageTokenCounts({
  inputTokens: Math.max(0, total.inputTokens - previous.inputTokens),
  outputTokens: Math.max(0, total.outputTokens - previous.outputTokens),
  cachedInputTokens: Math.max(0, (total.cachedInputTokens ?? 0) - (previous.cachedInputTokens ?? 0)),
  cacheCreationInputTokens: Math.max(0, (total.cacheCreationInputTokens ?? 0) - (previous.cacheCreationInputTokens ?? 0)),
  reasoningTokens: Math.max(0, (total.reasoningTokens ?? 0) - (previous.reasoningTokens ?? 0)),
});

const usageCountsBelow = (total: RunTokenUsage, previous: RunTokenUsage): boolean =>
  total.inputTokens < previous.inputTokens || total.outputTokens < previous.outputTokens;

const claudeUsageCountersReset = (
  cumulative: Record<string, RunTokenUsage>,
  previous: Record<string, RunTokenUsage>,
): boolean => Object.entries(cumulative).some(([model, total]) => {
  const baseline = previous[model];
  return baseline !== undefined && usageCountsBelow(total, baseline);
});

/**
 * This turn's per-model usage. Claude Code restores a resumed session's totals, so the result
 * event's `modelUsage` covers every turn of the session: subtract what the previous turn reported.
 * If any model's total went down, the session started over, so every total is new. Without a stored baseline (sessions from before it was recorded), only the result's own
 * per-turn `usage` is trustworthy, attributed to the session model.
 */
export const claudeTurnModelUsage = (input: {
  cumulative: Record<string, RunTokenUsage>;
  resumed: boolean;
  previous: Record<string, RunTokenUsage> | undefined;
  resultTurnUsage: RunTokenUsage | undefined;
  sessionModel: string;
}): Record<string, RunTokenUsage> => {
  if (!input.resumed) return input.cumulative;
  if (!input.previous) return input.resultTurnUsage ? { [input.sessionModel]: input.resultTurnUsage } : {};
  const previousTotals = input.previous;
  if (claudeUsageCountersReset(input.cumulative, previousTotals)) return input.cumulative;
  const turn: Record<string, RunTokenUsage> = {};
  for (const [model, total] of Object.entries(input.cumulative)) {
    const previous = previousTotals[model];
    const usage = previous ? subtractUsageTokenCounts(total, previous) : total;
    if (hasUsageTokens(usage)) turn[model] = usage;
  }
  return turn;
};

const sumUsageTokenCounts = (breakdown: Record<string, RunTokenUsage>): RunTokenUsage =>
  Object.values(breakdown).reduce<RunTokenUsage>((sum, usage) => addUsageTokenCounts(sum, usage), { inputTokens: 0, outputTokens: 0 });

/**
 * The turn's aggregate usage: the result event's usage (kept for its context-window fields) with
 * every token count replaced by this turn's totals. Counts are set explicitly, including zeros, so
 * a session-cumulative value from `modelUsage` can never survive for a category this turn did not use.
 */
export const claudeTurnAggregateUsage = (
  resultUsage: RunTokenUsage | undefined,
  turnBreakdown: Record<string, RunTokenUsage>,
): RunTokenUsage => {
  const turn = sumUsageTokenCounts(turnBreakdown);
  const total = turn.inputTokens + turn.outputTokens;
  return {
    ...(resultUsage ?? { inputTokens: 0, outputTokens: 0 }),
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    cachedInputTokens: turn.cachedInputTokens ?? 0,
    cacheCreationInputTokens: turn.cacheCreationInputTokens ?? 0,
    reasoningTokens: turn.reasoningTokens ?? 0,
    totalTokens: total,
    totalProcessedTokens: total,
  };
};

/**
 * Splits one Claude turn's usage by the model that actually served it. A configured alias such as
 * `sonnet` resolves to a concrete model id, and Claude Code also runs helper models (titles,
 * summaries) that bill at their own rates. Streamed message usage is attributed to the message's
 * `model` (falling back to the known main model, then `init`), and the result event's `modelUsage`
 * replaces the running split with Claude Code's own per-model totals.
 */
export class ClaudeModelUsageBreakdown {
  private readonly byModel = new Map<string, RunTokenUsage>();
  /** Streamed main-loop usage since the most recent result in this query. */
  private readonly mainByModel = new Map<string, RunTokenUsage>();
  private sessionModel: string | undefined;
  private mainModel: string | undefined;

  constructor(private readonly configuredModel: string) {}

  apply(
    parsed: { model?: string; mainModel?: string; isSubagentUsage?: boolean; sessionModel?: string; modelBreakdown?: Record<string, RunTokenUsage> },
    appliedDelta: RunTokenUsage | undefined,
  ): void {
    if (parsed.sessionModel) this.sessionModel = parsed.sessionModel;
    if (parsed.mainModel) this.mainModel = parsed.mainModel;
    if (parsed.modelBreakdown) {
      this.byModel.clear();
      for (const [model, usage] of Object.entries(parsed.modelBreakdown)) this.byModel.set(model, usage);
      return;
    }
    if (!appliedDelta) return;
    const model = parsed.model ?? this.primaryModel();
    this.byModel.set(model, addUsageTokenCounts(this.byModel.get(model) ?? { inputTokens: 0, outputTokens: 0 }, appliedDelta));
    if (!parsed.isSubagentUsage) {
      this.mainByModel.set(model, addUsageTokenCounts(this.mainByModel.get(model) ?? { inputTokens: 0, outputTokens: 0 }, appliedDelta));
    }
  }

  snapshot(): Record<string, RunTokenUsage> | undefined {
    return this.byModel.size > 0 ? Object.fromEntries(this.byModel) : undefined;
  }

  /** A result ends one SDK turn; earlier query totals and ongoing helper work remain. */
  finishTurn(): void {
    this.mainByModel.clear();
  }

  /** Replace only this SDK turn's main usage, retaining earlier results and helper usage. */
  withMainUsage(mainUsage: RunTokenUsage): Record<string, RunTokenUsage> {
    const result = { ...this.snapshot() };
    const primary = this.primaryModel();
    const mainModels = new Set([...this.mainByModel.keys(), primary]);
    for (const [model, streamed] of this.mainByModel) {
      const retained = subtractUsageTokenCounts(result[model] ?? { inputTokens: 0, outputTokens: 0 }, streamed);
      if (hasUsageTokens(retained)) result[model] = retained;
      else delete result[model];
    }
    let remaining = mainUsage;
    for (const model of mainModels) {
      if (model === primary) continue;
      // Preserve measured attribution before a model switch, bounded by the final main
      // total. Assign the remainder to the actual latest main model, never the init alias.
      const rest = subtractUsageTokenCounts(remaining, this.mainByModel.get(model) ?? { inputTokens: 0, outputTokens: 0 });
      const contribution = subtractUsageTokenCounts(remaining, rest);
      remaining = rest;
      if (hasUsageTokens(contribution)) result[model] = addUsageTokenCounts(result[model] ?? { inputTokens: 0, outputTokens: 0 }, contribution);
    }
    if (hasUsageTokens(remaining)) result[primary] = addUsageTokenCounts(result[primary] ?? { inputTokens: 0, outputTokens: 0 }, remaining);
    return result;
  }

  /** The actual main assistant model, falling back to init/configuration before it answers. */
  primaryModel(): string {
    return this.mainModel ?? this.sessionModel ?? this.configuredModel;
  }
}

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

const normalizeClaudeCodeToolName = (name: string): string => {
  const normalized = name.trim().toLowerCase();
  if (normalized === "read") return "read_file";
  if (normalized === "write") return "write_file";
  if (normalized === "edit" || normalized === "multiedit") return "edit_file";
  if (normalized === "bash") return "run_shell";
  if (normalized === "glob" || normalized === "ls") return "list_files";
  if (normalized === "grep") return "search_repo";
  return normalized || "tool";
};

const isClaudeReadOnlyTool = (toolName: string): boolean =>
  new Set(["read_file", "list_files", "search_repo", "glob", "ls", "grep"]).has(normalizeClaudeCodeToolName(toolName));

/** Claude Code's tools that write files, as its permission rules name them. */
const CLAUDE_FILE_CHANGE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;

const isClaudeFileChangeTool = (toolName: string): boolean =>
  new Set(["write_file", "edit_file", "write", "edit", "multiedit", "notebookedit"]).has(
    normalizeClaudeCodeToolName(toolName),
  );

const isClaudeTodoWriteTool = (toolName: string): boolean => normalizeClaudeCodeToolName(toolName) === "todowrite";

const extractClaudeTodoPlanProgress = (input: unknown): RunPlanProgressPayload | null => {
  const record = isRecord(input) ? input : {};
  const todos = asArray(record.todos);
  if (!todos?.length) {
    return null;
  }
  const steps = todos
    .filter((todo): todo is Record<string, unknown> => isRecord(todo))
    .map((todo, index) => {
      const content = asString(todo.content)?.trim() ?? asString(todo.title)?.trim() ?? asString(todo.activeForm)?.trim() ?? "";
      return {
        title: content || `Step ${String(index + 1)}`,
        status: normalizeRunPlanStepStatus(todo.status),
      };
    });
  return normalizeRunPlanProgressPayload({ steps, source: "claude" }, "claude");
};

const isClaudeSubagentSpawnTool = (toolName: string): boolean => {
  const normalized = toolName.trim().toLowerCase();
  return normalized === "agent" || normalized === "task";
};

const readClaudeSubagentUsage = (value: unknown): RunSubagentInfo["usage"] | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const totalTokens = asOptionalFiniteNumber(value.total_tokens ?? value.totalTokens);
  const toolUses = asOptionalFiniteNumber(value.tool_uses ?? value.toolUses);
  const durationMs = asOptionalFiniteNumber(value.duration_ms ?? value.durationMs);
  if (totalTokens === undefined && toolUses === undefined && durationMs === undefined) {
    return undefined;
  }
  return {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(toolUses !== undefined ? { toolUses } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
};

// The final Agent tool result appends an "agentId: <id> (...)" trailer plus a
// <usage> block after the subagent's actual answer. Keep only the answer.
const stripClaudeAgentResultTrailer = (text: string): string =>
  text
    .replace(/agentId:\s*[\w-]+[^\n]*/g, "")
    .replace(/<usage>[\s\S]*?<\/usage>/g, "")
    .trim();

/**
 * Tracks subagents spawned through the Agent/Task tool across stream events.
 * The canonical subagent id is the Agent tool_use id: it links the spawn block,
 * `task_*` system events (`tool_use_id`), inner messages (`parent_tool_use_id`),
 * and the final tool_result.
 */
export class ClaudeSubagentTracker {
  private readonly byToolUseId = new Map<string, RunSubagentInfo>();
  private readonly taskIdToToolUseId = new Map<string, string>();
  /** Shells, monitors and MCP calls the CLI runs as tasks: task id to the tool call that started it. */
  private readonly otherTasks = new Map<string, string | undefined>();

  /** True for a `task_*` event of work that is not a subagent. Only `task_started` names the type, so it is remembered. */
  isOtherTask(event: Record<string, unknown>): boolean {
    const taskId = asString(event.task_id);
    if (!taskId) return false;
    const toolUseId = asString(event.tool_use_id);
    const taskType = asString(event.task_type);
    const spawned = toolUseId !== undefined && this.byToolUseId.has(toolUseId);
    if (taskType && !spawned && !/agent|workflow/i.test(taskType)) this.otherTasks.set(taskId, toolUseId);
    return this.otherTasks.has(taskId);
  }

  /** Tool calls behind tasks that are not subagents. Moving a finished one to the background does nothing. */
  listOtherTaskToolUseIds(): string[] {
    return [...this.otherTasks.values()].filter((id) => id !== undefined);
  }

  has(toolUseId: string): boolean {
    return this.byToolUseId.has(toolUseId);
  }

  get(toolUseId: string): RunSubagentInfo | undefined {
    return this.byToolUseId.get(toolUseId);
  }

  resolveToolUseId(candidate: { toolUseId?: string; taskId?: string }): string | undefined {
    if (candidate.toolUseId) {
      return candidate.toolUseId;
    }
    return candidate.taskId ? this.taskIdToToolUseId.get(candidate.taskId) : undefined;
  }

  listActive(): RunSubagentInfo[] {
    return [...this.byToolUseId.values()].filter((info) => !isTerminalRunSubagentStatus(info.status));
  }

  upsert(toolUseId: string, update: Partial<RunSubagentInfo> & { taskId?: string }): RunSubagentInfo {
    if (update.taskId) {
      this.taskIdToToolUseId.set(update.taskId, toolUseId);
    }
    const previous = this.byToolUseId.get(toolUseId);
    const next = mergeRunSubagentInfo(previous, {
      id: toolUseId,
      source: "claude-code",
      status: update.status ?? previous?.status ?? "pending",
      ...(update.name ? { name: update.name } : {}),
      ...(update.model ? { model: update.model } : {}),
      ...(update.description ? { description: update.description } : {}),
      ...(update.prompt ? { prompt: update.prompt } : {}),
      ...(update.summary ? { summary: update.summary } : {}),
      ...(update.activity ? { activity: update.activity } : {}),
      ...(update.lastToolName ? { lastToolName: update.lastToolName } : {}),
      ...(update.isBackground !== undefined ? { isBackground: update.isBackground } : {}),
      ...(update.usage ? { usage: update.usage } : {}),
      ...(update.startedAtMs !== undefined ? { startedAtMs: update.startedAtMs } : {}),
      ...(update.endedAtMs !== undefined ? { endedAtMs: update.endedAtMs } : {}),
    });
    this.byToolUseId.set(toolUseId, next);
    return next;
  }
}

const buildClaudeSubagentChunk = (subagent: RunSubagentInfo, metadata: Record<string, unknown> = {}): HarnessRunChunk =>
  buildRunSubagentChunk(subagent, metadata);

const buildPlanProgressChunk = (
  progress: RunPlanProgressPayload,
  metadata: Record<string, unknown>,
): HarnessRunChunk => ({
  type: "plan-progress",
  title: "Plan progress",
  value: formatRunPlanProgressContent(progress),
  metadata: {
    provider: "claude-code",
    planProgress: progress,
    streamId: "claude-plan-progress",
    replace: true,
    ...metadata,
  },
});

const claudePermissionDenied = (message: string): PermissionResult => ({
  behavior: "deny",
  message,
});

const claudePermissionAllowed = (input: Record<string, unknown>, updatedPermissions?: PermissionUpdate[]): PermissionResult => ({
  behavior: "allow",
  updatedInput: input,
  ...(updatedPermissions?.length ? { updatedPermissions } : {}),
});

const shouldApplyClaudeSessionPermissions = (decision: ShellApprovalDecision): boolean =>
  decision === "allow-for-run" || decision === "allow-always";

const readClaudeToolString = (input: Record<string, unknown>, keys: string[]): string | undefined => {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
};

const describeClaudeToolInput = (toolName: string, input: unknown): { value: string; metadata: Record<string, unknown> } => {
  const record = isRecord(input) ? input : {};
  const path = readClaudeToolString(record, ["file_path", "path", "notebook_path"]);
  const command = readClaudeToolString(record, ["command"]);
  const query = readClaudeToolString(record, ["pattern", "query"]);
  const metadata: Record<string, unknown> = {};
  if (path) metadata.path = path;
  if (command) metadata.command = command;
  if (query) metadata.query = query;

  if (toolName === "run_shell" && command) {
    return { value: command, metadata };
  }
  if (path) {
    return { value: path, metadata };
  }
  if (query) {
    return { value: query, metadata };
  }
  return { value: stringifyValue(input), metadata };
};

const readClaudeUserQuestion = (input: Record<string, unknown>): string =>
  (readClaudeToolString(input, ["question", "prompt", "message", "text"]) ?? stringifyValue(input)) || "Claude requested user input.";

const readClaudePlanProposal = (input: Record<string, unknown>): string =>
  (readClaudeToolString(input, ["plan", "content", "text", "message"]) ?? stringifyValue(input)) || "Claude proposed a plan.";

const normalizeClaudeQuestionOption = (value: unknown): { label: string; description?: string } | null => {
  if (typeof value === "string") {
    const label = value.trim();
    return label ? { label } : null;
  }
  if (!isRecord(value)) {
    return null;
  }
  const label = asString(value.label)?.trim() ?? asString(value.value)?.trim() ?? "";
  if (!label) {
    return null;
  }
  const description = asString(value.description)?.trim();
  return {
    label,
    ...(description ? { description } : {}),
  };
};

const normalizeClaudeUserInputQuestions = (input: Record<string, unknown>): RunUserInputQuestion[] => {
  const rawQuestions = asArray(input.questions);
  const candidates = rawQuestions && rawQuestions.length > 0 ? rawQuestions : [input];

  return candidates
    .map((candidate, index): RunUserInputQuestion | null => {
      const questionRecord = isRecord(candidate) ? candidate : {};
      const question =
        asString(questionRecord.question)?.trim() ??
        asString(questionRecord.prompt)?.trim() ??
        asString(questionRecord.message)?.trim() ??
        (typeof candidate === "string" ? candidate.trim() : "") ??
        "";
      if (!question) {
        return null;
      }
      const header = asString(questionRecord.header)?.trim() || `Question ${String(index + 1)}`;
      const options = (asArray(questionRecord.options) ?? [])
        .map(normalizeClaudeQuestionOption)
        .filter((option): option is { label: string; description?: string } => option !== null);
      return {
        // Claude Code currently looks answers up by full question text in some versions.
        id: question,
        header,
        question,
        options,
        multiSelect: questionRecord.multiSelect === true,
        allowCustomAnswer: options.length === 0 || questionRecord.allowCustomAnswer === true,
      };
    })
    .filter((question): question is RunUserInputQuestion => question !== null);
};

export const buildClaudeCanUseTool = (options: ClaudeTurnExecutionOptions): CanUseTool => async (toolName, input, callbackOptions) => {
  if (callbackOptions.signal.aborted || options.signal.aborted) {
    return claudePermissionDenied("Run cancelled.");
  }

  const normalizedToolName = normalizeClaudeCodeToolName(toolName);
  // Only tools actually exposed by our SDK server use host-side authorization. A tool on
  // another MCP server must not gain permission merely by copying a BuildWarden tool name.
  if (options.toolContext?.tools.some((definition) => definition.name.startsWith("buildwarden_")
    && toolName === `mcp__buildwarden__${definition.name}`)) {
    return claudePermissionAllowed(input);
  }
  if (normalizedToolName === "askuserquestion") {
    const question = readClaudeUserQuestion(input);
    if (options.requestUserInput) {
      const questions = normalizeClaudeUserInputQuestions(input);
      if (questions.length > 0) {
        try {
          const answers = await options.requestUserInput({
            requestId: callbackOptions.toolUseID,
            title: "Claude question",
            content: question,
            questions,
            metadata: {
              provider: "claude-code",
              toolName: "AskUserQuestion",
              callId: callbackOptions.toolUseID,
              rawToolInput: input,
            },
          });
          return {
            behavior: "allow",
            updatedInput: {
              ...input,
              answers,
            },
          } as PermissionResult;
        } catch (error) {
          return claudePermissionDenied(error instanceof Error ? error.message : "User input was cancelled.");
        }
      }
    }
    options.onChunk?.({
      type: "user-input-requested",
      title: "Claude question",
      value: question,
      metadata: {
        provider: "claude-code",
        requestKind: "user-input",
        requestStatus: "opened",
        toolName: "AskUserQuestion",
        callId: callbackOptions.toolUseID,
        rawToolInput: input,
      },
    });
    return claudePermissionDenied("BuildWarden recorded this question in the run timeline. Wait for the user to answer in a follow-up.");
  }

  if (normalizedToolName === "exitplanmode") {
    // A chat cannot approve a plan, so stopping here would only leave the user waiting.
    if (options.isChat) {
      return claudePermissionDenied("This is a BuildWarden chat: there is no plan approval. Do not propose a plan; answer the user directly with the tools you have.");
    }
    const plan = readClaudePlanProposal(input);
    options.onChunk?.({
      type: "plan-updated",
      title: "Proposed plan",
      value: plan,
      metadata: {
        provider: "claude-code",
        planKind: "proposal",
        toolName: "ExitPlanMode",
        callId: callbackOptions.toolUseID,
        rawToolInput: input,
      },
    });
    return {
      behavior: "deny",
      message: "BuildWarden captured the proposed plan for user review. Stop here and wait for a follow-up.",
      interrupt: true,
    };
  }

  if (normalizedToolName === "todowrite") {
    const progress = extractClaudeTodoPlanProgress(input);
    if (progress) {
      options.onChunk?.(
        buildPlanProgressChunk(progress, {
          toolName: "TodoWrite",
          callId: callbackOptions.toolUseID,
          rawToolInput: input,
        }),
      );
    }
    return claudePermissionAllowed(input);
  }

  if (isClaudeSubagentSpawnTool(toolName)) {
    // Spawning a subagent is safe in every mode: its inner tool calls still go
    // through this permission callback and the run's permission mode.
    return claudePermissionAllowed(input);
  }

  if (options.yoloMode === true) {
    return claudePermissionAllowed(input);
  }

  if (isClaudeReadOnlyTool(normalizedToolName)) {
    return claudePermissionAllowed(input);
  }

  if (normalizedToolName === "run_shell") {
    const command = readClaudeToolString(input, ["command"]);
    if (!command) {
      return claudePermissionDenied("BuildWarden could not determine the shell command to approve.");
    }
    if (!options.requestShellApproval) {
      return claudePermissionDenied("Shell command execution requires approval, which is not available in this session.");
    }
    const decision = await options.requestShellApproval(command);
    if (callbackOptions.signal.aborted || options.signal.aborted) return claudePermissionDenied("Run cancelled.");
    if (decision === "deny") return claudePermissionDenied("User denied shell command execution.");
    const suggestions = shouldApplyClaudeSessionPermissions(decision) ? callbackOptions.suggestions : undefined;
    return claudePermissionAllowed(input, suggestions);
  }

  if (isClaudeFileChangeTool(normalizedToolName)) {
    return options.inputMode === "code"
      ? claudePermissionAllowed(input, callbackOptions.suggestions)
      : claudePermissionDenied("BuildWarden only allows file edits in code mode.");
  }

  if (options.isChat && normalizedToolName !== "enterplanmode") {
    const approved = await requestOneTimeApproval(options.requestUserInput, {
      title: "Claude tool approval",
      details: `${toolName}\n${JSON.stringify(input)}`,
      metadata: { provider: "claude-code", toolName, callId: callbackOptions.toolUseID, rawToolInput: input },
    }, callbackOptions.signal);
    return approved && !options.signal.aborted
      ? claudePermissionAllowed(input)
      : claudePermissionDenied("The tool request was not approved.");
  }

  return options.inputMode === "code"
    ? claudePermissionAllowed(input, callbackOptions.suggestions)
    : claudePermissionDenied("BuildWarden only allows this tool in code mode.");
};

const extractTextFromMessage = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  if (!isRecord(value)) {
    return "";
  }
  const text = value.text ?? value.content ?? value.delta;
  if (typeof text === "string") {
    return text;
  }
  if (Array.isArray(value.content)) {
    return value.content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (isRecord(part) && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }
  return "";
};

const extractStreamEventDelta = (event: Record<string, unknown>): { text: string; isReasoning: boolean } | null => {
  const raw = isRecord(event.event) ? event.event : undefined;
  if (!raw) {
    return null;
  }
  const delta = isRecord(raw.delta) ? raw.delta : undefined;
  const text = asString(delta?.text) ?? asString(delta?.partial_json) ?? asString(raw.text);
  if (!text) {
    return null;
  }
  const deltaType = asString(delta?.type) ?? "";
  return {
    text,
    isReasoning: deltaType.includes("thinking") || deltaType.includes("reasoning"),
  };
};

const CLAUDE_TASK_EVENT_SUBTYPES = new Set(["task_started", "task_progress", "task_updated", "task_notification"]);

const parseClaudeTaskEvent = (
  event: Record<string, unknown>,
  subtype: string,
  tracker: ClaudeSubagentTracker,
): HarnessRunChunk[] => {
  // A background shell runs as a task too, but it is an ordinary tool call in the timeline.
  if (tracker.isOtherTask(event)) return [];
  const taskId = asString(event.task_id);
  const toolUseId = tracker.resolveToolUseId({ toolUseId: asString(event.tool_use_id), taskId });
  if (!toolUseId) {
    return [];
  }

  if (subtype === "task_started") {
    const info = tracker.upsert(toolUseId, {
      taskId,
      status: "running",
      name: asString(event.subagent_type),
      description: asString(event.description),
      prompt: asString(event.prompt),
      startedAtMs: Date.now(),
    });
    return [buildClaudeSubagentChunk(info)];
  }

  if (subtype === "task_progress") {
    const info = tracker.upsert(toolUseId, {
      taskId,
      status: "running",
      name: asString(event.subagent_type),
      activity: asString(event.description),
      lastToolName: asString(event.last_tool_name),
      usage: readClaudeSubagentUsage(event.usage),
    });
    return [buildClaudeSubagentChunk(info)];
  }

  if (subtype === "task_updated") {
    const patch = isRecord(event.patch) ? event.patch : {};
    const status = patch.status !== undefined ? normalizeRunSubagentStatus(patch.status) : undefined;
    const endedAtMs = asOptionalFiniteNumber(patch.end_time);
    const info = tracker.upsert(toolUseId, {
      taskId,
      ...(status ? { status } : {}),
      ...(endedAtMs !== undefined ? { endedAtMs } : {}),
    });
    return [buildClaudeSubagentChunk(info)];
  }

  // task_notification: terminal status with the subagent's final summary.
  const info = tracker.upsert(toolUseId, {
    taskId,
    status: normalizeRunSubagentStatus(event.status),
    summary: asString(event.summary),
    usage: readClaudeSubagentUsage(event.usage),
  });
  return [buildClaudeSubagentChunk(info)];
};

const stampClaudeSubagentChunks = (chunks: HarnessRunChunk[], subagentId: string): HarnessRunChunk[] =>
  chunks.map((chunk) => ({
    ...chunk,
    metadata: {
      ...chunk.metadata,
      subagentId,
      ...(typeof chunk.metadata?.streamId === "string" ? { streamId: `${chunk.metadata.streamId}:${subagentId}` } : {}),
    },
  }));

type ParsedClaudeStreamEvent = {
  assistantText: string;
  chunks: HarnessRunChunk[];
  usage?: RunTokenUsage;
  /** Concrete model that produced this message's usage. */
  model?: string;
  /** Actual top-level assistant model, also reported when a message has no usage. */
  mainModel?: string;
  isSubagentUsage?: boolean;
  /** Concrete model the session resolved its configured model (or alias) to, from the `init` event. */
  sessionModel?: string;
  /**
   * Claude Code's per-model totals from the result event. On a resumed session these are
   * cumulative for the whole session, not just this turn; see {@link claudeTurnModelUsage}.
   */
  modelBreakdown?: Record<string, RunTokenUsage>;
  /** The result event's own `usage`: this turn only, main model only. */
  resultTurnUsage?: RunTokenUsage;
  usageIsDelta?: boolean;
  usageIsContextSnapshot?: boolean;
  usageKey?: string;
  sessionId?: string;
};

const parseClaudeStreamDeltaEvent = (
  event: Record<string, unknown>,
  sessionId: string | undefined,
  parentToolUseId: string | undefined,
): ParsedClaudeStreamEvent => {
  const delta = extractStreamEventDelta(event);
  if (!delta) return { assistantText: "", chunks: [], sessionId };
  const deltaChunks: HarnessRunChunk[] = [{
    type: "message",
    title: delta.isReasoning ? "Reasoning" : "Agent output",
    value: delta.text,
    metadata: {
      assistantKind: delta.isReasoning ? "reasoning" : "assistant",
      streamId: delta.isReasoning ? "claude-reasoning" : "claude-assistant",
    },
  }];
  return parentToolUseId
    ? { assistantText: "", chunks: stampClaudeSubagentChunks(deltaChunks, parentToolUseId), sessionId }
    : { assistantText: delta.isReasoning ? "" : delta.text, chunks: deltaChunks, sessionId };
};

const parseClaudeSystemEvent = (
  event: Record<string, unknown>,
  sessionId: string | undefined,
  tracker?: ClaudeSubagentTracker,
): ParsedClaudeStreamEvent => {
  const subtype = typeof event.subtype === "string" ? event.subtype : "system";
  const chunks: HarnessRunChunk[] = tracker && CLAUDE_TASK_EVENT_SUBTYPES.has(subtype)
    ? parseClaudeTaskEvent(event, subtype, tracker)
    : [{ type: "status" as const, title: "Claude Code", value: subtype, metadata: { silent: true } }];
  const sessionModel = subtype === "init" ? readClaudeModelId(event.model) : undefined;
  if (subtype === "init") chunks.push(buildClaudeSessionCapabilitiesChunk(event));
  if (sessionModel) chunks.push(buildExecutedModelChunk(sessionModel));
  return { assistantText: "", chunks, sessionId, ...(sessionModel ? { sessionModel } : {}) };
};

/** The SDK server key for a project MCP server; the init event reports connection status under it. */
export const claudeExternalMcpServerKey = (name: string, index: number): string =>
  `external_${String(index + 1)}_${name.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").slice(0, 40) || "mcp"}`;

/** How long a turn may run before every required project MCP server has connected. */
export const CLAUDE_REQUIRED_MCP_TIMEOUT_MS = 15_000;
const CLAUDE_REQUIRED_MCP_POLL_MS = 500;

/**
 * Where the project's required MCP servers stand in a Claude Code status report. Claude Code
 * keeps going without a server that failed, so BuildWarden enforces "required" itself. Only
 * `connected` counts; `pending` is still undecided; anything else, or a server missing from the
 * report, has failed.
 */
export const claudeRequiredMcpState = (
  statuses: unknown,
  servers: readonly { name: string; required?: boolean }[] | undefined,
): { failed: string[]; pending: string[] } => {
  const reported = new Map((Array.isArray(statuses) ? statuses : []).flatMap((entry) => isRecord(entry) && typeof entry.name === "string"
    ? [[entry.name, typeof entry.status === "string" ? entry.status : "unknown"] as const] : []));
  const failed: string[] = [];
  const pending: string[] = [];
  (servers ?? []).forEach((server, index) => {
    if (server.required !== true) return;
    const status = reported.get(claudeExternalMcpServerKey(server.name, index));
    if (status === "connected") return;
    if (status === "pending") pending.push(server.name);
    else failed.push(`${server.name} (${status ?? "not registered"})`);
  });
  return { failed, pending };
};

const requiredMcpError = (failed: readonly string[]) =>
  new Error(`Required project MCP server${failed.length === 1 ? "" : "s"} could not connect: ${failed.join("; ")}.`);

/**
 * Polls Claude Code until every required server is connected. Rejects as soon as one fails or
 * disappears, and once the deadline passes with any still pending.
 */
export const waitForClaudeRequiredMcpServers = async (
  readStatus: () => Promise<unknown>,
  servers: readonly { name: string; required?: boolean }[] | undefined,
  options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<void> => {
  const deadline = Date.now() + (options.timeoutMs ?? CLAUDE_REQUIRED_MCP_TIMEOUT_MS);
  for (;;) {
    if (options.signal?.aborted) return;
    const state = claudeRequiredMcpState(await readStatus(), servers);
    if (state.failed.length > 0) throw requiredMcpError(state.failed);
    if (state.pending.length === 0) return;
    if (Date.now() >= deadline) {
      throw requiredMcpError(state.pending.map((name) => `${name} (still connecting after ${String(Math.round((options.timeoutMs ?? CLAUDE_REQUIRED_MCP_TIMEOUT_MS) / 1_000))} s)`));
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? CLAUDE_REQUIRED_MCP_POLL_MS));
  }
};

/** What the installed Claude Code reported at session start: its version, subagent tool, and MCP connections. */
export const buildClaudeSessionCapabilitiesChunk = (event: Record<string, unknown>): HarnessRunChunk => {
  const tools = Array.isArray(event.tools) ? event.tools.filter((entry): entry is string => typeof entry === "string") : [];
  const mcpServers = Array.isArray(event.mcp_servers)
    ? event.mcp_servers.flatMap((entry) => isRecord(entry) && typeof entry.name === "string" && typeof entry.status === "string"
      ? [{ name: entry.name, status: entry.status }] : [])
    : [];
  return {
    type: "status",
    title: "Claude session capabilities",
    value: "Session capabilities reported.",
    metadata: {
      silent: true,
      sessionCapabilities: {
        reportedAt: new Date().toISOString(),
        agentName: "Claude Code",
        ...(typeof event.claude_code_version === "string" ? { agentVersion: event.claude_code_version } : {}),
        ...(tools.length > 0 ? { nativeSubagents: tools.includes("Task") || tools.includes("Agent") } : {}),
        ...(mcpServers.length > 0 ? { mcpServers } : {}),
      },
    },
  };
};

const parseClaudeResultEvent = (
  event: Record<string, unknown>,
  sessionId: string | undefined,
): ParsedClaudeStreamEvent => {
  const resultText = extractTextFromMessage(event.result);
  const errors = Array.isArray(event.errors) ? event.errors.map(stringifyValue).filter(Boolean).join("\n") : "";
  const contextWindow = readClaudeContextWindow(event.modelUsage);
  const usage = readModelUsage(event.modelUsage, { includeContext: true, contextWindow }) ?? readUsage(event.usage, { includeContext: true, contextWindow });
  let chunks: HarnessRunChunk[] = [];
  if (errors) chunks = [{ type: "error", title: "Claude Code", value: errors, metadata: { provider: "claude-code" } }];
  if (resultText) chunks = [{ type: "message", title: "Agent output", value: resultText, metadata: { assistantKind: "final-summary" } }];
  const modelBreakdown = readClaudeModelBreakdown(event.modelUsage);
  const turnUsage = readUsage(event.usage);
  return {
    assistantText: resultText,
    chunks,
    usage,
    sessionId,
    ...(modelBreakdown ? { modelBreakdown } : {}),
    ...(hasUsageTokens(turnUsage) ? { resultTurnUsage: usageTokenCounts(turnUsage) } : {}),
  };
};

const parseClaudeProgressEvent = (
  event: Record<string, unknown>,
  type: "task_progress" | "task_notification",
  sessionId: string | undefined,
  tracker?: ClaudeSubagentTracker,
): ParsedClaudeStreamEvent => {
  const contextWindow = readClaudeContextWindow(event.modelUsage);
  const usage = readUsage(event.usage, { includeContext: true, contextWindow });
  return {
    assistantText: "",
    chunks: tracker ? parseClaudeTaskEvent(event, type, tracker) : [],
    usage: hasUsageTokens(usage) ? usage : undefined,
    usageIsContextSnapshot: true,
    sessionId,
  };
};

const parseClaudeSpecialStreamEvent = (
  event: Record<string, unknown>,
  type: string,
  sessionId: string | undefined,
  parentToolUseId: string | undefined,
  tracker?: ClaudeSubagentTracker,
): ParsedClaudeStreamEvent | null => {
  if (type === "stream_event") return parseClaudeStreamDeltaEvent(event, sessionId, parentToolUseId);
  if (type === "system") return parseClaudeSystemEvent(event, sessionId, tracker);
  if (type === "result") return parseClaudeResultEvent(event, sessionId);
  if (type === "task_progress" || type === "task_notification") {
    return parseClaudeProgressEvent(event, type, sessionId, tracker);
  }
  return null;
};

const parseClaudeToolUsePart = (
  part: Record<string, unknown>,
  tracker: ClaudeSubagentTracker | undefined,
  parentToolUseId: string | undefined,
): { assistantText: string; chunks: HarnessRunChunk[] } => {
  const rawName = typeof part.name === "string" ? part.name : "tool";
  const name = normalizeClaudeCodeToolName(rawName);
  if (tracker && !parentToolUseId && isClaudeSubagentSpawnTool(rawName) && typeof part.id === "string") {
    const input = isRecord(part.input) ? part.input : {};
    const info = tracker.upsert(part.id, {
      status: "pending",
      name: asString(input.subagent_type),
      description: asString(input.description),
      prompt: asString(input.prompt),
      ...(input.run_in_background !== undefined ? { isBackground: input.run_in_background === true } : {}),
    });
    return {
      assistantText: "",
      chunks: [buildClaudeSubagentChunk(info, { rawToolName: rawName, rawToolInput: part.input })],
    };
  }
  if (isClaudeTodoWriteTool(name)) {
    const progress = extractClaudeTodoPlanProgress(part.input);
    return {
      assistantText: "",
      chunks: progress
        ? [buildPlanProgressChunk(progress, {
            toolName: "TodoWrite",
            rawToolName: rawName,
            callId: typeof part.id === "string" ? part.id : undefined,
            rawToolInput: part.input,
          })]
        : [],
    };
  }
  const toolInput = describeClaudeToolInput(name, part.input);
  return {
    assistantText: "",
    chunks: [{
      type: "tool-call",
      title: `Tool call: ${name}`,
      value: toolInput.value || name,
      metadata: {
        toolName: name,
        callId: typeof part.id === "string" ? part.id : undefined,
        rawToolName: rawName,
        provider: "claude-code",
        ...toolInput.metadata,
        ...toolPresentation(rawName, part.input),
      },
    }],
  };
};

const parseClaudeToolResultPart = (
  part: Record<string, unknown>,
  tracker: ClaudeSubagentTracker | undefined,
  parentToolUseId: string | undefined,
): { assistantText: string; chunks: HarnessRunChunk[] } => {
  const toolUseId = typeof part.tool_use_id === "string" ? part.tool_use_id : undefined;
  const background = tracker && !parentToolUseId && toolUseId ? tracker.get(toolUseId) : undefined;
  if (tracker && toolUseId && background?.isBackground === true && part.is_error !== true) {
    // A background subagent's tool result only confirms its launch; it keeps running until its
    // task_notification arrives (which may already have, for a very short task).
    const info = isTerminalRunSubagentStatus(background.status)
      ? background
      : tracker.upsert(toolUseId, { status: "running", activity: "Running in the background" });
    return { assistantText: "", chunks: [buildClaudeSubagentChunk(info)] };
  }
  if (tracker && !parentToolUseId && toolUseId && tracker.has(toolUseId)) {
    const resultText = extractTextFromMessage({ content: part.content ?? part.text ?? part.result });
    const summary = stripClaudeAgentResultTrailer(resultText || stringifyValue(part.content ?? part.text ?? part.result));
    const info = tracker.upsert(toolUseId, {
      status: part.is_error === true ? "failed" : "completed",
      ...(summary ? { summary } : {}),
      endedAtMs: Date.now(),
    });
    return { assistantText: "", chunks: [buildClaudeSubagentChunk(info)] };
  }
  const presentation = presentToolResult(part.content ?? part.text ?? part.result);
  const result = presentation.text;
  return {
    assistantText: "",
    chunks: [{
      type: "tool-result",
      title: "Tool result",
      value: result || "(no tool result content)",
      metadata: {
        callId: toolUseId,
        ok: part.is_error !== true,
        ...(presentation.images.length ? { toolResultImages: presentation.images } : {}),
        provider: "claude-code",
      },
    }],
  };
};

const parseClaudeContentPart = (
  part: unknown,
  tracker: ClaudeSubagentTracker | undefined,
  parentToolUseId: string | undefined,
): { assistantText: string; chunks: HarnessRunChunk[] } => {
  if (typeof part === "string") return { assistantText: part, chunks: [] };
  if (!isRecord(part)) return { assistantText: "", chunks: [] };

  const partType = String(part.type ?? "");
  if (partType === "text" || typeof part.text === "string") {
    const text = typeof part.text === "string" ? part.text : extractTextFromMessage(part);
    return { assistantText: text, chunks: [] };
  }
  if (partType === "thinking" || partType === "reasoning" || partType === "redacted_thinking") {
    const thinking = stringifyValue(part.thinking ?? part.text ?? part.content ?? part.summary);
    return {
      assistantText: "",
      chunks: thinking
        ? [{ type: "message", title: "Reasoning", value: thinking, metadata: { assistantKind: "reasoning" } }]
        : [],
    };
  }
  if (partType === "tool_use") {
    return parseClaudeToolUsePart(part, tracker, parentToolUseId);
  }
  if (partType !== "tool_result" && partType !== "mcp_tool_result") return { assistantText: "", chunks: [] };
  return parseClaudeToolResultPart(part, tracker, parentToolUseId);
};

export const parseClaudeCodeStreamEvent = (
  event: unknown,
  tracker?: ClaudeSubagentTracker,
): ParsedClaudeStreamEvent => {
  if (!isRecord(event)) {
    return { assistantText: "", chunks: [] };
  }

  const chunks: HarnessRunChunk[] = [];
  const type = String(event.type ?? "");
  const sessionId = typeof event.session_id === "string" ? event.session_id : undefined;
  // Messages emitted from inside a subagent carry the spawning Agent tool_use id.
  const parentToolUseId = asString(event.parent_tool_use_id);
  const specialEvent = parseClaudeSpecialStreamEvent(event, type, sessionId, parentToolUseId, tracker);
  if (specialEvent) return specialEvent;

  const message = event.message ?? event;
  if (!isRecord(message)) {
    return { assistantText: "", chunks: [], sessionId };
  }
  const rawMessageUsage = readUsage(message.usage);
  const messageUsage = hasUsageTokens(rawMessageUsage) ? rawMessageUsage : undefined;
  const messageUsageKey = messageUsage ? readClaudeUsageKey(event, message) : undefined;
  const messageModel = messageUsage ? readClaudeModelId(message.model) : undefined;
  // The model that wrote this message. The init event names the model the session was asked for;
  // a fallback during the turn, such as an organization not allowing that model, shows only here.
  const servingModel = type === "assistant" && !parentToolUseId ? readClaudeModelId(message.model) : undefined;

  const content = Array.isArray(message.content) ? message.content : [message];
  const assistantParts: string[] = [];

  for (const part of content) {
    const parsedPart = parseClaudeContentPart(part, tracker, parentToolUseId);
    if (parsedPart.assistantText) assistantParts.push(parsedPart.assistantText);
    chunks.push(...parsedPart.chunks);
  }

  const assistantText = assistantParts.join("").trim();
  if (assistantText) {
    chunks.push({
      type: "message",
      title: "Agent output",
      value: assistantText,
      metadata: { assistantKind: "assistant" },
    });
  }

  if (parentToolUseId) {
    // Subagent-internal activity: group it under the owning subagent and keep
    // its text out of the parent transcript and run summary.
    return {
      assistantText: "",
      chunks: stampClaudeSubagentChunks(chunks, parentToolUseId),
      usage: messageUsage,
      usageIsDelta: Boolean(messageUsage),
      usageKey: messageUsageKey,
      isSubagentUsage: true,
      ...(messageModel ? { model: messageModel } : {}),
      sessionId,
    };
  }

  if (servingModel) chunks.push(buildExecutedModelChunk(servingModel));
  return {
    assistantText,
    chunks,
    usage: messageUsage,
    usageIsDelta: Boolean(messageUsage),
    usageKey: messageUsageKey,
    ...(servingModel ? { mainModel: servingModel } : {}),
    ...(messageModel ? { model: messageModel } : {}),
    sessionId,
  };
};

const CLAUDE_RESUME_DIALOG_KIND = "resume_return";
const CLAUDE_RESUME_ACTION_QUESTION_ID = "claudeResumeAction";

export const buildClaudeResumeDialogHandler = (
  options: Pick<ClaudeTurnExecutionOptions, "requestUserInput" | "signal">,
): OnUserDialog => async (request, callbackOptions) => {
  if (request.dialogKind !== CLAUDE_RESUME_DIALOG_KIND) {
    return { behavior: "cancelled" };
  }
  if (callbackOptions.signal.aborted || options.signal.aborted) {
    return { behavior: "cancelled" };
  }
  // Standalone chats do not yet have an interactive user-input bridge. Prefer
  // the safe compact path instead of silently resuming an oversized session.
  if (!options.requestUserInput) {
    return { behavior: "completed", result: { action: "compact" } };
  }

  const sessionAgeMinutes = asOptionalFiniteNumber(request.payload.sessionAgeMinutes ?? request.payload.session_age_minutes);
  const estimatedTokens = asOptionalFiniteNumber(request.payload.estimatedTokens ?? request.payload.estimated_tokens);
  const detail = [
    sessionAgeMinutes !== undefined ? `${String(Math.round(sessionAgeMinutes))} minutes old` : null,
    estimatedTokens !== undefined ? `about ${new Intl.NumberFormat("en-US").format(Math.round(estimatedTokens))} tokens` : null,
  ].filter((value): value is string => Boolean(value)).join(" and ");
  const answers = await options.requestUserInput({
    requestId: callbackOptions.requestId,
    title: "Resume Claude session",
    content: detail
      ? `This Claude session is ${detail}. Compacting first lowers the risk of a failed or degraded resume.`
      : "This Claude session is large or old enough that compacting before resume is safer.",
    questions: [{
      id: CLAUDE_RESUME_ACTION_QUESTION_ID,
      header: "Resume",
      question: "How should BuildWarden resume this Claude session?",
      options: [
        { label: "Compact and continue", description: "Summarize older context before resuming." },
        { label: "Keep full history", description: "Resume without compacting this time." },
        { label: "Don't ask again", description: "Keep full history and disable this resume prompt for Claude." },
      ],
      multiSelect: false,
      allowCustomAnswer: false,
    }],
    metadata: {
      provider: "claude-code",
      dialogKind: CLAUDE_RESUME_DIALOG_KIND,
      payload: request.payload,
    },
  });
  if (callbackOptions.signal.aborted || options.signal.aborted) {
    return { behavior: "cancelled" };
  }
  const selected = answers[CLAUDE_RESUME_ACTION_QUESTION_ID];
  const label = Array.isArray(selected) ? selected[0] : selected;
  const action = label === "Compact and continue" ? "compact" : label === "Don't ask again" ? "never" : "continue";
  return { behavior: "completed", result: { action } };
};

const buildClaudeTurnSdkOptions = (
  options: ClaudeTurnExecutionOptions,
  abortController: AbortController,
): ClaudeAgentOptions => {
  const { binaryPath, launchArgs, autoCompactWindow } = resolveClaudeCodeConfig(options.config);
  // Plan mode makes Claude ask to leave it before any change, which a chat cannot approve. A chat
  // still cannot edit files. In default mode an allow rule from the user's Claude settings would
  // approve an edit before canUseTool sees it, so the edit tools are removed outright. So is
  // EnterPlanMode: a chat that entered plan mode could never leave it.
  let permissionMode: ClaudeAgentOptions["permissionMode"] = options.isChat ? "default" : "plan";
  if (options.inputMode === "code") permissionMode = "acceptEdits";
  if (options.yoloMode === true) permissionMode = "bypassPermissions";
  const disallowedTools = permissionMode === "default" ? [...CLAUDE_FILE_CHANGE_TOOLS, "EnterPlanMode"] : undefined;
  const effort = resolveClaudeCodeEffort(options.providerOptions);
  const settings = resolveClaudeCodeSettings(options.providerOptions, autoCompactWindow);
  const systemPromptAppend = buildClaudeSystemPromptAppend(options);
  const sdkOptions: ClaudeAgentOptions = {
    cwd: options.cwd,
    pathToClaudeCodeExecutable: binaryPath,
    ...claudeCodeSpawnOptions(binaryPath),
    model: normalizeClaudeCodeModelId(options.modelId || CLAUDE_DEFAULT_MODEL),
    ...(effort ? { effort: effort as ClaudeAgentOptions["effort"] } : {}),
    ...(settings ? { settings } : {}),
    permissionMode,
    ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    ...(disallowedTools ? { disallowedTools } : {}),
    ...(options.previousSessionId ? { resume: options.previousSessionId } : {}),
    ...(options.previousSessionId
      ? {
          onUserDialog: buildClaudeResumeDialogHandler(options),
          supportedDialogKinds: [CLAUDE_RESUME_DIALOG_KIND],
        }
      : {}),
    abortController,
    canUseTool: buildClaudeCanUseTool(options),
    ...(systemPromptAppend !== undefined ? { systemPrompt: { type: "preset" as const, preset: "claude_code" as const, append: systemPromptAppend } } : {}),
    env: buildClaudeProcessEnv(options.networkProxy),
    ...launchArgsToSdkOptions(launchArgs),
  };
  const orchestrationMcpServer = options.toolContext
    ? buildClaudeOrchestrationMcpServer(options.toolContext)
    : null;
  const externalMcpServers = Object.fromEntries(
    (options.mcpServers ?? []).map((server, index) => [
      claudeExternalMcpServerKey(server.name, index),
      {
        type: "http" as const,
        url: server.url,
        ...(server.headers ? { headers: server.headers } : {}),
      },
    ]),
  );
  if (Object.keys(externalMcpServers).length > 0) {
    sdkOptions.mcpServers = externalMcpServers;
  }
  if (orchestrationMcpServer) {
    sdkOptions.mcpServers = { ...sdkOptions.mcpServers, buildwarden: orchestrationMcpServer };
  }
  return sdkOptions;
};

/**
 * Executes a Claude SDK turn, streaming activity and tracking resumable session usage.
 * Request/event diagnostics are opt-in and best-effort. Cancellation returns the
 * available output; SDK failures and timeouts reject, with query resources cleaned up.
 */
async function executeClaudeTurn(options: ClaudeTurnExecutionOptions): Promise<ClaudeTurnExecutionResult> {
  const { autoCompactWindow } = resolveClaudeCodeConfig(options.config);
  const devLogger = createDevLogger({
    logDirPath: options.devLogging?.logDirPath,
    runId: options.runId,
    modelId: options.modelId || CLAUDE_DEFAULT_MODEL,
    sessionType: options.isChat ? "chat" : "run",
  });
  let assistantText = "";
  let latestAssistantText = "";
  let sessionId: string | null = null;
  let compactionPolicy = createClaudeCompactionPolicy(autoCompactWindow);
  const compactionWatch = new ClaudeCompactionWatch();
  // Usage as Claude Code reported it, with the model's own window. Updates merge into this one;
  // `usage` is what BuildWarden shows, measured against the compaction window.
  let providerUsage: RunTokenUsage = { inputTokens: 0, outputTokens: 0 };
  let usage: RunTokenUsage = applyClaudeCompactionPolicy(providerUsage, compactionPolicy);
  const reportUsage = () => {
    options.onChunk?.({
      type: "status",
      title: "Claude usage",
      value: "Usage updated.",
      metadata: {
        silent: true,
        usageTotals: usage,
      },
    });
  };
  const previousDeltaUsageByKey = new Map<string, RunTokenUsage>();
  const subagentTracker = new ClaudeSubagentTracker();

  const abortController = new AbortController();
  let timedOut = false;
  let requiredMcpCheck: Promise<void> | null = null;
  let requiredMcpFailure: Error | null = null;
  const startTurnTimeout = (ms: number) => setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, ms);
  let timeout = startTurnTimeout(TURN_TIMEOUT_MS);
  const abort = () => abortController.abort();
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abortController.abort();
  let steerDrainTimer: ReturnType<typeof setTimeout> | undefined;
  let backgroundWaitTimer: ReturnType<typeof setTimeout> | undefined;
  /** The latest result is in and the CLI has not started another reply since. */
  let turnIdle = false;
  /** Set while the finished turn keeps the session open for background subagents. */
  let waitingForBackground = false;
  let backgroundWaitExpired = false;
  let unfinishedBackgroundWork: string[] = [];
  let awaitingFollowOn = false;
  /**
   * Live background agent tasks, from the CLI's `background_tasks_changed` level signal. Null until
   * the CLI sends one (older CLIs never do); the subagent tracker stands in until then.
   */
  let liveBackgroundAgents: Set<string> | null = null;
  const backgroundWork = new ClaudeBackgroundWork();

  const sdkOptions = buildClaudeTurnSdkOptions(options, abortController);
  const shims = new ClaudeCodeShims();
  let claudeQuery: ReturnType<typeof query> | undefined;
  const modelUsageBreakdown = new ClaudeModelUsageBreakdown(sdkOptions.model ?? CLAUDE_DEFAULT_MODEL);
  let resumedSession = false;
  let effectiveSessionBaseline = options.previousSessionModelUsage;
  let sessionModelUsage: Record<string, RunTokenUsage> | undefined;
  let measuredUsageCheckpoint: {
    cumulative: Record<string, RunTokenUsage>;
    counted: Record<string, RunTokenUsage>;
  } | undefined;
  let reportedExecutedModel: string | undefined;
  // Without a result event (e.g. cancelled), a resumed session keeps the last known baseline.
  const carriedSessionModelUsage = (): Pick<ClaudeTurnExecutionResult, "sessionModelUsage"> => {
    const value = sessionModelUsage ?? (resumedSession ? effectiveSessionBaseline : undefined);
    return value ? { sessionModelUsage: value } : {};
  };
  try {
    devLogger.log("sdk.request", {
      prompt: options.prompt,
      cwd: options.cwd,
      modelId: sdkOptions.model,
      resume: sdkOptions.resume,
      permissionMode: sdkOptions.permissionMode,
    });
    const logSdkStderr = (data: string) => devLogger.log("sdk.stderr", data);
    claudeQuery = query({
      prompt: buildClaudeSdkPrompt(options),
      options: {
        ...sdkOptions,
        // A Windows npm shim is started by claudeCodeSpawnOptions, which must forward stderr itself.
        ...claudeCodeSpawnOptions(sdkOptions.pathToClaudeCodeExecutable ?? "", logSdkStderr, shims),
        stderr: logSdkStderr,
      },
    });
    const steering = options.steering;
    const activeQuery = claudeQuery;
    const requiresMcp = (options.mcpServers ?? []).some((server) => server.required === true);
    steering?.setBackgroundMover(async () => {
      const foreground = subagentTracker.listActive().filter((info) => info.isBackground !== true);
      await Promise.all(foreground.map(async (info) => {
        // A moved subagent keeps running past its tool result, like one started in the background.
        if (await activeQuery.backgroundTasks(info.id).catch(() => false)) subagentTracker.upsert(info.id, { isBackground: true });
      }));
      await Promise.all(subagentTracker.listOtherTaskToolUseIds().map((id) => activeQuery.backgroundTasks(id).catch(() => false)));
    });
    const runningBackgroundAgents = () => liveBackgroundAgents
      ? liveBackgroundAgents.size
      : subagentTracker.listActive().filter((info) => info.isBackground === true).length;
    /**
     * Decides what the turn does once its result is in. The input stays open for steering until
     * nothing steered is left unanswered (older CLIs do not stamp replies, so a quiet CLI after its
     * result also ends the turn). Closing it ends the CLI and every background subagent with it,
     * so the turn also stays open while background subagents work, up to a limit, and briefly
     * after, for the model to answer what they found.
     */
    const settleIdleTurn = () => {
      if (!steering?.isOpen) return;
      const running = backgroundWaitExpired ? 0 : runningBackgroundAgents();
      if (waitingForBackground && running === 0) {
        waitingForBackground = false;
        // Completion can arrive while the parent is already answering. Retire the old
        // deadline then too, and only await a follow-up if no parent reply has started.
        awaitingFollowOn = turnIdle && !backgroundWaitExpired;
        clearTimeout(backgroundWaitTimer);
      }
      if (!turnIdle) return;
      const action = claudeIdleTurnAction({
        runningBackgroundSubagents: running,
        unansweredSteers: steering.hasUnansweredSteers,
        awaitingFollowOn,
      });
      if (action === "wait-for-subagents") {
        if (waitingForBackground) return;
        waitingForBackground = true;
        options.onChunk?.({
          type: "status",
          title: "Claude Code",
          value: `Waiting for ${String(running)} required background task${running === 1 ? "" : "s"} to finish.`,
        });
        // The wait has its own limit, so the turn timeout starts over behind it.
        clearTimeout(timeout);
        timeout = startTurnTimeout(CLAUDE_BACKGROUND_WAIT_MAX_MS + TURN_TIMEOUT_MS);
        backgroundWaitTimer = setTimeout(() => {
          unfinishedBackgroundWork = liveBackgroundAgents ? [...liveBackgroundAgents] : subagentTracker.listActive().map((task) => task.id);
          backgroundWaitExpired = true;
          options.onChunk?.({
            type: "status",
            title: "Claude Code",
            value: "Stopped waiting for required background work; unfinished tasks end with this turn.",
          });
          steering.close();
        }, CLAUDE_BACKGROUND_WAIT_MAX_MS);
        return;
      }
      if (action === "await-follow-on") {
        steerDrainTimer = setTimeout(() => steering.close(), CLAUDE_BACKGROUND_FOLLOW_ON_GRACE_MS);
        return;
      }
      if (action === "drain-steers") {
        steerDrainTimer = setTimeout(() => steering.close(), CLAUDE_STEER_DRAIN_GRACE_MS);
        return;
      }
      steering.close();
    };
    for await (const event of claudeQuery) {
      devLogger.log("sdk.event", event);
      if (steering) {
        clearTimeout(steerDrainTimer);
        if (event.type === "assistant") {
          steering.markAnswered(event.user_message_uuid);
          // A subagent streams its messages while the turn waits for it; only the model's own
          // reply means another response started.
          if (!event.parent_tool_use_id) {
            turnIdle = false;
            awaitingFollowOn = false;
          }
        }
        if (event.type === "result") turnIdle = true;
      }
      const backgroundTasks = backgroundWork.update(event);
      if (backgroundTasks) liveBackgroundAgents = backgroundTasks;
      const rawEvent = event as unknown as Record<string, unknown>;
      const failedResult = rawEvent.type === "result" && (rawEvent.is_error === true || (typeof rawEvent.subtype === "string" && rawEvent.subtype !== "success"));
      if (rawEvent.type === "system" && rawEvent.subtype === "init" && typeof activeQuery.getContextUsage === "function") {
        // Claude Code knows where it compacts; the configured window only estimates it.
        void activeQuery.getContextUsage({ detail: "summary" }).then((report) => {
          compactionPolicy = withReportedClaudeContextUsage(compactionPolicy, report);
          usage = applyClaudeCompactionPolicy(providerUsage, compactionPolicy);
          if (hasUsageTokens(usage)) reportUsage();
        }, () => undefined);
      }
      const compactionWarning = compactionWatch.observe(rawEvent, claudeCompactionThreshold(compactionPolicy, providerUsage.maxTokens));
      if (compactionWarning) options.onChunk?.({ type: "status", title: "Context nearly full", value: compactionWarning });
      if (requiresMcp && !requiredMcpCheck && rawEvent.type === "system" && rawEvent.subtype === "init") {
        const state = claudeRequiredMcpState(rawEvent.mcp_servers, options.mcpServers);
        if (state.failed.length > 0) throw requiredMcpError(state.failed);
        // Claude Code works on while servers connect, so a pending one is followed until it
        // settles. A failure stops the turn instead of letting it go on without the server.
        requiredMcpCheck = state.pending.length === 0 ? Promise.resolve() : waitForClaudeRequiredMcpServers(
          () => activeQuery.mcpServerStatus(), options.mcpServers, { signal: abortController.signal },
        ).catch((error: unknown) => {
          requiredMcpFailure = error instanceof Error ? error : new Error(String(error));
          abortController.abort();
        });
      }
      let parsed = parseClaudeCodeStreamEvent(event, subagentTracker);
      const hasMeasuredSessionUsage = Boolean(parsed.modelBreakdown);
      if (rawEvent.type === "result" && !hasUsageTokens(parsed.usage)) {
        // Results may carry empty usage placeholders rather than measured totals.
        parsed = { ...parsed, usage: undefined, modelBreakdown: undefined };
      }
      if (parsed.sessionId && parsed.sessionId !== sessionId) {
        sessionId = parsed.sessionId;
        steering?.setSessionId(parsed.sessionId);
        // Only a session that kept its id carries the previous turn's cumulative totals.
        resumedSession = Boolean(options.previousSessionId) && parsed.sessionId === options.previousSessionId;
        effectiveSessionBaseline = resumedSession ? options.previousSessionModelUsage : undefined;
        measuredUsageCheckpoint = undefined;
        options.onChunk?.({
          type: "status",
          title: "Claude session",
          value: options.previousSessionId ? "Claude Code session resumed." : "Claude Code session ready.",
          metadata: {
            silent: true,
            providerSessionRuntime: {
              cwd: options.cwd,
              modelId: options.modelId || CLAUDE_DEFAULT_MODEL,
              runtimeMode: options.inputMode,
              status: "running",
              resumeCursor: {
                resume: parsed.sessionId,
                sessionId: parsed.sessionId,
              },
              runtimePayload: {
                previousResponseId: parsed.sessionId,
                sessionType: options.isChat ? "chat" : "run",
                ...(resumedSession && effectiveSessionBaseline
                  ? { sessionModelUsage: effectiveSessionBaseline }
                  : {}),
              },
            },
          },
        });
      }
      if (parsed.modelBreakdown) {
        if (resumedSession && effectiveSessionBaseline && claudeUsageCountersReset(parsed.modelBreakdown, effectiveSessionBaseline)) {
          // A known reset establishes a zero baseline, not an unknown legacy baseline.
          // Keep it for every later result, even when counters outgrow the old totals.
          effectiveSessionBaseline = {};
        }
        // Convert the result's session-cumulative totals into this turn's usage before merging.
        sessionModelUsage = parsed.modelBreakdown;
        const legacyResume = resumedSession && !effectiveSessionBaseline;
        const checkpoint = legacyResume ? measuredUsageCheckpoint : undefined;
        let turnBreakdown = claudeTurnModelUsage({
          cumulative: parsed.modelBreakdown,
          resumed: resumedSession,
          previous: checkpoint?.cumulative ?? effectiveSessionBaseline,
          resultTurnUsage: parsed.resultTurnUsage,
          sessionModel: modelUsageBreakdown.primaryModel(),
        });
        if (checkpoint) {
          // A later measurement reports progress since the legacy session's latest measured
          // checkpoint. Add that progress to the query usage already counted there.
          const accumulated = { ...checkpoint.counted };
          for (const [model, delta] of Object.entries(turnBreakdown)) {
            accumulated[model] = addUsageTokenCounts(accumulated[model] ?? { inputTokens: 0, outputTokens: 0 }, delta);
          }
          turnBreakdown = accumulated;
        } else if (legacyResume) {
          // The first measurement cannot reveal unknown history. Preserve observed query
          // usage and reconcile only this result's own main-loop total when available.
          turnBreakdown = parsed.resultTurnUsage
            ? modelUsageBreakdown.withMainUsage(parsed.resultTurnUsage)
            : modelUsageBreakdown.snapshot() ?? {};
        }
        parsed = {
          ...parsed,
          modelBreakdown: turnBreakdown,
          usage: claudeTurnAggregateUsage(parsed.usage, turnBreakdown),
        };
      } else if (parsed.resultTurnUsage) {
        // The fallback covers the main model only. Retain measured helper-model usage
        // and replace the main contribution, then reconcile the aggregate.
        const turnBreakdown = modelUsageBreakdown.withMainUsage(parsed.resultTurnUsage);
        parsed = { ...parsed, modelBreakdown: turnBreakdown, usage: claudeTurnAggregateUsage(parsed.usage, turnBreakdown) };
      }
      const usageUpdate = mergeClaudeUsageUpdate(providerUsage, previousDeltaUsageByKey, parsed);
      modelUsageBreakdown.apply(parsed, usageUpdate.appliedDelta);
      if (hasMeasuredSessionUsage && sessionModelUsage) {
        measuredUsageCheckpoint = { cumulative: sessionModelUsage, counted: modelUsageBreakdown.snapshot() ?? {} };
      }
      if (rawEvent.type === "result") modelUsageBreakdown.finishTurn();
      if (usageUpdate.changed) {
        const modelBreakdown = modelUsageBreakdown.snapshot();
        providerUsage = {
          ...usageUpdate.usage,
          ...(modelBreakdown ? { modelBreakdown } : {}),
        };
        usage = applyClaudeCompactionPolicy(providerUsage, compactionPolicy);
        reportUsage();
      }
      if (parsed.assistantText && !failedResult) {
        assistantText += parsed.assistantText;
        latestAssistantText = parsed.assistantText;
      }
      for (const chunk of parsed.chunks) {
        if (chunk.metadata?.assistantKind === "final-summary" && failedResult) {
          options.onChunk?.({ type: "error", title: "Claude failed-turn output", value: chunk.value });
          continue;
        }
        if (chunk.metadata?.assistantKind === "final-summary" && assistantText.trim()) {
          continue;
        }
        // Every assistant message names its model; only a change is worth reporting.
        const executedModel = chunk.metadata?.executedModel;
        if (typeof executedModel === "string") {
          if (executedModel === reportedExecutedModel) continue;
          reportedExecutedModel = executedModel;
        }
        options.onChunk?.(chunk);
      }
      if (rawEvent.type === "result" && !hasMeasuredSessionUsage && (!resumedSession || effectiveSessionBaseline || measuredUsageCheckpoint)) {
        // The supported CLI can restore cumulative totals on resume (see the 2.1.302
        // fixture). Results without model totals must not leave counted query usage
        // out of the saved baseline. Do not invent history for legacy sessions.
        // Legacy sessions can acquire a measured checkpoint during this query. Only
        // usage counted after that checkpoint is new to its cumulative totals.
        const checkpoint = resumedSession && !effectiveSessionBaseline ? measuredUsageCheckpoint : undefined;
        const baseline = checkpoint?.cumulative ?? (resumedSession ? effectiveSessionBaseline : undefined);
        const counted = modelUsageBreakdown.snapshot();
        if (counted) {
          sessionModelUsage = { ...baseline };
          for (const [model, tokens] of Object.entries(counted)) {
            const delta = checkpoint ? subtractUsageTokenCounts(tokens, checkpoint.counted[model] ?? { inputTokens: 0, outputTokens: 0 }) : tokens;
            if (hasUsageTokens(delta)) sessionModelUsage[model] = addUsageTokenCounts(baseline?.[model] ?? { inputTokens: 0, outputTokens: 0 }, delta);
          }
        }
      }
      if (failedResult) {
        const errors = Array.isArray(rawEvent.errors) ? rawEvent.errors.map(String).join("; ") : "";
        options.onChunk?.({ type: "status", title: "Claude session", value: "Failed turn accounting saved.", metadata: {
          silent: true, failedTurnAccounting: true, providerSessionRuntime: { cwd: options.cwd, modelId: options.modelId || CLAUDE_DEFAULT_MODEL,
            runtimeMode: options.inputMode, status: "ready", resumeCursor: { resume: sessionId, sessionId },
            runtimePayload: { previousResponseId: sessionId, sessionType: options.isChat ? "chat" : "run", ...carriedSessionModelUsage() } },
        } });
        const unfinished = liveBackgroundAgents ? [...liveBackgroundAgents] : subagentTracker.listActive().map((task) => task.id);
        if (unfinished.length) options.onChunk?.({ type: "error", title: "Unfinished background work", value: unfinished.join(", ") });
        throw new Error(`Claude Code turn did not complete (${String(rawEvent.subtype ?? "error")}): ${errors || "The provider ended the turn without a successful result."}${unfinished.length ? ` Unfinished background work stopped: ${unfinished.join(", ")}.` : ""}`);
      }
      settleIdleTurn();
    }
    // A turn that finished before a required server settled still depends on how it settles.
    await requiredMcpCheck;
    if (requiredMcpFailure) throw requiredMcpFailure;
    if (backgroundWaitExpired) {
      throw new Error(`Required background work timed out; this result is incomplete. Unfinished tasks: ${unfinishedBackgroundWork.join(", ") || "unknown"}.`);
    }
  } catch (error) {
    devLogger.log(options.signal.aborted ? "sdk.cancelled" : "sdk.error", {
      message: timedOut ? "Claude Code request timed out." : error instanceof Error ? error.message : String(error),
    });
    if (requiredMcpFailure) throw requiredMcpFailure;
    if (timedOut) {
      throw new Error("Claude Code request timed out.");
    }
    if (options.signal.aborted) {
      // Aborting kills the CLI process, taking any in-flight subagents with it.
      for (const info of subagentTracker.listActive()) {
        options.onChunk?.(
          buildClaudeSubagentChunk(subagentTracker.upsert(info.id, { status: "cancelled", endedAtMs: Date.now() })),
        );
      }
      return {
        summary: latestAssistantText.trim() || assistantText.trim() || "Claude Code run cancelled.",
        sessionId,
        usage,
        ...carriedSessionModelUsage(),
      };
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    clearTimeout(steerDrainTimer);
    clearTimeout(backgroundWaitTimer);
    options.steering?.close();
    claudeQuery?.close();
    // Still listening: a cancel while the shims settle widens their stop to the whole tree.
    await shims.settle(abortController.signal);
    options.signal.removeEventListener("abort", abort);
  }

  devLogger.log("sdk.completed", { sessionId, usage });
  return {
    summary: latestAssistantText.trim() || assistantText.trim() || "Claude Code run completed.",
    sessionId,
    usage,
    ...carriedSessionModelUsage(),
  };
}

export class ClaudeCodeProviderAdapter implements ProviderAdapter {
  readonly providerType = "claude-code" as const;

  listRecommendedModels(): string[] {
    return CLAUDE_CODE_MODEL_CATALOG.map((entry) => entry.modelId);
  }

  async listAvailableModels(context: ProviderAvailableModelsContext): Promise<ProviderAvailableModel[]> {
    return listAvailableModelsWithClaudeCode(context.config, context.networkProxy);
  }

  validateConfiguration(input: ProviderAccountInput): void {
    const binaryPath = asString(input.config?.[PROVIDER_CONFIG_CLAUDE_BINARY_PATH_KEY]);
    const launchArgs = asString(input.config?.[PROVIDER_CONFIG_CLAUDE_LAUNCH_ARGS_KEY]);
    const autoCompactWindow = input.config?.[PROVIDER_CONFIG_CLAUDE_AUTO_COMPACT_WINDOW_KEY];
    if (binaryPath !== undefined && !binaryPath.trim()) {
      throw new Error("Claude binary path cannot be blank when provided.");
    }
    if (launchArgs !== undefined && launchArgs.includes("\n")) {
      throw new Error("Claude launch arguments must be a single line.");
    }
    if (autoCompactWindow !== undefined && (!Number.isFinite(Number(autoCompactWindow)) || Number(autoCompactWindow) < MIN_CLAUDE_AUTO_COMPACT_WINDOW)) {
      throw new Error(`Claude auto-compact window must be at least ${MIN_CLAUDE_AUTO_COMPACT_WINDOW.toLocaleString("en-US")} tokens.`);
    }
  }
}

export async function assertClaudeCodeAvailable(config: Record<string, unknown> | undefined): Promise<void> {
  const { binaryPath } = resolveClaudeCodeConfig(config);
  const launch = resolveClaudeCodeProcessLaunch(binaryPath, ["--version"]);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(launch.command, launch.args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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
      killProbeChildTree(child);
      finish(new Error("Could not start Claude Code (timed out after 4000ms)."));
    }, 4_000);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { if (stdout.length < 4096) stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
    child.once("error", (error) => finish(new Error(`Could not start Claude Code (${error.message}).`)));
    child.once("close", (status) => {
      if (status !== 0) {
        const detail = String(stderr || stdout || "").trim() || `exit code ${String(status)}`;
        finish(new Error(`Claude Code is not available: ${detail}`));
        return;
      }
      finish();
    });
  });
}

export class ClaudeCodeHarnessAdapter implements HarnessAdapter {
  readonly harnessType = "claude-code" as const;
  private activeInput: ClaudeTurnInput | null = null;

  /** Adds user input to the running turn; Claude Code folds it in at its next step. */
  async steer(input: HarnessSteerInput): Promise<void> {
    if (!this.activeInput?.isOpen) throw new Error("The Claude turn is not running.");
    await this.activeInput.steer(input);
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
    const steering = new ClaudeTurnInput();
    this.activeInput = steering;
    const result = await executeClaudeTurn({
      steering,
      runId: input.runId,
      cwd: input.worktreePath,
      prompt: input.prompt,
      modelId: input.modelId || CLAUDE_DEFAULT_MODEL,
      previousSessionId: readClaudeResumeSessionId(input.providerSessionRuntime) ?? input.previousResponseId,
      previousSessionModelUsage: readClaudeSessionModelUsage(input.providerSessionRuntime),
      repoContext: input.repoContext,
      inputMode: input.mode,
      isChat: input.isChat,
      nativeCommand: input.nativeCommand,
      attachments: input.attachments,
      networkProxy: input.networkProxy,
      config: input.config,
      providerOptions: input.providerOptions,
      yoloMode: input.yoloMode === true,
      signal,
      requestShellApproval: input.yoloMode === true ? undefined : this.requestShellApproval,
      requestUserInput: this.requestUserInput,
      toolContext,
      mcpServers: input.mcpServers,
      instructions: input.instructions,
      devLogging: input.devLogging,
      onChunk,
    }).finally(() => {
      if (this.activeInput === steering) this.activeInput = null;
    });
    return {
      summary: result.summary,
      responseId: result.sessionId,
      usage: result.usage,
      providerSessionRuntime: {
        cwd: input.worktreePath,
        modelId: input.modelId || CLAUDE_DEFAULT_MODEL,
        runtimeMode: input.mode,
        status: "ready",
        resumeCursor: result.sessionId
          ? {
              resume: result.sessionId,
              sessionId: result.sessionId,
            }
          : null,
        runtimePayload: {
          previousResponseId: result.sessionId,
          sessionType: input.isChat ? "chat" : "run",
          ...(result.sessionModelUsage ? { sessionModelUsage: result.sessionModelUsage } : {}),
        },
      },
    };
  }
}

export async function suggestCommitMessageWithClaudeCode(input: {
  cwd: string;
  diffPrompt: string;
  modelId: string;
  networkProxy?: NetworkProxyRuntimeConfig;
  config?: Record<string, unknown>;
  providerOptions?: ProviderExecutionOptions;
  signal?: AbortSignal;
}): Promise<string> {
  const result = await executeClaudeTurn({
    runId: "commit-message",
    cwd: input.cwd,
    prompt: input.diffPrompt,
    modelId: input.modelId || CLAUDE_DEFAULT_MODEL,
    inputMode: "ask",
    isChat: true,
    networkProxy: input.networkProxy,
    config: input.config,
    providerOptions: input.providerOptions,
    signal: input.signal ?? new AbortController().signal,
  });
  return result.summary.trim();
}

type GenerateAskTextWithClaudeCodeInput = {
  cwd: string;
  prompt: string;
  modelId: string;
  networkProxy?: NetworkProxyRuntimeConfig;
  config?: Record<string, unknown>;
  providerOptions?: ProviderExecutionOptions;
  signal?: AbortSignal;
};

export async function generateAskTextResultWithClaudeCode(input: GenerateAskTextWithClaudeCodeInput): Promise<{
  text: string;
  usage: RunTokenUsage;
}> {
  const result = await executeClaudeTurn({
    runId: "ask-text",
    cwd: input.cwd,
    prompt: input.prompt,
    modelId: input.modelId || CLAUDE_DEFAULT_MODEL,
    inputMode: "ask",
    isChat: true,
    networkProxy: input.networkProxy,
    config: input.config,
    providerOptions: input.providerOptions,
    signal: input.signal ?? new AbortController().signal,
  });
  return {
    text: result.summary.trim(),
    usage: result.usage,
  };
}

export async function generateAskTextWithClaudeCode(input: GenerateAskTextWithClaudeCodeInput): Promise<string> {
  return (await generateAskTextResultWithClaudeCode(input)).text;
}

export async function generateUtilityTextWithClaudeCode(
  input: GenerateAskTextWithClaudeCodeInput & UtilityTextGenerationOptions,
): Promise<{ text: string; usage: RunTokenUsage }> {
  input.signal?.throwIfAborted();
  const { binaryPath, launchArgs } = resolveClaudeCodeConfig(input.config);
  const launchOptions = launchArgsToSdkOptions(launchArgs);
  // Interactive session flags must not turn a utility request into a resumed run.
  const utilityOwnedArgs = new Set([
    "resume", "continue", "session-id", "fork-session", "resume-session-at",
    "permission-mode", "dangerously-skip-permissions", "tools", "allowedTools", "allowed-tools",
    "mcp-config", "strict-mcp-config", "output-format", "json-schema", "max-turns",
  ]);
  const extraArgs = Object.fromEntries(Object.entries(launchOptions.extraArgs ?? {}).filter(([key]) => !utilityOwnedArgs.has(key)));
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  const timeout = setTimeout(abort, input.timeoutMs ?? 180_000);
  input.signal?.addEventListener("abort", abort, { once: true });
  const effort = resolveClaudeCodeEffort(input.providerOptions);
  let claudeQuery: ReturnType<typeof query> | undefined;
  try {
    claudeQuery = query({
      prompt: input.prompt,
      options: {
        ...launchOptions,
        extraArgs,
        pathToClaudeCodeExecutable: binaryPath,
        ...claudeCodeSpawnOptions(binaryPath),
        cwd: input.cwd,
        model: normalizeClaudeCodeModelId(input.modelId || CLAUDE_DEFAULT_MODEL),
        env: buildClaudeProcessEnv(input.networkProxy),
        ...(effort ? { effort: effort as ClaudeAgentOptions["effort"] } : {}),
        abortController,
        persistSession: false,
        tools: [],
        mcpServers: {},
        ...(hasClaudeManagedMcpConfig() ? {} : { strictMcpConfig: true }),
        permissionMode: "dontAsk",
        canUseTool: async () => ({ behavior: "deny", message: "Text generation uses only the supplied context." }),
        maxTurns: 3,
        ...(input.outputSchema ? { outputFormat: { type: "json_schema", schema: input.outputSchema } } : {}),
      },
    });
    for await (const event of claudeQuery) {
      abortController.signal.throwIfAborted();
      if (event.type !== "result") continue;
      if (event.subtype !== "success" || event.is_error) {
        throw new Error("errors" in event ? event.errors.join("\n") : "Claude text generation failed.");
      }
      const text = input.outputSchema && event.structured_output !== undefined
        ? JSON.stringify(event.structured_output)
        : event.result;
      if (!text.trim()) throw new Error("Claude text generation returned an empty answer.");
      return { text: text.trim(), usage: parseClaudeCodeStreamEvent(event).usage ?? { inputTokens: 0, outputTokens: 0 } };
    }
    throw new Error("Claude text generation returned no completed answer.");
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", abort);
    claudeQuery?.close();
  }
}
