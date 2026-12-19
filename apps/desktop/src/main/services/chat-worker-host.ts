import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Worker } from "node:worker_threads";
import {
  APP_SETTING_KEYS,
  buildPriorChatCompletionMessagesFromSteps,
  type ChatAttachmentPayload,
  type ChatRecord,
  type ChatStepRecord,
  extractAttachmentPayloadsFromMetadata,
  getResponseSourceText,
  isThemeToolName,
  type ModelRecord,
  type NetworkProxyRuntimeConfig,
  type ProviderAccountRecord,
  type ProviderExecutionOptions,
  RUN_CHAT_CONTEXT_SOURCE,
  type RunTokenUsage,
  type RunToolResult,
  type RunUserInputAnswers,
} from "@buildwarden/shared";
import { getChatWorkspacePath } from "../chat-workspace";
import { getCompileCacheWorkerData } from "../compile-cache";
import { stepsBeforeLatestTurn } from "../provider-context-handoff";
import { providerReplaysChatHistory } from "../run-chat-context";
import { advanceUsageTracker, type UsageReportTracker } from "../token-usage-accounting";
import { AppService } from "./app-service";
import { requireKnownProvider } from "./provider-model-support";
import { parseMetadataRecord, runChunkEventType } from "./run-step-content";
import { type ChatWorkerChunkPayload, type ChatWorkerPayload, resetUsageBaselineForFreshSession } from "./worker-payloads";
import { WarmWorkerPool } from "./warm-worker-pool";

/** Runs a chat turn in a worker thread and records its output. */
export class ChatWorkerHost extends AppService<
  | "activeWorkers"
  | "chats"
  | "followUps"
  | "processes"
  | "runEvents"
  | "runWorkerOutput"
  | "skills"
  | "turnState"
  | "workspaceGuard"
> {
  readonly chatUserInputRequests = new Map<string, Set<string>>();
  private readonly chatWorkerPool = new WarmWorkerPool(2);

  disposeIdleChatWorkers(): Promise<void> {
    return this.chatWorkerPool.disposeAll();
  }

  async respondToChatUserInput(chatId: string, requestId: string, answers: RunUserInputAnswers): Promise<void> {
    const active = this.services.activeWorkers.chatWorkers.get(chatId);
    const pending = this.chatUserInputRequests.get(chatId);
    if (!active || active.cancelled || !pending?.has(requestId)) throw new Error("This question is no longer active.");
    const step = this.db.resolveChatUserInput(chatId, requestId, answers);
    pending.delete(requestId);
    active.worker.postMessage({ type: "user-input-response", requestId, answers });
    this.services.runEvents.emitChatEvent(chatId, {
      runId: chatId, type: "user-input-requested", title: step.title, content: step.content,
      metadata: JSON.parse(step.metadataJson) as Record<string, unknown>, createdAt: new Date().toISOString(), step,
    });
  }

  /** Chats reach only the theme tools; a failure is an answer the model can act on. */
  private executeChatHostTool(payload: Extract<ChatWorkerPayload, { type: "host-tool-request" }>): RunToolResult {
    const failure = (content: string): RunToolResult => ({ toolCallId: payload.callId, name: payload.toolName, ok: false, content });
    if (!isThemeToolName(payload.toolName) || !this.lifecycle.executeThemeTool) {
      return failure(`Chats cannot use ${payload.toolName}.`);
    }
    try {
      return this.lifecycle.executeThemeTool(payload.callId, payload.toolName, payload.arguments, { allowedFileRoot: null });
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  }

  private buildPriorChatMessages(chatSteps: readonly ChatStepRecord[]): Array<Record<string, unknown>> {
    const messages = chatSteps
      .flatMap((step) => {
        let metadata: Record<string, unknown> = {};
        try {
          metadata = JSON.parse(step.metadataJson || "{}") as Record<string, unknown>;
        } catch {
          /* ignore */
        }

        if (step.eventType === "log" && (metadata.source === "user" || metadata.source === RUN_CHAT_CONTEXT_SOURCE)) {
          const attachments = extractAttachmentPayloadsFromMetadata(metadata, this.db.resolveAttachmentBlob);
          return [{
            role: "user",
            content: step.content,
            ...(attachments.length > 0 ? { attachments } : {}),
          }];
        }

        if (step.eventType === "user-input-requested" && metadata.requestStatus === "resolved") {
          return [{ role: "user", content: `Answers to the assistant's questions: ${JSON.stringify({ questions: metadata.userInputQuestions, answers: metadata.userInputAnswers })}` }];
        }

        if (step.eventType === "output") {
          if (metadata.assistantKind === "reasoning" || metadata.assistantKind === "image" || step.title === "Reasoning") {
            return [];
          }
          return [{ role: "assistant", content: getResponseSourceText(step, metadata) }];
        }

        return [];
      });
    if (messages.length > 0 && messages[messages.length - 1]?.role === "user") {
      messages.pop();
    }
    return messages;
  }

  private async handleChatWorkerChunk(
    chat: ChatRecord,
    _provider: ProviderAccountRecord,
    _model: ModelRecord,
    payload: ChatWorkerChunkPayload,
    streamingStepIds: Map<string, string>,
    usageTracker: UsageReportTracker,
  ): Promise<void> {
    if (payload.chunk.metadata?.skillEvent === true) this.services.skills.skillService.recordEvent("chat", chat.id, payload.chunk.metadata);
    const eventType = runChunkEventType(payload.chunk.type);
    const usageTotals =
      typeof payload.chunk.metadata?.usageTotals === "object" && payload.chunk.metadata.usageTotals
        ? (payload.chunk.metadata.usageTotals as Partial<RunTokenUsage>)
        : null;
    resetUsageBaselineForFreshSession(usageTracker, payload.chunk.metadata);
    if (usageTotals) this.applyChatWorkerUsageUpdate(chat, usageTotals, usageTracker);
    await this.services.turnState.persistFailedTurnAccounting("chat", chat.id, _provider, _model.modelId, payload.chunk.metadata);
    const replaceableChunk =
      payload.chunk.type === "message" ||
      payload.chunk.type === "tool-result" ||
      payload.chunk.type === "tool-progress";
    const streamId = replaceableChunk && typeof payload.chunk.metadata?.streamId === "string"
      ? payload.chunk.metadata.streamId
      : null;
    const shouldReplace = replaceableChunk && payload.chunk.metadata?.replace === true && streamId;

    let persistedStep: ChatStepRecord;
    if (shouldReplace) {
      const existingStepId = streamingStepIds.get(streamId);
      if (existingStepId) {
        persistedStep = this.db.updateChatStep(existingStepId, {
          title: payload.chunk.title ?? "Agent output",
          content: payload.chunk.value,
          metadataJson: JSON.stringify(payload.chunk.metadata ?? {}),
        });
      } else {
        const step = await this.services.runEvents.appendChatEvent(chat.id, eventType, payload.chunk.title ?? "Agent output", payload.chunk.value, payload.chunk.metadata);
        streamingStepIds.set(streamId, step.id);
        persistedStep = step;
      }
    } else {
      persistedStep = await this.services.runEvents.appendChatEvent(chat.id, eventType, payload.chunk.title ?? "Agent output", payload.chunk.value, payload.chunk.metadata);
    }
    this.services.runEvents.emitChatEvent(chat.id, {
      runId: chat.id,
      type: eventType,
      title: payload.chunk.title ?? "Agent output",
      content: payload.chunk.value,
      metadata: payload.chunk.metadata,
      createdAt: new Date().toISOString(),
      step: persistedStep,
    });
  }

  private applyChatWorkerUsageUpdate(
    chat: ChatRecord,
    usageTotals: Partial<RunTokenUsage> | null,
    tracker: UsageReportTracker,
  ): ChatRecord {
    if (!usageTotals) return this.db.getChat(chat.id);
    let currentChat = this.db.getChat(chat.id);
    const projectId = currentChat.runId ? this.db.getRun(currentChat.runId).projectId : null;
    for (const delta of advanceUsageTracker(tracker, usageTotals)) {
      currentChat = this.db.recordChatTokenUsage(currentChat.id, projectId, delta.inputTokensDelta, delta.outputTokensDelta, delta.attribution);
    }
    return currentChat;
  }

  async startChatWorker(
    chat: ChatRecord,
    provider: ProviderAccountRecord,
    model: ModelRecord,
    apiKey: string,
    networkProxy: NetworkProxyRuntimeConfig | undefined,
    promptOverride?: string,
    attachments?: ChatAttachmentPayload[],
    providerOptions?: ProviderExecutionOptions,
    skillPrompt?: string,
    nativeCommand?: boolean,
  ): Promise<Worker> {
    this.services.activeWorkers.requireAgentWorkersAvailable();
    requireKnownProvider(provider);
    const parentRun = chat.runId ? this.db.getRun(chat.runId) : undefined;
    if (parentRun) this.services.skills.skillService.inheritSelection("chat", chat.id, parentRun.id);
    const skills = {
      snapshot: await this.services.skills.prepareSessionSkills("chat", chat.id, skillPrompt ?? chat.prompt, parentRun?.projectId),
      storePath: this.services.skills.skillService.storePath,
      recovering: false,
    };
    this.services.activeWorkers.requireAgentWorkersAvailable();
    const workerPath = join(dirname(fileURLToPath(import.meta.url)), "chat-worker.js");
    // Only this app-owned directory is eligible for inline local chat images.
    const chatWorkspace = getChatWorkspacePath(this.db.getFilePath(), chat.id);
    this.services.workspaceGuard.requireWorkspaceNotRestoring(chatWorkspace);
    mkdirSync(chatWorkspace, { recursive: true });
    this.db.closeChatUserInputRequests(chat.id);
    const pendingInputs = new Set<string>();
    this.chatUserInputRequests.set(chat.id, pendingInputs);
    const streamingStepIds = new Map<string, string>();
    // Read once without display-only response-image hydration; prior builders prefer responseSourceText.
    const chatSteps = this.db.getStoredChatSteps(chat.id);
    // The worker starts after the current user turn was persisted; judge the session on the history before it.
    const nativeSession = this.services.turnState.resolveChatNativeSession(chat, provider, stepsBeforeLatestTurn(chatSteps));
    const usageTracker = this.services.runWorkerOutput.initialUsageReportTracker(provider, chatSteps, nativeSession.session !== null, model);
    const settings = this.db.getSettings();
    const devModeEnabled = settings[APP_SETTING_KEYS.enableDevMode] === "true";
    if (devModeEnabled) {
      mkdirSync(this.logDirPath, { recursive: true });
    }
    const workerRequest = {
      runId: chat.id,
      worktreePath: chatWorkspace,
      mode: "ask" as const,
      prompt: promptOverride ?? chat.prompt,
      providerType: provider.providerType,
      modelId: model.modelId,
      apiKey,
      apiBaseUrl: model.baseUrlOverride ?? provider.apiBaseUrl,
      previousResponseId: nativeSession.previousResponseId,
      providerSessionRuntime: nativeSession.session,
      config: JSON.parse(provider.configJson || "{}") as Record<string, unknown>,
      modelConfig: JSON.parse(model.configJson || "{}") as Record<string, unknown>,
      modelCapabilities: parseMetadataRecord(model.capabilitiesJson),
      providerOptions,
      ...(networkProxy ? { networkProxy } : {}),
      skills,
      isChat: true,
      // A chat is about the user's own questions, which include the app's look.
      themeToolsEnabled: Boolean(this.lifecycle.executeThemeTool),
      ...(nativeCommand ? { nativeCommand: true } : {}),
      attachments: attachments ?? [],
      priorMessages: providerReplaysChatHistory(provider.providerType)
        ? this.buildPriorChatMessages(chatSteps)
        : [],
      priorChatMessages: buildPriorChatCompletionMessagesFromSteps(chatSteps),
      ...(devModeEnabled ? { devLogging: { logDirPath: this.logDirPath } } : {}),
    };
    const { worker, reused } = this.chatWorkerPool.acquire(
      workerPath,
      { ...getCompileCacheWorkerData() },
      workerRequest,
    );

    this.db.updateChatStatus(chat.id, "running");
    // As with runs, keep streamed steps slim while sending the authoritative status transition once.
    this.services.runEvents.emitChatEvent(chat.id, {
      runId: chat.id,
      type: "status",
      title: "Chat started",
      content: "The assistant is responding.",
      createdAt: new Date().toISOString(),
    });

    let settled = false;

    const releaseChatWorker = () => {
      if (this.services.activeWorkers.chatWorkers.get(chat.id)?.worker === worker) {
        this.services.activeWorkers.chatWorkers.delete(chat.id);
      }
      this.chatUserInputRequests.delete(chat.id);
      try {
        this.db.closeChatUserInputRequests(chat.id);
      } catch (closeError) {
        this.logControllerError("Could not close chat user-input requests.", closeError, { chatId: chat.id });
      }
    };

    const saveFinalChatEvent = async (
      type: "status" | "error",
      title: string,
      content: string,
      metadata?: Record<string, unknown>,
    ): Promise<void> => {
      try {
        const step = await this.services.runEvents.appendChatEvent(chat.id, type, title, content, metadata);
        this.services.runEvents.emitChatEvent(chat.id, {
          runId: chat.id,
          type,
          title: step.title,
          content,
          ...(metadata ? { metadata } : {}),
          createdAt: step.createdAt,
          step,
        });
      } catch (appendError) {
        this.logControllerError("Could not save the final event of a chat.", appendError, { chatId: chat.id });
        this.services.runEvents.emitChatEvent(chat.id, {
          runId: chat.id,
          type,
          title,
          content,
          ...(metadata ? { metadata } : {}),
          createdAt: new Date().toISOString(),
        });
      }
    };

    const settleUnexpectedFailure = async (title: string, errorMessage: string) => {
      if (settled) return;
      const active = this.services.activeWorkers.chatWorkers.get(chat.id);
      if (active?.worker !== worker || active.cancelled) return;
      settled = true;
      try {
        this.db.updateChatStatus(chat.id, "failed", { errorMessage, finishedAt: new Date().toISOString() });
        await saveFinalChatEvent("error", title, errorMessage);
      } finally {
        releaseChatWorker();
      }
    };

    const handleWorkerMessage = async (message: unknown) => {
      const payload = message as ChatWorkerPayload;
      if (payload.type === "steer-result") {
        this.services.followUps.settleFollowUpSteer(payload);
        return;
      }
      if (payload.type === "process-spawned") {
        this.services.processes.ownedProcesses.registerSpawn({ kind: "chat", id: chat.id }, payload, chatWorkspace);
        return;
      }

      const active = this.services.activeWorkers.chatWorkers.get(chat.id);
      if (active?.worker !== worker || active.cancelled) {
        if (payload.type === "chunk" && payload.deliveryId !== undefined) worker.postMessage({ type: "chunk-ack", deliveryId: payload.deliveryId });
        return;
      }

      if (payload.type === "host-tool-request") {
        worker.postMessage({ type: "host-tool-response", callId: payload.callId, result: this.executeChatHostTool(payload) });
        return;
      }

      if (payload.type === "user-input-request") {
        if (this.services.activeWorkers.chatWorkers.get(chat.id)?.worker !== worker) return;
        const metadata = {
          ...payload.metadata, requestKind: "user-input", requestStatus: "opened",
          userInputRequestId: payload.requestId, userInputQuestions: payload.questions ?? [],
        };
        const step = await this.services.runEvents.appendChatEvent(chat.id, "user-input-requested", payload.title || "Question",
          payload.content || "", metadata);
        pendingInputs.add(payload.requestId);
        this.services.runEvents.emitChatEvent(chat.id, {
          runId: chat.id, type: "user-input-requested", title: step.title, content: step.content,
          metadata, createdAt: step.createdAt, step,
        });
        return;
      }

      if (payload.type === "chunk") {
        try {
          await this.handleChatWorkerChunk(chat, provider, model, payload, streamingStepIds, usageTracker);
        } finally {
          if (payload.deliveryId !== undefined) worker.postMessage({ type: "chunk-ack", deliveryId: payload.deliveryId });
        }
        return;
      }

      if (payload.type === "done") {
        if (settled) return;
        settled = true;
        let completed = false;
        try {
          let completionMetadata: { inputTokens: number; outputTokens: number; usageTotals: typeof payload.result.usage };
          try {
            const currentChat = this.applyChatWorkerUsageUpdate(chat, payload.result.usage, usageTracker);
            const nextInputTokens = currentChat.inputTokens;
            const nextOutputTokens = currentChat.outputTokens;
            if (this.services.activeWorkers.chatWorkers.get(chat.id)?.carriesRunContext) this.services.chats.markRunContextDelivered(chat);
            if (payload.result.providerSessionRuntime) {
              this.services.turnState.upsertProviderSessionRuntime("chat", chat.id, provider, model.modelId, payload.result.providerSessionRuntime);
            }
            this.db.updateChatStatus(chat.id, "completed", {
              lastProviderResponseId: payload.result.responseId,
              inputTokens: nextInputTokens,
              outputTokens: nextOutputTokens,
              finishedAt: new Date().toISOString(),
            });
            completed = true;
            completionMetadata = {
              inputTokens: nextInputTokens,
              outputTokens: nextOutputTokens,
              usageTotals: payload.result.usage,
            };
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.logControllerError("Could not settle a finished chat turn.", error, { chatId: chat.id });
            this.db.updateChatStatus(chat.id, "failed", {
              errorMessage,
              finishedAt: new Date().toISOString(),
            });
            await saveFinalChatEvent("error", "Chat failed", errorMessage);
            return;
          }
          await saveFinalChatEvent("status", "Chat completed", "Chat completed successfully.", completionMetadata);
        } finally {
          releaseChatWorker();
          detachListeners();
          await this.chatWorkerPool.release(worker, completed);
        }
        if (completed) this.services.followUps.dispatchQueuedFollowUpsInBackground("chat", chat.id);
        return;
      }

      if (payload.type === "error") {
        if (settled) return;
        settled = true;
        try {
          this.logControllerError("Chat worker reported an error payload.", payload.error, {
            chatId: chat.id,
            status: "failed",
          });
          this.db.updateChatStatus(chat.id, "failed", {
            errorMessage: payload.error,
            finishedAt: new Date().toISOString(),
          });
          await saveFinalChatEvent("error", "Chat failed", payload.error);
        } finally {
          releaseChatWorker();
          detachListeners();
          await this.chatWorkerPool.release(worker, false);
        }
      }
    };

    const onMessage = (message: unknown) => {
      void handleWorkerMessage(message).catch((error) => {
        this.logControllerError("Chat worker message handler failed.", error, { chatId: chat.id });
      });
    };

    const onError = (error: Error) => {
      this.logControllerError("Chat worker emitted a thread error.", error, { chatId: chat.id });
      detachListeners();
      void settleUnexpectedFailure("Worker error", error.message).catch((settleError) => {
        this.logControllerError("Chat worker error handler failed.", settleError, { chatId: chat.id });
      });
    };

    const onExit = (code: number) => {
      detachListeners();
      if (settled) return;
      const message = `The chat worker exited with code ${String(code)} before it reported a result.`;
      this.logControllerError("Chat worker exited without reporting a result.", message, { chatId: chat.id, code });
      void settleUnexpectedFailure("Chat failed", message).catch((settleError) => {
        this.logControllerError("Chat worker exit handler failed.", settleError, { chatId: chat.id });
      });
    };

    const detachListeners = () => {
      if (typeof worker.off === "function") {
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      }
    };

    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
    if (reused) {
      worker.postMessage({ type: "start", request: workerRequest, acknowledgeChunks: true });
    }

    return worker;
  }
}
