import { createProxyAwareFetch } from "./network-proxy";
export { createProxyAwareFetch } from "./network-proxy";
import { Buffer } from "node:buffer";
import { RESPONSE_PRESENTATION_INSTRUCTIONS, USER_INPUT_TOOL_SCHEMA, isThemeToolName, parseUserInputQuestions, type RunUserInputRequest, type RunUserInputAnswers } from "@buildwarden/shared";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  createOpenAI,
  type OpenAIProvider,
  type OpenAIProviderSettings,
  type OpenaiResponsesSourceDocumentProviderMetadata,
  type OpenaiResponsesTextProviderMetadata,
} from "@ai-sdk/openai";
import { createXai } from "@ai-sdk/xai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { generateText, jsonSchema, stepCountIs, streamText, tool, type GeneratedFile, type LanguageModel, type ToolSet } from "ai";
import type {
  ChatAttachmentPayload,
  HarnessAdapter,
  HarnessRunChunk,
  HarnessToolContext,
  NetworkProxyRuntimeConfig,
  ProviderAccountInput,
  ProviderAdapter,
  ProviderAvailableModel,
  ProviderAvailableModelsContext,
  ProviderExecutionOptions,
  RunExecutionRequest,
  RunTokenUsage,
  UnifiedProviderFamily,
  UtilityTextGenerationOptions,
} from "@buildwarden/shared";
import {
  AI_SDK_RECOMMENDED_MODEL_IDS,
  CHAT_ATTACHMENT_LIMITS,
  buildExecutedModelChunk,
  MODEL_CONFIG_ANTHROPIC_EFFORT_KEY,
  MODEL_CONFIG_CONTEXT_WINDOW_TOKENS_KEY,
  MODEL_CONFIG_EXECUTION_PROFILE_KEY,
  MODEL_CONFIG_INPUT_MODALITIES_KEY,
  MODEL_CONFIG_OPENAI_REASONING_EFFORT_KEY,
  MODEL_CONFIG_OUTPUT_MODALITIES_KEY,
  PROVIDER_CONFIG_AI_SDK_PROVIDER_FAMILY_KEY,
  PROVIDER_CONFIG_DEFAULT_HEADERS_KEY,
  estimateBase64ByteLength,
  extractAttachmentPayloadsFromMetadata,
  formatRunPlanProgressContent,
  getKnownModelExecutionProfile,
  getModelPresetsForProvider,
  isTextLikeFileName,
  normalizeRunPlanProgressPayload,
  runShellActivityStreamId,
} from "@buildwarden/shared";
import pRetry, { AbortError } from "p-retry";
import { createDevLogger } from "./dev-logger";

const CHAT_SYSTEM_PROMPT =
  "You are a helpful AI assistant. Answer the user's questions directly and concisely. Only use tools that are explicitly available.";

const CHAT_OPENAI_CODE_INTERPRETER_SYSTEM_PROMPT = [
  "You are a helpful AI assistant. Answer the user's questions directly and concisely.",
  "You have access to OpenAI Code Interpreter for sandboxed Python execution.",
  "When the user asks you to create a downloadable artifact such as a PDF, spreadsheet, data file, chart, or image, use Code Interpreter to create and save the file instead of saying you cannot attach files.",
  "After creating a file, briefly describe it and reference the saved file so the application can attach it.",
].join("\n");

const SYSTEM_PROMPT = [
  "You are BuildWarden, a desktop coding agent running inside a project workspace.",
  "You are operating on a local codebase and can inspect and modify files via provided tools.",
  "Use the tools whenever repository context is needed and apply concrete changes when the task requires implementation.",
  "Do not claim to have changed files unless you used the file tools successfully.",
  "All file-tool paths must be relative to the run workspace root.",
  "run_shell already starts in the run workspace root. Do not prefix commands with cd or chain commands with operators.",
  "On Windows, commands run in PowerShell. Prefer Windows-safe command forms.",
  "Narrate progress briefly and end with a concise summary.",
].join("\n");

const MODE_INSTRUCTIONS = {
  code: "You are in code mode. Implement the requested changes directly when appropriate.",
  plan: "You are in plan mode. Do not modify files; inspect and produce a concrete implementation plan.",
  ask: "You are in ask mode. Do not modify files; inspect only as needed and answer directly.",
} as const;

const MODE_POLICIES = {
  code: { maxToolRounds: 64 },
  plan: { maxToolRounds: 12 },
  ask: { maxToolRounds: 8 },
} as const;

const TEXTISH_MIME_PREFIXES = [
  "text/",
  "application/json",
  "application/javascript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
] as const;

const GENERATED_FILE_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "application/json": "json",
  "application/msword": "doc",
  "application/rtf": "rtf",
  "application/gzip": "gz",
  "application/java-archive": "jar",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-excel.sheet.binary.macroenabled.12": "xlsb",
  "application/vnd.ms-excel.sheet.macroenabled.12": "xlsm",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.apple.keynote": "key",
  "application/vnd.apple.numbers": "numbers",
  "application/vnd.apple.pages": "pages",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.rar": "rar",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/x-7z-compressed": "7z",
  "application/x-bzip2": "bz2",
  "application/x-tar": "tar",
  "application/x-xz": "xz",
  "application/zip": "zip",
  "audio/aac": "aac",
  "audio/aiff": "aiff",
  "audio/flac": "flac",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/webm": "weba",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/tiff": "tiff",
  "image/webp": "webp",
  "text/csv": "csv",
  "text/html": "html",
  "text/markdown": "md",
  "text/plain": "txt",
  "text/tab-separated-values": "tsv",
  "video/mp4": "mp4",
  "video/mpeg": "mpg",
  "video/ogg": "ogv",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-m4v": "m4v",
  "video/x-matroska": "mkv",
  "video/x-ms-wmv": "wmv",
};

const FILE_EXTENSION_MEDIA_TYPES: Record<string, string> = Object.fromEntries(
  Object.entries(GENERATED_FILE_EXTENSIONS).map(([mediaType, extension]) => [extension, mediaType]),
);

type OpenAiContainerFileReference = {
  containerId: string;
  fileId: string;
  filename?: string;
  mediaType?: string;
};

const generatedFileStem = (mediaType: string): string => {
  const mime = mediaType.toLowerCase();
  if (mime.startsWith("image/")) return "generated-image";
  if (mime === "application/pdf") return "generated-document";
  if (mime.startsWith("audio/")) return "generated-audio";
  if (mime.startsWith("video/")) return "generated-video";
  if (mime.startsWith("text/")) return "generated-text";
  return "generated-file";
};

const generatedFileName = (mediaType: string, index: number): string => {
  const normalized = mediaType.toLowerCase();
  const extension = GENERATED_FILE_EXTENSIONS[normalized] ?? normalized.split("/")[1]?.split("+").at(-1) ?? "bin";
  return `${generatedFileStem(normalized)}-${String(index)}.${extension.replace(/[^a-z0-9]/gi, "") || "bin"}`;
};

const mediaTypeFromFileName = (fileName: string): string | undefined => {
  const extension = fileName.toLowerCase().split(".").pop() ?? "";
  return FILE_EXTENSION_MEDIA_TYPES[extension];
};

const sanitizeGeneratedFileName = (fileName: string): string => {
  const normalized = fileName.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
  return normalized || "generated-file.bin";
};

const generatedFileKey = (attachment: ChatAttachmentPayload): string =>
  `${attachment.mimeType}:${attachment.dataBase64.slice(0, 96)}:${String(estimateBase64ByteLength(attachment.dataBase64))}`;

const generatedFileToAttachment = (file: GeneratedFile, index: number): ChatAttachmentPayload | null => {
  const mimeType = file.mediaType.trim() || "application/octet-stream";
  const dataBase64 = file.base64.trim();
  if (!dataBase64) {
    return null;
  }
  return {
    fileName: generatedFileName(mimeType, index),
    mimeType,
    dataBase64,
  };
};

const describeToolCall = (name: string, args: Record<string, unknown>) => {
  const interestingValue = args.path ?? args.command ?? args.query ?? JSON.stringify(args);
  return `${name}: ${String(interestingValue)}`;
};

const finiteNumber = (value: unknown): number => {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
};

const usageProcessedTotal = (usage: RunTokenUsage): number =>
  usage.totalTokens ?? usage.totalProcessedTokens ?? usage.inputTokens + usage.outputTokens;

const addUsage = (left: RunTokenUsage, right: RunTokenUsage): RunTokenUsage => {
  const totalTokens = usageProcessedTotal(left) + usageProcessedTotal(right);
  const reasoningTokens = (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0);
  const cachedInputTokens = (left.cachedInputTokens ?? 0) + (right.cachedInputTokens ?? 0);
  const cacheCreationInputTokens = (left.cacheCreationInputTokens ?? 0) + (right.cacheCreationInputTokens ?? 0);
  const usedTokens = right.usedTokens ?? left.usedTokens;
  const maxTokens = right.maxTokens ?? left.maxTokens;
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
    ...(totalTokens > 0 ? { totalTokens, totalProcessedTokens: totalTokens } : {}),
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(right.lastUsedTokens !== undefined ? { lastUsedTokens: right.lastUsedTokens } : {}),
    ...(right.lastInputTokens !== undefined ? { lastInputTokens: right.lastInputTokens } : {}),
    ...(right.lastCachedInputTokens !== undefined ? { lastCachedInputTokens: right.lastCachedInputTokens } : {}),
    ...(right.lastOutputTokens !== undefined ? { lastOutputTokens: right.lastOutputTokens } : {}),
    ...(right.lastReasoningTokens !== undefined ? { lastReasoningTokens: right.lastReasoningTokens } : {}),
  };
};

export const normalizeAiSdkTokenUsage = (
  usage: unknown,
  modelConfig?: Record<string, unknown>,
): RunTokenUsage => {
  const raw = (usage ?? {}) as {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
    cachedInputTokens?: number;
    inputTokenDetails?: {
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    };
    outputTokenDetails?: {
      textTokens?: number;
      reasoningTokens?: number;
    };
  };
  const inputTokens = finiteNumber(raw.inputTokens);
  const outputTokens = finiteNumber(raw.outputTokens);
  const result: RunTokenUsage = {
    inputTokens,
    outputTokens,
  };
  const reasoningTokens = finiteNumber(raw.outputTokenDetails?.reasoningTokens ?? raw.reasoningTokens);
  const cachedInputTokens = finiteNumber(raw.inputTokenDetails?.cacheReadTokens ?? raw.cachedInputTokens);
  const cacheCreationInputTokens = finiteNumber(raw.inputTokenDetails?.cacheWriteTokens);
  const totalTokens = finiteNumber(raw.totalTokens ?? inputTokens + outputTokens);
  if (Number.isFinite(reasoningTokens) && reasoningTokens > 0) {
    result.reasoningTokens = reasoningTokens;
    result.lastReasoningTokens = reasoningTokens;
  }
  if (Number.isFinite(cachedInputTokens) && cachedInputTokens > 0) {
    result.cachedInputTokens = cachedInputTokens;
    result.lastCachedInputTokens = cachedInputTokens;
  }
  if (Number.isFinite(cacheCreationInputTokens) && cacheCreationInputTokens > 0) {
    result.cacheCreationInputTokens = cacheCreationInputTokens;
  }
  if (Number.isFinite(totalTokens) && totalTokens > 0) {
    result.totalTokens = totalTokens;
    result.totalProcessedTokens = totalTokens;
  }
  const configuredContextWindow = finiteNumber(modelConfig?.[MODEL_CONFIG_CONTEXT_WINDOW_TOKENS_KEY]);
  if (configuredContextWindow > 0) {
    const currentContextTokens = totalTokens > 0 ? totalTokens : inputTokens + outputTokens;
    result.maxTokens = configuredContextWindow;
    if (currentContextTokens > 0) {
      result.usedTokens = currentContextTokens;
      result.lastUsedTokens = currentContextTokens;
    }
  }
  if (inputTokens > 0) {
    result.lastInputTokens = inputTokens;
  }
  if (outputTokens > 0) {
    result.lastOutputTokens = outputTokens;
  }
  return result;
};

const extractProviderErrorTextInner = (error: unknown, seen: Set<unknown>): string => {
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    if (seen.has(error)) return "";
    seen.add(error);
  }
  if (isRecord(error)) {
    const nestedError = extractProviderErrorTextInner(error.error, seen);
    if (nestedError) return nestedError;
    const nestedData = extractProviderErrorTextInner(error.data, seen);
    if (nestedData) return nestedData;
    const responseBody = asTrimmedString(error.responseBody);
    if (responseBody) {
      try {
        const parsed = extractProviderErrorTextInner(JSON.parse(responseBody), seen);
        if (parsed) return parsed;
      } catch {
        return responseBody;
      }
    }
    const cause = extractProviderErrorTextInner(error.cause, seen);
    if (cause) return cause;
    const message = asTrimmedString(error.message);
    if (message) return message;
  }
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error.trim() : "";
};

export const extractProviderErrorText = (error: unknown): string =>
  extractProviderErrorTextInner(error, new Set());

/**
 * What an error says about retrying. AI SDK errors (`APICallError`) carry `statusCode` and
 * `isRetryable`; other clients use `status`. A wrapper (`RetryError`, or an error with a cause)
 * holds the original in `lastError` or `cause`.
 */
const providerErrorRetryHints = (error: unknown): { status: number; retryable: boolean } => {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const record = current as { statusCode?: unknown; status?: unknown; isRetryable?: unknown; lastError?: unknown; cause?: unknown };
    const status = Number(record.statusCode ?? record.status ?? 0);
    if (record.isRetryable === true || (Number.isFinite(status) && status > 0)) {
      return { status: Number.isFinite(status) ? status : 0, retryable: record.isRetryable === true };
    }
    current = record.lastError ?? record.cause;
  }
  return { status: 0, retryable: false };
};

export const shouldRetryProviderRequest = (error: unknown): boolean => {
  const { status, retryable } = providerErrorRetryHints(error);
  if (retryable || status === 429 || status === 408 || status >= 500) {
    return true;
  }
  const text = extractProviderErrorText(error).toLowerCase();
  return ["rate limit", "too many requests", "temporarily unavailable", "overloaded", "network", "timed out"].some((pattern) =>
    text.includes(pattern),
  );
};

const withProviderRetry = async <T>(
  operationName: string,
  signal: AbortSignal,
  onChunk: (chunk: HarnessRunChunk) => void,
  operation: () => Promise<T> | T,
  canRetry: () => boolean = () => true,
): Promise<T> =>
  pRetry(
    async () => {
      if (signal.aborted) {
        throw new AbortError("Aborted");
      }
      try {
        return await operation();
      } catch (error) {
        if (signal.aborted || !canRetry() || !shouldRetryProviderRequest(error)) {
          throw new AbortError(extractProviderErrorText(error) || "Aborted");
        }
        throw error;
      }
    },
    {
      retries: 4,
      factor: 2,
      minTimeout: 1_000,
      maxTimeout: 15_000,
      randomize: true,
      signal,
      onFailedAttempt: (error) => {
        if (error.retriesLeft <= 0) {
          return;
        }
        onChunk({
          type: "status",
          value: `Transient provider issue during ${operationName}. Retrying...`,
        });
      },
    },
  );

const isTextishAttachment = (mime: string, fileName: string): boolean => {
  const loweredMime = mime.toLowerCase();
  for (const prefix of TEXTISH_MIME_PREFIXES) {
    if (loweredMime === prefix || loweredMime.startsWith(prefix)) {
      return true;
    }
  }
  if (loweredMime === "application/octet-stream" || loweredMime === "") {
    return isTextLikeFileName(fileName);
  }
  return false;
};

const decodeAttachmentText = (attachment: ChatAttachmentPayload): string => {
  try {
    return Buffer.from(attachment.dataBase64, "base64").toString("utf8");
  } catch {
    return "[Could not decode file as UTF-8]";
  }
};

export const buildAttachmentUserContent = (
  promptText: string,
  attachments: ChatAttachmentPayload[] | undefined,
  providerType?: RunExecutionRequest["providerType"],
): Array<Record<string, unknown>> => {
  const textParts: string[] = [];
  const trimmedPrompt = promptText.trim();
  if (trimmedPrompt) {
    textParts.push(trimmedPrompt);
  }

  const parts: Array<Record<string, unknown>> = [];

  for (const attachment of attachments ?? []) {
    const mime = (attachment.mimeType || "application/octet-stream").toLowerCase();
    const fileName = attachment.fileName.trim() || "attachment";

    if (providerType === "openrouter" && mime.startsWith("image/")) {
      parts.push({
        type: "file",
        data: `data:${mime};base64,${attachment.dataBase64}`,
        mediaType: mime,
        filename: fileName,
      });
      continue;
    }

    if (mime.startsWith("image/")) {
      parts.push({
        type: "image",
        image: `data:${mime};base64,${attachment.dataBase64}`,
        mediaType: mime,
      });
      continue;
    }

    if (mime === "application/pdf") {
      parts.push({
        type: "file",
        data: `data:${mime};base64,${attachment.dataBase64}`,
        mediaType: mime,
        filename: fileName,
      });
      continue;
    }

    if (providerType === "openrouter" && (mime.startsWith("audio/") || mime.startsWith("video/"))) {
      parts.push({
        type: "file",
        data: `data:${mime};base64,${attachment.dataBase64}`,
        mediaType: mime,
        filename: fileName,
      });
      continue;
    }

    if (isTextishAttachment(mime, fileName)) {
      textParts.push(`\n\n--- Attached file: ${fileName} ---\n${decodeAttachmentText(attachment)}`);
      continue;
    }

    textParts.push(`\n\n[Attached binary file: ${fileName}, mime ${mime}]`);
  }

  const combined = textParts.join("").trim() || (attachments?.length ? "The user attached files. Use them to answer the request." : "");
  if (combined) {
    parts.unshift({ type: "text", text: combined });
  }
  return parts;
};

const attachmentInputModality = (attachment: ChatAttachmentPayload): string | null => {
  const mime = attachment.mimeType.toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime === "application/pdf") return "file";
  return null;
};

export const assertOpenRouterAttachmentCompatibility = (input: Pick<
  RunExecutionRequest,
  "attachments" | "modelConfig" | "modelId" | "priorMessages" | "providerType"
>): void => {
  if (input.providerType !== "openrouter") return;
  const inputModalities = normalizedStringArray(input.modelConfig?.[MODEL_CONFIG_INPUT_MODALITIES_KEY]);
  if (inputModalities.length === 0) return;

  const attachments = [
    ...(input.attachments ?? []),
    ...(input.priorMessages ?? []).flatMap((message) => extractAttachmentPayloadsFromMetadata(message)),
  ];
  const requiredModalities = attachments
    .map(attachmentInputModality)
    .filter((modality): modality is string => modality !== null);
  const unsupportedModalities = [...new Set(requiredModalities.filter((modality) => !inputModalities.includes(modality)))];
  if (unsupportedModalities.length === 0) return;

  const mediaLabel = unsupportedModalities.join(", ");
  throw new Error(
    `OpenRouter model "${input.modelId}" does not support ${mediaLabel} input. Choose a model whose catalog entry lists ${mediaLabel} input, or enter a compatible model manually.`,
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const asTrimmedString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const getProviderFamily = (config: Record<string, unknown> | undefined): UnifiedProviderFamily => {
  const raw = config?.[PROVIDER_CONFIG_AI_SDK_PROVIDER_FAMILY_KEY];
  if (
    raw === "openai" ||
    raw === "anthropic" ||
    raw === "google" ||
    raw === "xai" ||
    raw === "openai-compatible"
  ) {
    return raw;
  }
  return "openai";
};

const AI_SDK_MODELS_API_URL = "https://ai-gateway.vercel.sh/v1/models";
export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

export const buildAiSdkExecutionProfile = (family: UnifiedProviderFamily, modelId: string): Record<string, unknown> => ({
  [MODEL_CONFIG_EXECUTION_PROFILE_KEY]: {
    ...getKnownModelExecutionProfile("ai-sdk", family, modelId),
    source: "catalog",
  },
});

type ModelsApiFetch = (input: string, init?: RequestInit) => Promise<Response>;

const aiSdkModelsApiItems = (value: unknown): unknown[] => {
  if (Array.isArray(value)) {
    return value;
  }
  if (!isRecord(value)) {
    return [];
  }
  const models = asArray(value.models);
  if (models.length > 0) {
    return models;
  }
  const data = asArray(value.data);
  if (data.length > 0) {
    return data;
  }
  return asArray(value.items);
};

export const parseAiSdkModelsApiAvailableModels = (
  value: unknown,
  family: UnifiedProviderFamily,
): ProviderAvailableModel[] => {
  if (family !== "google") {
    return [];
  }

  return aiSdkModelsApiItems(value).flatMap((item) => {
    if (!isRecord(item)) {
      return [];
    }

    const rawModelId = asTrimmedString(item.id);
    if (!rawModelId?.startsWith("google/")) {
      return [];
    }

    const modelType = asTrimmedString(item.modelType ?? item.type)?.toLowerCase();
    if (modelType && modelType !== "language") {
      return [];
    }

    const modelId = rawModelId.slice("google/".length).trim();
    if (!modelId) {
      return [];
    }

    return [
      {
        modelId,
        displayName: asTrimmedString(item.name) ?? asTrimmedString(item.displayName) ?? modelId,
        source: "provider" as const,
        config: buildAiSdkExecutionProfile(family, modelId),
      },
    ];
  });
};

export const requestAiSdkModelsApiAvailableModels = async (
  family: UnifiedProviderFamily,
  fetchImpl: ModelsApiFetch = fetch,
): Promise<ProviderAvailableModel[]> => {
  const response = await fetchImpl(AI_SDK_MODELS_API_URL, {
    headers: {
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`AI SDK model catalog request failed (${String(response.status)} ${response.statusText}).`);
  }

  const models = parseAiSdkModelsApiAvailableModels(await response.json(), family);
  if (models.length === 0) {
    throw new Error(`AI SDK model catalog did not report any ${family} language models.`);
  }
  return models;
};

export const listAvailableModelsWithAiSdk = async (
  context: ProviderAvailableModelsContext,
): Promise<ProviderAvailableModel[]> => {
  const family = getProviderFamily(context.config);
  if (family === "google") {
    return requestAiSdkModelsApiAvailableModels(family);
  }

  return getModelPresetsForProvider(context.providerType, family).map((preset) => ({
    modelId: preset.modelId,
    displayName: preset.displayName,
    source: "curated" as const,
    config: buildAiSdkExecutionProfile(family, preset.modelId),
  }));
};

const openRouterModelsApiItems = (value: unknown): unknown[] =>
  isRecord(value) ? asArray(value.data) : [];

const openRouterModelSupportsTextOutput = (item: Record<string, unknown>): boolean => {
  const architecture = isRecord(item.architecture) ? item.architecture : undefined;
  const outputModalities = architecture ? asArray(architecture.output_modalities) : [];
  return outputModalities.length === 0 || outputModalities.includes("text");
};

const normalizedStringArray = (value: unknown): string[] =>
  asArray(value).flatMap((entry) => (typeof entry === "string" && entry.trim() ? [entry.trim().toLowerCase()] : []));

const formatCompactTokenCount = (tokens: number): string => {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1))}M`;
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(tokens % 1_000 === 0 ? 0 : 1))}K`;
  return String(tokens);
};

const openRouterExecutionProfile = (supportedParameters: readonly string[]): Record<string, unknown> | undefined =>
  supportedParameters.includes("reasoning")
    ? {
        [MODEL_CONFIG_EXECUTION_PROFILE_KEY]: {
          source: "provider",
          controls: [
            {
              id: "reasoningEffort",
              label: "Effort",
              defaultValue: "auto",
              options: [
                { value: "auto", label: "Provider default" },
                { value: "none", label: "None" },
                { value: "minimal", label: "Minimal" },
                { value: "low", label: "Low" },
                { value: "medium", label: "Medium" },
                { value: "high", label: "High" },
                { value: "xhigh", label: "Extra high" },
              ],
            },
          ],
        },
      }
    : undefined;

export const parseOpenRouterAvailableModels = (value: unknown): ProviderAvailableModel[] =>
  openRouterModelsApiItems(value)
    .flatMap((item) => {
      if (!isRecord(item) || !openRouterModelSupportsTextOutput(item)) {
        return [];
      }
      const modelId = asTrimmedString(item.id);
      if (!modelId) {
        return [];
      }
      const supportedParameters = asArray(item.supported_parameters).filter(
        (parameter): parameter is string => typeof parameter === "string",
      ).map((parameter) => parameter.toLowerCase());
      const architecture = isRecord(item.architecture) ? item.architecture : undefined;
      const inputModalities = normalizedStringArray(architecture?.input_modalities);
      const outputModalities = normalizedStringArray(architecture?.output_modalities);
      const contextWindow = Math.max(0, Math.floor(finiteNumber(item.context_length)));
      const mediaInputs = inputModalities.filter((modality) => modality !== "text");
      const mediaOutputs = outputModalities.filter((modality) => modality !== "text");
      const description = [
        contextWindow > 0 ? `${formatCompactTokenCount(contextWindow)} context` : "",
        mediaInputs.length > 0 ? `${mediaInputs.join(", ")} input` : "",
        mediaOutputs.length > 0 ? `${mediaOutputs.join(", ")} output` : "",
        supportedParameters.includes("tools") ? "tools" : "",
      ].filter(Boolean).join(" · ");
      const executionProfile = openRouterExecutionProfile(supportedParameters);
      return [
        {
          modelId,
          displayName: asTrimmedString(item.name) ?? modelId,
          source: "provider" as const,
          ...(description ? { description } : {}),
          capabilities: {
            supportsStreaming: true,
            supportsTools: supportedParameters.includes("tools"),
            supportsCustomBaseUrl: true,
          },
          config: {
            ...(contextWindow > 0 ? { [MODEL_CONFIG_CONTEXT_WINDOW_TOKENS_KEY]: contextWindow } : {}),
            ...(inputModalities.length > 0 ? { [MODEL_CONFIG_INPUT_MODALITIES_KEY]: inputModalities } : {}),
            ...(outputModalities.length > 0 ? { [MODEL_CONFIG_OUTPUT_MODALITIES_KEY]: outputModalities } : {}),
            ...(executionProfile ?? {}),
          },
        },
      ];
    })
    .sort((left, right) => left.displayName.localeCompare(right.displayName));

export const requestOpenRouterAvailableModels = async (
  context: ProviderAvailableModelsContext,
  fetchImpl: ModelsApiFetch = fetch,
): Promise<ProviderAvailableModel[]> => {
  const apiKey = context.apiKey?.trim();
  if (!apiKey) {
    throw new Error("An OpenRouter API key is required to load models.");
  }
  const configuredBaseUrl = context.apiBaseUrl?.trim() || OPENROUTER_DEFAULT_BASE_URL;
  let baseUrlEnd = configuredBaseUrl.length;
  while (baseUrlEnd > 0 && configuredBaseUrl[baseUrlEnd - 1] === "/") baseUrlEnd -= 1;
  const baseURL = configuredBaseUrl.slice(0, baseUrlEnd);
  const response = await fetchImpl(`${baseURL}/models`, {
    headers: {
      ...getDefaultHeaders(context.config),
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
  });
  if (!response.ok) {
    throw new Error(`OpenRouter model catalog request failed (${String(response.status)} ${response.statusText}).`);
  }
  const models = parseOpenRouterAvailableModels(await response.json());
  if (models.length === 0) {
    throw new Error("OpenRouter did not report any text models.");
  }
  return models;
};

export const listAvailableModelsWithOpenRouter = async (
  context: ProviderAvailableModelsContext,
): Promise<ProviderAvailableModel[]> => {
  const proxyFetch = createProxyAwareFetch(context.networkProxy);
  return requestOpenRouterAvailableModels(context, proxyFetch ?? fetch);
};

const getDefaultHeaders = (config: Record<string, unknown> | undefined): Record<string, string> | undefined => {
  const raw = config?.[PROVIDER_CONFIG_DEFAULT_HEADERS_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(raw).flatMap(([key, value]) => (typeof value === "string" && value.trim() ? [[key, value]] : [])),
  );
};

const supportsOpenAiReasoningSummary = (modelId: string): boolean => {
  const normalized = modelId.trim().toLowerCase();
  return normalized.startsWith("gpt-5") || normalized.startsWith("o1") || normalized.startsWith("o3") || normalized.startsWith("o4");
};

const buildOpenAiProviderOptions = (
  modelId: string,
  requestProviderOptions: ProviderExecutionOptions | undefined,
  modelConfig: Record<string, unknown> | undefined,
  promptCacheKey?: string,
): Record<string, unknown> | undefined => {
  let reasoningEffort = typeof modelConfig?.[MODEL_CONFIG_OPENAI_REASONING_EFFORT_KEY] === "string"
    ? String(modelConfig[MODEL_CONFIG_OPENAI_REASONING_EFFORT_KEY]).trim()
    : "";
  if (typeof requestProviderOptions?.reasoningEffort === "string") {
    reasoningEffort = requestProviderOptions.reasoningEffort.trim() === "auto" ? "" : requestProviderOptions.reasoningEffort.trim();
  }
  const serviceTier = requestProviderOptions?.serviceTier?.trim();
  const reasoningSummary = Boolean(reasoningEffort) && supportsOpenAiReasoningSummary(modelId);
  if (!reasoningEffort && !reasoningSummary && !promptCacheKey && (!serviceTier || serviceTier === "auto")) {
    return undefined;
  }
  return {
    openai: {
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(reasoningSummary ? { reasoningSummary: "auto" } : {}),
      ...(promptCacheKey ? { promptCacheKey } : {}),
      ...(serviceTier && serviceTier !== "auto" ? { serviceTier } : {}),
    },
  };
};

const buildAnthropicProviderOptions = (
  requestProviderOptions: ProviderExecutionOptions | undefined,
  modelConfig: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  let effort = typeof modelConfig?.[MODEL_CONFIG_ANTHROPIC_EFFORT_KEY] === "string"
    ? String(modelConfig[MODEL_CONFIG_ANTHROPIC_EFFORT_KEY]).trim()
    : "";
  if (typeof requestProviderOptions?.anthropicEffort === "string") {
    effort = requestProviderOptions.anthropicEffort.trim() === "auto" ? "" : requestProviderOptions.anthropicEffort.trim();
  }
  const speed = requestProviderOptions?.speed?.trim();
  return effort || (speed && speed !== "auto")
    ? { anthropic: { ...(effort ? { effort } : {}), ...(speed && speed !== "auto" ? { speed } : {}) } }
    : undefined;
};

export const buildAiSdkProviderOptions = (
  family: UnifiedProviderFamily,
  modelId: string,
  requestProviderOptions: ProviderExecutionOptions | undefined,
  modelConfig: Record<string, unknown> | undefined,
  promptCacheKey?: string,
): Record<string, unknown> | undefined => {
  if (!requestProviderOptions && !modelConfig && !promptCacheKey) {
    return undefined;
  }

  if (family === "openai") {
    return buildOpenAiProviderOptions(modelId, requestProviderOptions, modelConfig, promptCacheKey);
  }

  if (family === "anthropic") {
    return buildAnthropicProviderOptions(requestProviderOptions, modelConfig);
  }

  if (family === "google") {
    const thinkingLevel = requestProviderOptions?.thinkingLevel?.trim();
    const serviceTier = requestProviderOptions?.serviceTier?.trim();
    const thinkingBudget = requestProviderOptions?.thinkingBudget;
    const thinkingConfig = {
      ...(thinkingLevel && thinkingLevel !== "auto" ? { thinkingLevel } : {}),
      ...(typeof thinkingBudget === "number" && Number.isFinite(thinkingBudget) ? { thinkingBudget } : {}),
    };
    const google = {
      ...(Object.keys(thinkingConfig).length > 0 ? { thinkingConfig } : {}),
      ...(serviceTier && serviceTier !== "auto" ? { serviceTier } : {}),
    };
    return Object.keys(google).length > 0 ? { google } : undefined;
  }

  if (family === "xai") {
    const reasoningEffort = requestProviderOptions?.reasoningEffort?.trim();
    return reasoningEffort && reasoningEffort !== "auto" ? { xai: { reasoningEffort } } : undefined;
  }

  if (family === "openai-compatible") {
    const reasoningEffort = requestProviderOptions?.reasoningEffort?.trim();
    return reasoningEffort && reasoningEffort !== "auto"
      ? { buildwardenCompatible: { reasoningEffort } }
      : undefined;
  }

  return undefined;
};

const OPENROUTER_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);

export const buildOpenRouterProviderOptions = (
  requestProviderOptions: ProviderExecutionOptions | undefined,
): Record<string, unknown> | undefined => {
  const effort = requestProviderOptions?.reasoningEffort?.trim().toLowerCase();
  if (!effort || effort === "auto" || !OPENROUTER_REASONING_EFFORTS.has(effort)) {
    return undefined;
  }
  return { openrouter: { reasoning: { effort } } };
};

const createConfiguredOpenAiProvider = (
  input: RunExecutionRequest,
  devLogger?: { createLoggedFetch: (baseFetch?: typeof fetch) => typeof fetch },
): OpenAIProvider => {
  const baseURL = input.apiBaseUrl?.trim() || undefined;
  const headers = getDefaultHeaders(input.config);
  const customFetch = createProxyAwareFetch(input.networkProxy);
  const loggedFetch = devLogger?.createLoggedFetch(customFetch ?? fetch);
  const selectedFetch = loggedFetch ?? customFetch;
  const commonOptions = {
    apiKey: input.apiKey,
    ...(baseURL ? { baseURL } : {}),
    ...(headers ? { headers } : {}),
    ...(selectedFetch ? { fetch: selectedFetch } : {}),
  } satisfies OpenAIProviderSettings;

  return createOpenAI(commonOptions);
};

const createLanguageModel = (input: RunExecutionRequest, devLogger?: { createLoggedFetch: (baseFetch?: typeof fetch) => typeof fetch }): LanguageModel => {
  const family = getProviderFamily(input.config);
  const baseURL = input.apiBaseUrl?.trim() || undefined;
  const headers = getDefaultHeaders(input.config);
  const customFetch = createProxyAwareFetch(input.networkProxy);
  const loggedFetch = devLogger?.createLoggedFetch(customFetch ?? fetch);
  const selectedFetch = loggedFetch ?? customFetch;

  if (input.providerType === "openrouter") {
    if (!input.apiKey.trim()) {
      throw new Error("An API key is required for OpenRouter.");
    }
    return createOpenRouter({
      apiKey: input.apiKey,
      baseURL: baseURL ?? OPENROUTER_DEFAULT_BASE_URL,
      headers,
      compatibility: "strict",
      appName: "BuildWarden",
      ...(selectedFetch ? { fetch: selectedFetch } : {}),
    }).chat(input.modelId);
  }

  if (family === "openai-compatible") {
    if (!baseURL) {
      throw new Error("AI SDK providers configured as OpenAI-compatible require a base URL.");
    }
    const provider = createOpenAICompatible({
      name: "buildwarden-compatible",
      baseURL: baseURL,
      apiKey: input.apiKey || "none",
      headers,
      ...(selectedFetch ? { fetch: selectedFetch } : {}),
    });
    return provider(input.modelId);
  }

  if (!input.apiKey.trim()) {
    throw new Error("An API key is required for this AI SDK provider.");
  }

  const commonOptions = {
    apiKey: input.apiKey,
    ...(baseURL ? { baseURL } : {}),
    ...(headers ? { headers } : {}),
    ...(selectedFetch ? { fetch: selectedFetch } : {}),
  } as Record<string, unknown>;

  if (family === "openai") {
    return createConfiguredOpenAiProvider(input, devLogger).responses(input.modelId);
  }

  const factories = {
    anthropic: createAnthropic,
    google: createGoogleGenerativeAI,
    xai: createXai,
  } satisfies Record<Exclude<UnifiedProviderFamily, "openai" | "openai-compatible">, (options?: Record<string, unknown>) => (modelId: string) => LanguageModel>;

  return factories[family](commonOptions)(input.modelId);
};

export const buildAiSdkPlanProgressChunk = (args: unknown): HarnessRunChunk | null => {
  const parsedArgs = isRecord(args) ? args : {};
  const progress = normalizeRunPlanProgressPayload(
    {
      ...parsedArgs,
      source: "ai-sdk",
    },
    "ai-sdk",
  );
  if (!progress) {
    return null;
  }
  return {
    type: "plan-progress",
    title: "Plan progress",
    value: formatRunPlanProgressContent(progress),
    metadata: {
      provider: "ai-sdk",
      planProgress: progress,
      streamId: "ai-sdk-plan-progress",
      replace: true,
    },
  };
};

const stringField = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

const rememberOpenAiContainerFileReference = (
  references: Map<string, OpenAiContainerFileReference>,
  reference: OpenAiContainerFileReference,
): void => {
  if (!reference.containerId || !reference.fileId) {
    return;
  }
  references.set(`${reference.containerId}:${reference.fileId}`, reference);
};

const collectTextContainerFileReferences = (
  providerMetadata: Record<string, unknown>,
  references: Map<string, OpenAiContainerFileReference>,
): void => {
  const metadata = providerMetadata as OpenaiResponsesTextProviderMetadata;
  for (const annotation of metadata.openai.annotations ?? []) {
    if (annotation.type !== "container_file_citation") continue;
    const raw = annotation as unknown as Record<string, unknown>;
    rememberOpenAiContainerFileReference(references, {
      containerId: stringField(raw, "container_id") ?? "",
      fileId: stringField(raw, "file_id") ?? "",
      filename: stringField(raw, "filename"),
    });
  }
};

const collectSourceContainerFileReference = (
  part: Record<string, unknown>,
  providerMetadata: Record<string, unknown>,
  references: Map<string, OpenAiContainerFileReference>,
): void => {
  const annotation = (providerMetadata as OpenaiResponsesSourceDocumentProviderMetadata).openai;
  if (annotation.type !== "container_file_citation") return;
  let filename: string | undefined;
  if (typeof part.filename === "string") filename = part.filename;
  else if (typeof part.title === "string") filename = part.title;
  rememberOpenAiContainerFileReference(references, {
    containerId: annotation.containerId,
    fileId: annotation.fileId,
    filename,
    mediaType: typeof part.mediaType === "string" ? part.mediaType : undefined,
  });
};

const collectOpenAiContainerFileReferences = (
  part: Record<string, unknown>,
  references: Map<string, OpenAiContainerFileReference>,
): void => {
  const providerMetadata = isRecord(part.providerMetadata) ? part.providerMetadata : undefined;
  const openaiMetadata = providerMetadata && isRecord(providerMetadata.openai) ? providerMetadata.openai : undefined;
  if (!providerMetadata || !openaiMetadata) {
    return;
  }

  if (part.type === "text") {
    collectTextContainerFileReferences(providerMetadata, references);
    return;
  }

  if (part.type === "source" && part.sourceType === "document") {
    collectSourceContainerFileReference(part, providerMetadata, references);
  }
};

const contentTypeMediaType = (contentType: string | null): string | undefined => {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  if (mediaType === "application/binary" || mediaType === "application/octet-stream") {
    return undefined;
  }
  return mediaType || undefined;
};

const isTextishMediaType = (mediaType: string): boolean =>
  TEXTISH_MIME_PREFIXES.some((prefix) => mediaType.startsWith(prefix));

const chooseGeneratedFileMediaType = (
  responseMediaType: string | undefined,
  referenceMediaType: string | undefined,
  fileNameMediaType: string | undefined,
): string => {
  const normalizedReferenceMediaType = referenceMediaType?.trim().toLowerCase() || undefined;
  const extensionMediaType = fileNameMediaType?.trim().toLowerCase() || undefined;
  const metadataMediaType = extensionMediaType ?? normalizedReferenceMediaType;

  if (
    responseMediaType &&
    metadataMediaType &&
    isTextishMediaType(responseMediaType) &&
    !isTextishMediaType(metadataMediaType)
  ) {
    return metadataMediaType;
  }

  return responseMediaType ?? normalizedReferenceMediaType ?? extensionMediaType ?? "application/octet-stream";
};

const downloadOpenAiContainerFile = async (
  input: RunExecutionRequest,
  reference: OpenAiContainerFileReference,
  index: number,
  devLogger?: { createLoggedFetch: (baseFetch?: typeof fetch) => typeof fetch },
): Promise<ChatAttachmentPayload> => {
  let baseURL = input.apiBaseUrl?.trim() || "https://api.openai.com/v1";
  while (baseURL.endsWith("/")) {
    baseURL = baseURL.slice(0, -1);
  }
  const headers = getDefaultHeaders(input.config);
  const customFetch = createProxyAwareFetch(input.networkProxy);
  const loggedFetch = devLogger?.createLoggedFetch(customFetch ?? fetch);
  const requestFetch = loggedFetch ?? customFetch ?? fetch;
  const url = `${baseURL}/containers/${encodeURIComponent(reference.containerId)}/files/${encodeURIComponent(reference.fileId)}/content`;
  const response = await requestFetch(url, {
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      ...(headers ?? {}),
    },
  });

  if (!response.ok) {
    throw new Error(`OpenAI container file download failed (${String(response.status)} ${response.statusText}).`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  const fallbackMediaType = reference.filename ? mediaTypeFromFileName(reference.filename) : undefined;
  const mimeType = chooseGeneratedFileMediaType(
    contentTypeMediaType(response.headers.get("content-type")),
    reference.mediaType,
    fallbackMediaType,
  );
  const fileName = sanitizeGeneratedFileName(reference.filename ?? generatedFileName(mimeType, index));
  return {
    fileName,
    mimeType,
    dataBase64: bytes.toString("base64"),
  };
};

export const hydratePriorMessageAttachments = (
  message: Record<string, unknown>,
  providerType?: RunExecutionRequest["providerType"],
): Record<string, unknown> => {
  const attachments = extractAttachmentPayloadsFromMetadata(message);
  if (message.role !== "user" || attachments.length === 0) {
    return message;
  }
  const hydrated = { ...message };
  delete hydrated.attachments;
  delete hydrated.attachmentNames;
  hydrated.content = buildAttachmentUserContent(
    typeof message.content === "string" ? message.content : "",
    attachments,
    providerType,
  );
  return hydrated;
};

const buildRunMessages = (input: RunExecutionRequest): Array<Record<string, unknown>> => {
  const priorMessages = Array.isArray(input.priorMessages)
    ? input.priorMessages.map((message) => hydratePriorMessageAttachments(message, input.providerType))
    : [];
  // The same system prompt on every turn, so follow-ups keep every rule the first turn had.
  const system = [
    SYSTEM_PROMPT,
    input.mode === "ask" ? null : "When working from a multi-step plan, use update_plan to keep a compact checklist current before and after meaningful implementation steps.",
    MODE_INSTRUCTIONS[input.mode],
    RESPONSE_PRESENTATION_INSTRUCTIONS,
    input.instructions,
  ].filter(Boolean).join("\n\n");
  // Context first, the user's text last and unchanged.
  const userText = [
    input.repoContext?.trim() ? `<workspace_context>\n${input.repoContext.trim()}\n</workspace_context>` : null,
    input.prompt,
  ].filter(Boolean).join("\n\n");
  return [
    { role: "system", content: system },
    ...priorMessages,
    { role: "user", content: buildAttachmentUserContent(userText, input.attachments, input.providerType) },
  ];
};

/**
 * AI SDK 7 rejects `role: "system"` entries inside `messages` — the system
 * prompt moves to the `instructions` option. Persisted chat histories and
 * resume checkpoints from earlier versions still contain system messages, so
 * every prompt array is split here before it reaches generateText/streamText.
 */
export const splitSystemMessagesIntoInstructions = (
  messages: ReadonlyArray<Record<string, unknown>>,
): { instructions?: string; messages: Array<Record<string, unknown>> } => {
  const instructionTexts: string[] = [];
  const rest: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === "system") {
      if (typeof message.content === "string" && message.content.trim()) {
        instructionTexts.push(message.content);
      }
      continue;
    }
    rest.push(message);
  }
  return {
    ...(instructionTexts.length > 0 ? { instructions: instructionTexts.join("\n\n") } : {}),
    messages: rest,
  };
};

const APPROX_CHARS_PER_TOKEN = 4;
/** Tool outputs inside this most-recent budget are never pruned. */
const PRUNE_PROTECTED_RECENT_TOOL_OUTPUT_CHARS = 40_000 * APPROX_CHARS_PER_TOKEN;
/**
 * Pruning rewrites earlier messages, which invalidates the provider prompt
 * cache prefix once per prune. Only prune when enough is reclaimed to be
 * worth that cache reset.
 */
const PRUNE_MINIMUM_SAVINGS_CHARS = 20_000 * APPROX_CHARS_PER_TOKEN;
export const PRUNED_TOOL_OUTPUT_TEXT =
  "[Old tool output removed to conserve context. If this information is needed again, inspect the current state with read-only tools (read_file, list_files, search_repo); do not repeat side-effecting operations.]";

const toolOutputChars = (output: unknown): number => {
  try {
    return JSON.stringify(output)?.length ?? 0;
  } catch {
    return 0;
  }
};

const isPrunedToolOutput = (output: unknown): boolean =>
  isRecord(output) && output.type === "text" && output.value === PRUNED_TOOL_OUTPUT_TEXT;

/**
 * Replaces the outputs of old tool results with a short marker so long agent
 * runs do not resend every historical tool output on every round. The most
 * recent tool outputs are always kept intact, and nothing changes unless the
 * prune frees a substantial amount of context (so the provider prompt cache
 * is reset rarely, in large steps). Returns the input array unchanged (same
 * reference) when nothing was pruned. Checkpoint history is unaffected; this
 * only shapes what is sent to the model.
 */
export const pruneOldToolOutputs = (
  messages: ReadonlyArray<Record<string, unknown>>,
): { messages: Array<Record<string, unknown>>; prunedToolOutputs: number; prunedChars: number } => {
  let protectedChars = 0;
  let prunedChars = 0;
  let prunedToolOutputs = 0;
  const pruneMessageIndices = new Set<number>();

  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "tool" || !Array.isArray(message.content)) {
      continue;
    }
    let messageChars = 0;
    let messageOutputs = 0;
    for (const part of message.content as unknown[]) {
      if (!isRecord(part) || part.type !== "tool-result" || isPrunedToolOutput(part.output)) {
        continue;
      }
      messageChars += toolOutputChars(part.output);
      messageOutputs += 1;
    }
    if (messageOutputs === 0) {
      continue;
    }
    if (protectedChars < PRUNE_PROTECTED_RECENT_TOOL_OUTPUT_CHARS) {
      protectedChars += messageChars;
      continue;
    }
    pruneMessageIndices.add(index);
    prunedChars += messageChars;
    prunedToolOutputs += messageOutputs;
  }

  if (pruneMessageIndices.size === 0 || prunedChars < PRUNE_MINIMUM_SAVINGS_CHARS) {
    return { messages: messages as Array<Record<string, unknown>>, prunedToolOutputs: 0, prunedChars: 0 };
  }

  const pruned = messages.map((message, index) => {
    if (!pruneMessageIndices.has(index)) {
      return message;
    }
    return {
      ...message,
      content: (message.content as unknown[]).map((part) =>
        isRecord(part) && part.type === "tool-result" && !isPrunedToolOutput(part.output)
          ? { ...part, output: { type: "text", value: PRUNED_TOOL_OUTPUT_TEXT } }
          : part,
      ),
    };
  });
  return { messages: pruned, prunedToolOutputs, prunedChars };
};

const ANTHROPIC_EPHEMERAL_CACHE_CONTROL = { cacheControl: { type: "ephemeral" as const } };

/** Roles that safely accept a message-level cache breakpoint (never lands on a thinking block). */
const ANTHROPIC_CACHEABLE_ROLES = new Set(["user", "tool"]);

/**
 * Anthropic only caches prompt prefixes at explicit cache_control breakpoints
 * (max 4 per request). Marks the last two user/tool messages so each agent
 * round writes a new cache entry and reads the previous round's entry, and
 * removes stale marks from earlier messages so the loop never exceeds the
 * breakpoint budget. The system prompt carries its own breakpoint separately.
 */
export const applyAnthropicCacheBreakpoints = (
  messages: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> => {
  const breakpointIndices = new Set<number>();
  for (let index = messages.length - 1; index >= 0 && breakpointIndices.size < 2; index--) {
    if (ANTHROPIC_CACHEABLE_ROLES.has(String(messages[index]?.role))) {
      breakpointIndices.add(index);
    }
  }
  if (breakpointIndices.size === 0) {
    return messages as Array<Record<string, unknown>>;
  }

  return messages.map((message, index) => {
    const providerOptions = isRecord(message.providerOptions) ? message.providerOptions : undefined;
    const anthropicOptions = providerOptions && isRecord(providerOptions.anthropic) ? providerOptions.anthropic : undefined;
    const hasBreakpoint = anthropicOptions !== undefined && "cacheControl" in anthropicOptions;

    if (breakpointIndices.has(index)) {
      if (hasBreakpoint) {
        return message;
      }
      return {
        ...message,
        providerOptions: {
          ...providerOptions,
          anthropic: { ...anthropicOptions, ...ANTHROPIC_EPHEMERAL_CACHE_CONTROL },
        },
      };
    }

    if (!hasBreakpoint) {
      return message;
    }
    const restAnthropic = Object.fromEntries(Object.entries(anthropicOptions).filter(([key]) => key !== "cacheControl"));
    const restProviderOptions: Record<string, unknown> = { ...providerOptions };
    if (Object.keys(restAnthropic).length > 0) {
      restProviderOptions.anthropic = restAnthropic;
    } else {
      delete restProviderOptions.anthropic;
    }
    if (Object.keys(restProviderOptions).length === 0) {
      return Object.fromEntries(Object.entries(message).filter(([key]) => key !== "providerOptions"));
    }
    return { ...message, providerOptions: restProviderOptions };
  });
};

/**
 * For Anthropic models the instructions are sent as a system message object
 * with a cache breakpoint, so the static system prompt and tool definitions
 * prefix is cached across every round of the run.
 */
export const buildInstructionsForFamily = (
  family: UnifiedProviderFamily,
  instructions: string,
): string | Record<string, unknown> =>
  family === "anthropic"
    ? { role: "system", content: instructions, providerOptions: { anthropic: ANTHROPIC_EPHEMERAL_CACHE_CONTROL } }
    : instructions;

type GenerateAskTextWithAiSdkInput = {
  providerType?: "ai-sdk" | "openrouter";
  modelId: string;
  apiKey: string;
  apiBaseUrl?: string | null;
  config?: Record<string, unknown>;
  modelConfig?: Record<string, unknown>;
  networkProxy?: NetworkProxyRuntimeConfig;
  providerOptions?: ProviderExecutionOptions;
  systemPrompt: string;
  prompt: string;
  signal?: AbortSignal;
  utility?: boolean;
  devLogging?: {
    logDirPath: string;
    runId?: string;
    sessionType?: "run" | "chat";
  };
};

export const generateAskTextResultWithAiSdk = async (input: GenerateAskTextWithAiSdkInput): Promise<{
  text: string;
  usage: RunTokenUsage;
}> => {
  const devLogger = createDevLogger({
    logDirPath: input.devLogging?.logDirPath,
    runId: input.devLogging?.runId ?? "ask-text",
    providerType: input.providerType ?? "ai-sdk",
    modelId: input.modelId,
    sessionType: input.devLogging?.sessionType ?? "run",
  });
  const model = createLanguageModel({
    runId: "commit-message",
    worktreePath: ".",
    mode: "ask",
    prompt: input.prompt,
    providerType: input.providerType ?? "ai-sdk",
    modelId: input.modelId,
    apiKey: input.apiKey,
    apiBaseUrl: input.apiBaseUrl,
    config: input.config,
    modelConfig: input.modelConfig,
    networkProxy: input.networkProxy,
  }, devLogger.enabled ? devLogger : undefined);
  const providerOptions = input.providerType === "openrouter"
    ? buildOpenRouterProviderOptions(input.providerOptions)
    : buildAiSdkProviderOptions(getProviderFamily(input.config), input.modelId, input.providerOptions, input.modelConfig);

  const result = await generateText({
    model,
    instructions: input.systemPrompt,
    messages: [
      {
        role: "user",
        content: input.prompt,
      },
    ] as never,
    ...(providerOptions ? { providerOptions: providerOptions as never } : {}),
    abortSignal: input.signal,
  });
  if (input.utility && result.finishReason === "length") {
    throw new Error("Text generation exceeded its completion token budget.");
  }
  return {
    text: result.text.trim(),
    usage: normalizeAiSdkTokenUsage(result.usage, input.modelConfig),
  };
};

export const generateAskTextWithAiSdk = async (input: GenerateAskTextWithAiSdkInput): Promise<string> =>
  (await generateAskTextResultWithAiSdk(input)).text;

export const generateUtilityTextWithAiSdk = async (
  input: GenerateAskTextWithAiSdkInput & UtilityTextGenerationOptions,
): Promise<{ text: string; usage: RunTokenUsage }> => {
  const timeout = AbortSignal.timeout(input.timeoutMs ?? 180_000);
  const result = await generateAskTextResultWithAiSdk({
    ...input,
    utility: true,
    signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
  });
  if (!result.text) throw new Error("Text generation returned an empty answer.");
  return result;
};

export const suggestCommitMessageWithAiSdk = async (input: {
  providerType?: "ai-sdk" | "openrouter";
  modelId: string;
  apiKey: string;
  apiBaseUrl?: string | null;
  config?: Record<string, unknown>;
  modelConfig?: Record<string, unknown>;
  networkProxy?: NetworkProxyRuntimeConfig;
  providerOptions?: ProviderExecutionOptions;
  prompt: string;
  signal?: AbortSignal;
}): Promise<string> =>
  generateAskTextWithAiSdk({
    ...input,
    systemPrompt: "You write clear, conventional git commit messages from diffs. Output only the commit message, nothing else.",
  });

export class AiSdkProviderAdapter implements ProviderAdapter {
  readonly providerType = "ai-sdk" as const;

  listRecommendedModels(): string[] {
    return [...AI_SDK_RECOMMENDED_MODEL_IDS];
  }

  async listAvailableModels(context: ProviderAvailableModelsContext): Promise<ProviderAvailableModel[]> {
    return listAvailableModelsWithAiSdk(context);
  }

  validateConfiguration(input: ProviderAccountInput): void {
    const family = getProviderFamily(input.config);
    if (family === "openai-compatible") {
      if (!input.apiBaseUrl?.trim()) {
        throw new Error("A base URL is required for AI SDK providers configured as OpenAI-compatible.");
      }
      return;
    }

    if (!input.apiKey.trim()) {
      throw new Error("An API key is required for AI SDK providers.");
    }
  }
}

export class OpenRouterProviderAdapter implements ProviderAdapter {
  readonly providerType = "openrouter" as const;

  listRecommendedModels(): string[] {
    return [];
  }

  async listAvailableModels(context: ProviderAvailableModelsContext): Promise<ProviderAvailableModel[]> {
    return listAvailableModelsWithOpenRouter(context);
  }

  validateConfiguration(input: ProviderAccountInput): void {
    if (!input.apiKey.trim()) {
      throw new Error("An API key is required for OpenRouter.");
    }
  }
}

const sourceHost = (url: string) => {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
};

const sourceLinkText = (title: string, url: string) => {
  const text = title.replace(/\s+/g, " ").trim() || sourceHost(url);
  return text.slice(0, 200).replace(/[\\[\]*_`<>]/g, "\\$&");
};

/** A bare URL ends before trailing punctuation and before a `)` it did not open (GFM autolink rules). */
const trimBareUrl = (url: string): string => {
  let end = url.replace(/[.,;:!?'"*_~]+$/, "");
  while (end.endsWith(")") && end.split("(").length < end.split(")").length) end = end.slice(0, -1).replace(/[.,;:!?'"*_~]+$/, "");
  return end;
};

const FENCE = /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/;

/**
 * The answer without fenced code blocks and inline code spans, whose URLs are literal text rather
 * than links. An unclosed fence runs to the end.
 */
const withoutCode = (answer: string): string => {
  let fence: string | null = null;
  const prose = answer.split("\n").map((line) => {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && !line.slice(line.indexOf(marker) + marker.length).trim()) fence = null;
      return "";
    }
    if (marker) {
      fence = marker;
      return "";
    }
    return line;
  }).join("\n");
  return prose.replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, " ");
};

/**
 * Every complete link target in the answer outside code: inline link destinations (`](<url>)`, and
 * `](url)` with balanced parentheses), autolinks (`<url>`) and bare URLs. Sources are compared
 * against whole targets, so a longer URL that merely starts with a source URL does not count.
 */
const linkedUrls = (text: string): Set<string> => {
  const answer = withoutCode(text);
  const urls = new Set<string>();
  for (let start = answer.indexOf("]("); start !== -1; start = answer.indexOf("](", start + 2)) {
    let index = start + 2;
    while (answer[index] === " " || answer[index] === "\t") index++;
    const angleEnd = answer[index] === "<" ? answer.indexOf(">", index) : -1;
    if (angleEnd !== -1 && !answer.slice(index, angleEnd).includes("\n")) {
      urls.add(answer.slice(index + 1, angleEnd));
      continue;
    }
    let end = index;
    for (let depth = 0; end < answer.length && !/\s/.test(answer[end]); end++) {
      if (answer[end] === "\\") { end++; continue; }
      if (answer[end] === "(") depth++;
      else if (answer[end] === ")" && depth-- === 0) break;
    }
    urls.add(answer.slice(index, end));
  }
  for (const match of answer.matchAll(/<([a-z][a-z\d+.-]{1,31}:[^\s<>]*)>/gi)) urls.add(match[1]);
  // Not after `<`: inside an autolink or `<…>` destination, which are read whole above.
  for (const match of answer.matchAll(/(?:^|[^\w</])(https?:\/\/[^\s<>]+)/gi)) urls.add(trimBareUrl(match[1]));
  return urls;
};

/**
 * Markdown list of cited web sources for the end of an answer, or "" when there are none or the
 * answer already links every one of them (as OpenAI's inline citations do).
 */
export const formatResponseSources = (sources: Array<{ url: string; title: string }>, answer: string): string => {
  if (!answer.trim() || sources.length === 0) return "";
  const linked = linkedUrls(answer);
  if (sources.every(({ url }) => linked.has(url))) return "";
  const lines = sources.map(({ url, title }, index) => {
    const destination = url.replace(/[\s<>]/g, (char) => encodeURIComponent(char));
    return `${String(index + 1)}. [${sourceLinkText(title, url)}](<${destination}>)`;
  });
  return `\n\n**Sources**\n\n${lines.join("\n")}`;
};

class AiSdkRunStreamState {
  private readonly generatedFileAttachments: ChatAttachmentPayload[] = [];
  private readonly generatedFileKeys = new Set<string>();
  private readonly openAiContainerFileReferences = new Map<string, OpenAiContainerFileReference>();
  private streamedText = "";
  private activeOutputText = "";
  private emittedAssistantOutput = false;
  private emittedOutputRevision = 0;
  private activeReasoningStreamId: string | null = null;
  private activeReasoningText = "";
  private completedReasoningTranscript = "";
  private streamedReasoningSinceLastStep = false;
  private generatedFileBytes = 0;
  private readonly urlSources = new Map<string, string>();
  private lastOutput: { streamId: string; value: string } | null = null;
  private droppedGeneratedFileCount = 0;
  private failedGeneratedFileDownloadCount = 0;

  constructor(
    private readonly onChunk: (chunk: HarnessRunChunk) => void,
    private streamOutId: string,
  ) {}

  get outputText(): string {
    return this.streamedText;
  }

  get outputRevision(): number {
    return this.emittedOutputRevision;
  }

  /** The agent's last message, which is the turn's answer. `outputText` runs all messages together. */
  get answerText(): string {
    return this.lastOutput?.value ?? "";
  }

  get attachments(): ChatAttachmentPayload[] {
    return this.generatedFileAttachments;
  }

  get containerFileReferences(): Iterable<OpenAiContainerFileReference> {
    return this.openAiContainerFileReferences.values();
  }

  collectContainerFileReferences(part: Record<string, unknown>): void {
    collectOpenAiContainerFileReferences(part, this.openAiContainerFileReferences);
  }

  rememberGeneratedAttachment(attachment: ChatAttachmentPayload | null): void {
    if (!attachment) {
      return;
    }
    const key = generatedFileKey(attachment);
    if (this.generatedFileKeys.has(key)) {
      return;
    }
    this.generatedFileKeys.add(key);

    const fileBytes = estimateBase64ByteLength(attachment.dataBase64);
    if (
      this.generatedFileAttachments.length >= CHAT_ATTACHMENT_LIMITS.maxFileCount ||
      fileBytes > CHAT_ATTACHMENT_LIMITS.maxBytesPerFile ||
      this.generatedFileBytes + fileBytes > CHAT_ATTACHMENT_LIMITS.maxTotalBytes
    ) {
      this.droppedGeneratedFileCount += 1;
      return;
    }

    this.generatedFileBytes += fileBytes;
    this.generatedFileAttachments.push(attachment);
  }

  rememberGeneratedFile(file: GeneratedFile): void {
    this.rememberGeneratedAttachment(generatedFileToAttachment(file, this.generatedFileKeys.size + 1));
  }

  emitStepReasoning(reasoningText: string | undefined): void {
    if (this.streamedReasoningSinceLastStep || !reasoningText?.trim()) {
      this.streamedReasoningSinceLastStep = false;
      return;
    }

    const novelReasoningText = this.trimCompletedReasoningPrefix(reasoningText.trim());
    if (novelReasoningText) {
      this.activeReasoningStreamId = crypto.randomUUID();
      this.activeReasoningText = novelReasoningText;
      this.emitReasoning();
    }
    this.streamedReasoningSinceLastStep = false;
  }

  emitStepText(text: string): void {
    if (this.streamedText || !text.trim()) {
      return;
    }
    this.emittedAssistantOutput = true;
    this.emitOutput(text.trim());
  }

  async process(stream: AsyncIterable<Record<string, unknown>>): Promise<void> {
    const streamingToolNamesById = new Map<string, string>();
    for await (const part of stream) {
      this.collectContainerFileReferences(part);
      this.collectUrlSource(part);
      this.processPart(part, streamingToolNamesById);
    }
  }

  /** Web-search citations (`source` parts with a URL) from providers that search on their own. */
  collectUrlSource(part: Record<string, unknown>): void {
    if (part.type !== "source" || part.sourceType !== "url" || typeof part.url !== "string") return;
    const url = part.url.trim();
    if (!/^https?:\/\//i.test(url) || this.urlSources.has(url)) return;
    this.urlSources.set(url, typeof part.title === "string" ? part.title : "");
  }

  /**
   * Appends cited sources the answer does not already link, as a numbered list in citation order,
   * so `[1]`-style markers have something to refer to. The list joins the latest answer message.
   */
  emitSourceList(): void {
    // The answer row last written. A later step without text rotates `streamOutId`; writing there
    // would add a second row instead of extending the answer.
    const answer = this.lastOutput;
    if (!answer) return;
    // Checked against the answer alone: it is the turn's summary, so a link in an earlier message does not cover it.
    const footer = formatResponseSources([...this.urlSources].map(([url, title]) => ({ url, title })), answer.value);
    if (!footer) return;
    const message = answer.value + footer;
    this.streamedText += footer;
    if (answer.streamId === this.streamOutId && this.activeOutputText) this.activeOutputText = message;
    this.emitOutput(message, answer.streamId);
  }

  emitFinalTextIfNeeded(isChat: boolean, finalText: string): void {
    if (isChat || this.emittedAssistantOutput || !finalText) {
      return;
    }
    this.streamedText = finalText;
    this.emitOutput(finalText);
  }

  recordFailedGeneratedFileDownload(): void {
    this.failedGeneratedFileDownloadCount += 1;
  }

  emitGeneratedFileResults(): void {
    if (this.generatedFileAttachments.length > 0) {
      const fileCount = this.generatedFileAttachments.length;
      this.onChunk({
        type: "message",
        title: fileCount === 1 ? "Generated file" : "Generated files",
        value: `Generated ${String(fileCount)} file${fileCount === 1 ? "" : "s"}.`,
        metadata: {
          assistantKind: "files",
          attachments: this.generatedFileAttachments,
          attachmentNames: this.generatedFileAttachments.map((attachment) => attachment.fileName),
        },
      });
    }

    this.emitGeneratedFileWarning(
      this.failedGeneratedFileDownloadCount,
      "Generated file download failed",
      "could not be downloaded from OpenAI Code Interpreter.",
    );
    this.emitGeneratedFileWarning(
      this.droppedGeneratedFileCount,
      "Generated file skipped",
      "was too large or exceeded the stored file limit.",
      "were too large or exceeded the stored file limit.",
    );
  }

  private processPart(part: Record<string, unknown>, streamingToolNamesById: Map<string, string>): void {
    if (part.type === "text-start" || part.type === "start-step") {
      // Providers can reuse their text IDs across tool rounds. Replacements must
      // address one assistant message, not replay the full run into a new row.
      if (this.activeOutputText) {
        this.activeOutputText = "";
        this.streamOutId = crypto.randomUUID();
      }
      return;
    }
    if (part.type === "error") {
      const providerError = part.error;
      throw providerError instanceof Error
        ? providerError
        : new Error(extractProviderErrorText(providerError) || "The provider stream failed before producing output.");
    }
    if (part.type === "text-delta" || part.type === "text") {
      this.processTextPart(part);
      return;
    }
    if (part.type === "reasoning" || part.type === "reasoning-delta") {
      this.processReasoningPart(part);
      return;
    }
    if (part.type === "file") {
      const file = (part as { file?: GeneratedFile }).file;
      if (file) {
        this.rememberGeneratedFile(file);
      }
      return;
    }
    if (part.type === "tool-input-start" || part.type === "tool-input-delta") {
      this.processToolInputPart(part, streamingToolNamesById);
      return;
    }
    if (part.type === "reasoning-end" || part.type === "finish") {
      this.resetReasoningSegment();
    }
  }

  private processTextPart(part: Record<string, unknown>): void {
    this.resetReasoningSegment();
    const delta = this.readStreamPartText(part);
    if (!delta) {
      return;
    }
    this.streamedText += delta;
    this.activeOutputText += delta;
    this.emittedAssistantOutput = true;
    this.emitOutput(this.activeOutputText);
  }

  private processReasoningPart(part: Record<string, unknown>): void {
    const reasoningChunk = this.readStreamPartText(part);
    if (!reasoningChunk) {
      return;
    }
    if (!this.activeReasoningStreamId) {
      this.activeReasoningStreamId = crypto.randomUUID();
      this.activeReasoningText = "";
    }
    this.streamedReasoningSinceLastStep = true;
    this.activeReasoningText = part.type === "reasoning"
      ? this.trimCompletedReasoningPrefix(reasoningChunk)
      : this.activeReasoningText + reasoningChunk;
    if (this.activeReasoningText) {
      this.emitReasoning();
    }
  }

  private processToolInputPart(part: Record<string, unknown>, streamingToolNamesById: Map<string, string>): void {
    this.resetReasoningSegment();
    let toolName = typeof part.id === "string" ? streamingToolNamesById.get(part.id) : undefined;
    if (part.type === "tool-input-start") {
      toolName = typeof part.toolName === "string" ? part.toolName : "tool";
      if (typeof part.id === "string") {
        streamingToolNamesById.set(part.id, toolName);
      }
    }
    this.onChunk({
      type: "status",
      value: part.type === "tool-input-start"
        ? `Preparing tool call: ${toolName ?? "tool"}`
        : `Streaming arguments for tool call: ${toolName ?? "tool"}`,
      metadata: { silent: true },
    });
  }

  private trimCompletedReasoningPrefix(value: string): string {
    if (!this.completedReasoningTranscript) {
      return value;
    }
    return value.startsWith(this.completedReasoningTranscript)
      ? value.slice(this.completedReasoningTranscript.length).trimStart()
      : value;
  }

  private readStreamPartText(part: Record<string, unknown>): string {
    if (typeof part.textDelta === "string") {
      return part.textDelta;
    }
    return typeof part.text === "string" ? part.text : "";
  }

  private resetReasoningSegment(): void {
    if (this.activeReasoningText) {
      this.completedReasoningTranscript += this.activeReasoningText;
    }
    this.activeReasoningStreamId = null;
    this.activeReasoningText = "";
  }

  private emitOutput(value: string, streamId = this.streamOutId): void {
    // A message of only whitespace is no answer, so it must not replace the last one.
    if (value.trim()) this.lastOutput = { streamId, value };
    this.emittedOutputRevision += 1;
    this.onChunk({
      type: "message",
      title: "Agent output",
      value,
      metadata: { streamId, replace: true },
    });
  }

  private emitReasoning(): void {
    this.emittedOutputRevision += 1;
    this.onChunk({
      type: "message",
      title: "Reasoning",
      value: this.activeReasoningText,
      metadata: {
        assistantKind: "reasoning",
        streamId: this.activeReasoningStreamId,
        replace: true,
      },
    });
  }

  private emitGeneratedFileWarning(count: number, title: string, singularMessage: string, pluralMessage = singularMessage): void {
    if (count === 0) {
      return;
    }
    this.onChunk({
      type: "status",
      title,
      value: `${String(count)} generated file${count === 1 ? " " : "s "}${count === 1 ? singularMessage : pluralMessage}`,
    });
  }
}

export const buildAiSdkStartingMessages = (
  input: RunExecutionRequest,
  isChat: boolean,
  usesOpenAiChatTools: boolean,
): Array<Record<string, unknown>> => {
  const checkpointMessages = Array.isArray(input.resumeCheckpoint?.messages) ? [...input.resumeCheckpoint.messages] : [];
  if (!isChat) {
    if (checkpointMessages.length === 0) return buildRunMessages(input);
    // Add fresh delivery without splitting a tool-call/result pair. Replace our previous recovery envelope.
    const prefix = "Current recovered workspace context:\n";
    const restored = checkpointMessages.filter((message) => !(message.role === "system" && typeof message.content === "string" && message.content.startsWith(prefix)));
    const context = [input.instructions, input.repoContext].filter(Boolean).join("\n\n");
    return context ? [{ role: "system", content: prefix + context }, ...restored] : restored;
  }

  const messages: Array<Record<string, unknown>> = [{
    role: "system",
    content: [usesOpenAiChatTools ? CHAT_OPENAI_CODE_INTERPRETER_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT, RESPONSE_PRESENTATION_INSTRUCTIONS, input.repoContext].filter(Boolean).join("\n\n"),
  }];
  if (Array.isArray(input.priorMessages) && input.priorMessages.length > 0) {
    messages.push(...input.priorMessages.map((message) => hydratePriorMessageAttachments(message, input.providerType)));
  }
  messages.push({
    role: "user",
    content: buildAttachmentUserContent(input.prompt, input.attachments, input.providerType),
  });
  return messages;
};

/** Tools whose execution has no external side effects and can safely be replayed if a step fails before checkpointing. */
const READ_ONLY_RETRYABLE_TOOL_NAMES = new Set([
  "read_file",
  "list_files",
  "search_repo",
  "update_plan",
  "buildwarden_load_skill",
  "buildwarden_read_skill_resource",
]);

const createAiSdkRunTools = (
  input: RunExecutionRequest,
  toolContext: HarnessToolContext,
  isChat: boolean,
  onChunk: (chunk: HarnessRunChunk) => void,
  mutationState: { successfulCalls: number; sideEffectCalls: number },
): ToolSet => {
  const runTools: ToolSet = Object.fromEntries(
    toolContext.tools.map((runTool) => [
      runTool.name,
      tool({
        description: runTool.description,
        inputSchema: jsonSchema(runTool.inputSchema),
        execute: async (args: unknown) => {
          const parsedArgs = typeof args === "object" && args && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
          const callId = crypto.randomUUID();
          onChunk({
            type: "tool-call",
            title: `Tool call: ${runTool.name}`,
            value: describeToolCall(runTool.name, parsedArgs),
            metadata: { toolName: runTool.name, arguments: parsedArgs, callId },
          });

          if (!READ_ONLY_RETRYABLE_TOOL_NAMES.has(runTool.name)) {
            mutationState.sideEffectCalls += 1;
          }
          const result = await toolContext.executeTool({ id: callId, name: runTool.name, arguments: parsedArgs });
          if (
            result.ok &&
            (runTool.name === "write_file" || runTool.name === "edit_file" || runTool.name === "delete_file")
          ) {
            mutationState.successfulCalls += 1;
          }
          onChunk({
            type: "tool-result",
            title: `Tool result: ${runTool.name}`,
            value: result.content,
            metadata: {
              toolName: runTool.name,
              callId,
              ok: result.ok,
              ...result.metadata,
              ...(runTool.name === "run_shell" ? { streamId: runShellActivityStreamId(callId), replace: true } : {}),
            },
          });
          const exitCode = isRecord(result.metadata) && typeof result.metadata.exitCode === "number"
            ? result.metadata.exitCode
            : undefined;
          return { ok: result.ok, content: result.content, ...(exitCode !== undefined ? { exitCode } : {}) };
        },
      }),
    ]),
  );

  if (isChat || input.mode === "ask") {
    return runTools;
  }
  runTools.update_plan = tool({
    description: "Update the visible implementation checklist. This only reports progress to BuildWarden; it does not read or write files.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        explanation: { type: ["string", "null"], description: "Optional short note explaining why the plan changed." },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 24,
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              status: { type: "string", enum: ["pending", "inProgress", "in_progress", "completed"] },
            },
            required: ["title", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["steps"],
      additionalProperties: false,
    }),
    execute: async (args: unknown) => {
      const chunk = buildAiSdkPlanProgressChunk(args);
      const progress = normalizeRunPlanProgressPayload(chunk?.metadata?.planProgress, "ai-sdk");
      if (!chunk || !progress) {
        return { ok: false, content: "Plan progress was not updated because no valid steps were provided." };
      }
      const completed = progress.steps.filter((step) => step.status === "completed").length;
      onChunk(chunk);
      return { ok: true, content: `Plan progress updated (${String(completed)}/${String(progress.steps.length)} completed).` };
    },
  });
  return runTools;
};

export const supportsOptionalChatTools = (input: Pick<RunExecutionRequest, "providerType" | "config" | "modelConfig" | "modelCapabilities">): boolean => {
  // Explicit model overrides also support manually configured compatible servers.
  if (typeof input.modelConfig?.supportsTools === "boolean") return input.modelConfig.supportsTools;
  if (input.modelCapabilities?.supportsTools === false) return false;
  if (input.modelCapabilities?.supportsTools === true && input.modelCapabilities.supportsToolsSource === "model") return true;
  // Provider defaults (including unmarked legacy true values) do not establish
  // that an individual routed/custom model accepts tool definitions.
  // Unknown routed/custom models must continue to work as plain text chats.
  return input.providerType !== "openrouter" && getProviderFamily(input.config) !== "openai-compatible";
};

export class AiSdkHarnessAdapter implements HarnessAdapter {
  readonly harnessType = "ai-sdk" as const;

  constructor(private readonly requestUserInput?: (request: RunUserInputRequest) => Promise<RunUserInputAnswers>) {}

  async run(
    input: RunExecutionRequest,
    toolContext: HarnessToolContext,
    onChunk: (chunk: HarnessRunChunk) => void,
    signal: AbortSignal,
  ): Promise<{ summary: string; responseId: string | null; usage: RunTokenUsage }> {
    assertOpenRouterAttachmentCompatibility(input);
    const isChat = input.isChat === true;
    const providerFamily = getProviderFamily(input.config);
    const chatToolsSupported = supportsOptionalChatTools(input);
    const devLogger = createDevLogger({
      logDirPath: input.devLogging?.logDirPath,
      runId: input.runId,
      providerType: input.providerType,
      modelId: input.modelId,
      sessionType: isChat ? "chat" : "run",
    });
    const model = createLanguageModel(input, devLogger.enabled ? devLogger : undefined);
    const providerOptions = input.providerType === "openrouter"
      ? buildOpenRouterProviderOptions(input.providerOptions)
      : buildAiSdkProviderOptions(
          providerFamily,
          input.modelId,
          input.providerOptions,
          input.modelConfig,
          input.runId,
        );
    const openAiChatTools =
      isChat && chatToolsSupported && input.providerType === "ai-sdk" && providerFamily === "openai"
        ? {
            code_interpreter: createConfiguredOpenAiProvider(input, devLogger.enabled ? devLogger : undefined).tools.codeInterpreter(),
          }
        : undefined;
    const startingMessages = buildAiSdkStartingMessages(input, isChat, Boolean(openAiChatTools));

    if (!isChat) {
      onChunk({
        type: "status",
        value: `Starting ${input.mode} run in ${input.worktreePath}`,
      });
    } else {
      onChunk({
        type: "status",
        value: "Starting chat",
      });
    }

    const persistedMessages = [...startingMessages];
    let accumulatedUsage: RunTokenUsage = { inputTokens: 0, outputTokens: 0 };
    let completedToolRounds = 0;

    const mutationState = { successfulCalls: 0, sideEffectCalls: 0 };
    const runTools = createAiSdkRunTools(input, toolContext, isChat, onChunk, mutationState);
    // A chat offers skills and the app's theme tools; its questions go through request_user_input below.
    const chatSkillTools = Object.fromEntries(Object.entries(runTools).filter(([name]) => name === "buildwarden_load_skill" || name === "buildwarden_read_skill_resource" || isThemeToolName(name)));
    const tools: ToolSet = { ...(!isChat ? runTools : chatToolsSupported ? chatSkillTools : {}), ...(isChat ? openAiChatTools : {}) };
    if (this.requestUserInput && (!isChat || chatToolsSupported)) {
      const requestInput = this.requestUserInput;
      tools.request_user_input = tool({
        description: "Ask the user one to four questions with clickable choices or a free-text answer. Wait for their answers before continuing.",
        inputSchema: jsonSchema<{ questions: RunUserInputRequest["questions"] }>(USER_INPUT_TOOL_SCHEMA),
        execute: async ({ questions }) => {
          signal.throwIfAborted();
          mutationState.sideEffectCalls += 1;
          return { answers: await requestInput({ questions: parseUserInputQuestions(questions), title: "Question" }) };
        },
      });
    }

    let latestResponseId: string | null = null;
    let reportedServedModel: string | undefined;
    const streamOutId = crypto.randomUUID();
    const streamState = new AiSdkRunStreamState(onChunk, streamOutId);

    let maxSteps: number = MODE_POLICIES[input.mode].maxToolRounds;
    if (isChat) maxSteps = Object.keys(tools).length > 0 ? 6 : 1;
    let attemptOutputRevision = 0;
    let attemptSideEffectSnapshot = 0;
    const result = await withProviderRetry(
      isChat ? "chat request" : "agent run",
      signal,
      onChunk,
      async () => {
        attemptOutputRevision = streamState.outputRevision;
        attemptSideEffectSnapshot = mutationState.sideEffectCalls;
        const { instructions: attemptInstructions, messages: attemptMessages } = splitSystemMessagesIntoInstructions(
          persistedMessages as Array<Record<string, unknown>>,
        );
        const requestInstructions = attemptInstructions
          ? buildInstructionsForFamily(providerFamily, attemptInstructions)
          : undefined;
        const remainingSteps = Math.max(1, maxSteps - completedToolRounds);
        const streamResult = streamText({
          model,
          ...(requestInstructions ? { instructions: requestInstructions as never } : {}),
          messages: attemptMessages as never,
          ...(Object.keys(tools).length > 0 ? { tools } : {}),
          ...(providerOptions ? { providerOptions: providerOptions as never } : {}),
          // withProviderRetry retries this request; retries inside the SDK as well would multiply the attempts.
          maxRetries: 0,
          stopWhen: stepCountIs(remainingSteps),
          abortSignal: signal,
          prepareStep: ({ messages: stepMessages }) => {
            const currentMessages = stepMessages as unknown as Array<Record<string, unknown>>;
            const pruneResult = pruneOldToolOutputs(currentMessages);
            if (pruneResult.prunedToolOutputs > 0) {
              onChunk({
                type: "status",
                value: `Compacted ${String(pruneResult.prunedToolOutputs)} old tool output${
                  pruneResult.prunedToolOutputs === 1 ? "" : "s"
                } (~${String(Math.round(pruneResult.prunedChars / APPROX_CHARS_PER_TOKEN))} tokens) to conserve context.`,
                metadata: { silent: true },
              });
            }
            const nextMessages =
              providerFamily === "anthropic" ? applyAnthropicCacheBreakpoints(pruneResult.messages) : pruneResult.messages;
            if (nextMessages === currentMessages) {
              return undefined;
            }
            return { messages: nextMessages as never };
          },
          onStepEnd: async (stepResult) => {
            accumulatedUsage = addUsage(accumulatedUsage, normalizeAiSdkTokenUsage(stepResult.usage, input.modelConfig));

            streamState.emitStepReasoning(stepResult.reasoningText);
            streamState.emitStepText(stepResult.text);

            const responseMessages = ((stepResult.response as { messages?: Array<Record<string, unknown>> })?.messages ?? []).map((message) => ({
              ...message,
            }));
            if (responseMessages.length > 0) {
              persistedMessages.push(...responseMessages);
            }

            latestResponseId = String((stepResult.response as { id?: string }).id ?? latestResponseId ?? "");
            // Routers such as OpenRouter answer with the model that served the step.
            const servedModel = (stepResult.response as { modelId?: string } | undefined)?.modelId?.trim();
            if (servedModel && servedModel !== reportedServedModel) {
              reportedServedModel = servedModel;
              onChunk(buildExecutedModelChunk(servedModel));
            }

            if (stepResult.toolCalls.length > 0) {
              // A finished tool round is kept: a transient error in a later step retries from here,
              // without repeating the round's output or its tool calls. Chats need this as much as
              // runs, because the SDK itself does not retry (maxRetries: 0).
              completedToolRounds += 1;
              attemptOutputRevision = streamState.outputRevision;
              attemptSideEffectSnapshot = mutationState.sideEffectCalls;
            }
            if (!isChat && stepResult.toolCalls.length > 0) {
              onChunk({
                type: "status",
                title: "Checkpoint updated",
                value: `Completed tool round with ${stepResult.toolCalls.length} tool call${stepResult.toolCalls.length === 1 ? "" : "s"}.`,
                metadata: {
                  silent: true,
                  checkpoint: true,
                  resumeCheckpoint: {
                    messages: persistedMessages,
                    round: stepResult.stepNumber + 1,
                    memo: `Completed tool round with ${stepResult.toolCalls.length} tool call${stepResult.toolCalls.length === 1 ? "" : "s"}.`,
                  },
                },
              });
            }

            for (const part of stepResult.content as Array<Record<string, unknown>>) {
              streamState.collectContainerFileReferences(part);
              streamState.collectUrlSource(part);
            }

            for (const file of stepResult.files) {
              streamState.rememberGeneratedFile(file);
            }

            onChunk({
              type: "status",
              value: "Usage updated.",
              metadata: {
                silent: true,
                usageTotals: accumulatedUsage,
              },
            });
          },
        });
        await streamState.process(streamResult.stream as AsyncIterable<Record<string, unknown>>);
        return streamResult;
      },
      () =>
        streamState.outputRevision === attemptOutputRevision &&
        mutationState.sideEffectCalls === attemptSideEffectSnapshot,
    );

    if (openAiChatTools) {
      let index = streamState.attachments.length + 1;
      for (const reference of streamState.containerFileReferences) {
        try {
          const attachment = await downloadOpenAiContainerFile(input, reference, index, devLogger.enabled ? devLogger : undefined);
          streamState.rememberGeneratedAttachment(attachment);
          index += 1;
        } catch (error) {
          streamState.recordFailedGeneratedFileDownload();
          devLogger?.log("OpenAI.container_file.download.error", {
            containerId: reference.containerId,
            fileId: reference.fileId,
            error: extractProviderErrorText(error),
          });
        }
      }
    }
    streamState.emitGeneratedFileResults();

    const finalText = typeof (result as { text?: PromiseLike<string> | string }).text !== "undefined"
      ? (await (result as { text: PromiseLike<string> | string }).text).trim()
      : "";

    streamState.emitFinalTextIfNeeded(isChat, finalText);
    streamState.emitSourceList();

    const reachedCodeToolRoundLimit =
      !isChat && input.mode === "code" && completedToolRounds >= MODE_POLICIES.code.maxToolRounds;
    if (reachedCodeToolRoundLimit && mutationState.successfulCalls === 0 && !streamState.outputText.trim() && !finalText) {
      throw new Error(
        `Code run reached the tool round limit (${String(MODE_POLICIES.code.maxToolRounds)}) before making any file edits. Try narrowing the task or using read_file with startLine/endLine to inspect large files in focused ranges.`,
      );
    }

    const generatedFileNoun = streamState.attachments.length === 1 ? "file" : "files";
    const generatedFileSummary =
      streamState.attachments.length > 0
        ? `Generated ${String(streamState.attachments.length)} ${generatedFileNoun}.`
        : "";
    const summary = streamState.answerText.trim() || finalText || generatedFileSummary || "No output returned from the provider.";

    onChunk({
      type: "status",
      value: isChat ? "Chat completed." : "AI SDK run completed.",
    });

    return {
      summary: summary.slice(0, 4000),
      responseId: latestResponseId,
      usage: accumulatedUsage,
    };
  }
}
