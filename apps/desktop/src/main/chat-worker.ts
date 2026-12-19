import { flushCompileCacheSafely } from "./compile-cache";
import { parentPort, workerData } from "node:worker_threads";
import type {
  ApprovalRequester,
  ChatAttachmentPayload,
  HarnessAdapter,
  HarnessRunChunk,
  RunExecutionRequest,
  RunToolCall,
  RunToolResult,
  RunUserInputAnswers,
  RunUserInputRequest,
} from "@buildwarden/shared";
import { randomUUID } from "node:crypto";
import { isSteerOutcomeUnknownError, isThemeToolName, requestOneTimeApproval } from "@buildwarden/shared";
import { createUserInputToolContext } from "./user-input-tool";
import { THEME_TOOLS } from "./design-theme-service";
import { PendingHostToolRequests } from "./pending-host-tool-requests";
import { createHarnessAdapter } from "./harness-adapters";
import { logError, logInfo } from "./logger";
import { createResponseImageEmbedder } from "./response-images";
import { createResponseChunkStream } from "./response-chunk-stream";
import { prepareChatWorkspaceSession } from "./chat-session-migration";
import { createSkillRuntime, SKILL_TOOL_NAMES } from "./skill-runtime";
import { loadAiSdkProvider } from "./provider-modules";
import { authorizeShellCommand } from "./run-tools";
import { reportWorkerSpawnedProcesses } from "./worker-process-reporting";

interface ChatWorkerInput {
  request?: RunExecutionRequest;
  acknowledgeChunks?: boolean;
  pooled?: boolean;
}

type ChatWorkerMessage =
  | { type: "start"; request: RunExecutionRequest; acknowledgeChunks?: boolean }
  | { type: "shutdown" }
  | { type: "chunk-ack"; deliveryId: number }
  | { type: "cancel" }
  | { type: "user-input-response"; requestId: string; answers: RunUserInputAnswers }
  | { type: "host-tool-response"; callId: string; result?: RunToolResult; error?: string }
  | { type: "steer"; requestId: string; prompt: string; attachments?: ChatAttachmentPayload[] };

interface ActiveChatTurn {
  onMessage: (message: Exclude<ChatWorkerMessage, { type: "start" | "shutdown" }>) => void;
}

const port = parentPort;

if (!port) {
  throw new Error("chat-worker requires a parent port.");
}

reportWorkerSpawnedProcesses((message) => port.postMessage(message));

let activeTurn: ActiveChatTurn | null = null;

const runChatTurn = (request: RunExecutionRequest, acknowledgeChunks?: boolean): void => {
  const controller = new AbortController();
  const chunks = createResponseChunkStream(createResponseImageEmbedder(request.worktreePath), (chunk, deliveryId) => {
    port.postMessage({ type: "chunk", chunk, deliveryId });
    // A development rebuild can start a new worker from an older, still-open host.
    if (!acknowledgeChunks) queueMicrotask(() => chunks.acknowledge(deliveryId));
  });
  const pendingInputs = new Map<string, { resolve: (answers: RunUserInputAnswers) => void; reject: (error: Error) => void }>();
  const pendingHostTools = new PendingHostToolRequests<RunToolResult>();
  let activeHarness: HarnessAdapter | null = null;

  const steerActiveTurn = (requestId: string, prompt: string, attachments: ChatAttachmentPayload[] | undefined) => {
    const steer = activeHarness?.steer?.bind(activeHarness);
    const pending = steer
      ? steer({ prompt, ...(attachments?.length ? { attachments } : {}) })
      : Promise.reject(new Error("This provider cannot take messages during a turn."));
    void pending.then(
      () => port.postMessage({ type: "steer-result", requestId }),
      (error: unknown) => port.postMessage({
        type: "steer-result",
        requestId,
        error: error instanceof Error ? error.message : "The running turn could not take the message.",
        outcomeUnknown: isSteerOutcomeUnknownError(error),
      }),
    );
  };

  const turn: ActiveChatTurn = {
    onMessage(message) {
      if (message.type === "chunk-ack") {
        chunks.acknowledge(message.deliveryId);
      } else if (message.type === "steer") {
        steerActiveTurn(message.requestId, message.prompt, message.attachments);
      } else if (message.type === "cancel") {
        controller.abort();
        for (const pending of pendingInputs.values()) pending.reject(new Error("Chat cancelled."));
        pendingInputs.clear();
        pendingHostTools.rejectAll(new Error("Chat cancelled."));
      } else if (message.type === "host-tool-response") {
        if (message.result) pendingHostTools.resolve(message.callId, message.result);
        else pendingHostTools.reject(message.callId, new Error(message.error || "The BuildWarden host tool failed."));
      } else {
        const pending = pendingInputs.get(message.requestId);
        pendingInputs.delete(message.requestId);
        pending?.resolve(message.answers);
      }
    },
  };
  activeTurn = turn;

  const requestUserInput = async (userRequest: RunUserInputRequest): Promise<RunUserInputAnswers> => {
    await chunks.drain();
    controller.signal.throwIfAborted();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      pendingInputs.set(requestId, { resolve, reject });
      port.postMessage({ ...userRequest, type: "user-input-request", requestId });
    });
  };

  let turnClosed = false;
  const postChunk = (chunk: HarnessRunChunk) => {
    if (turnClosed || activeTurn !== turn) return;
    chunks.post(chunk);
  };
  const chatToolContext = createUserInputToolContext(requestUserInput);

  /** Theme tools change the app itself, so the main process runs them, as it does for runs. */
  const executeHostTool = async (call: RunToolCall): Promise<RunToolResult> => {
    await chunks.drain();
    controller.signal.throwIfAborted();
    const response = pendingHostTools.create(call.id);
    port.postMessage({ type: "host-tool-request", callId: call.id, toolName: call.name, arguments: call.arguments });
    return response;
  };
  const hostTools = request.themeToolsEnabled ? THEME_TOOLS : [];

  const requestChatShellApproval: ApprovalRequester = async (command, options) => {
    if (controller.signal.aborted) return "deny";
    // Non-shell tools must never borrow permission from a matching command allowlist.
    if (!options?.approvalKey) {
      try {
        await authorizeShellCommand(command, { shellAllowlistExtra: request.shellAllowlistExtra });
        return controller.signal.aborted ? "deny" : "allow-once";
      } catch {
        // The provider's requested command needs an explicit, one-time decision.
      }
    }
    return await requestOneTimeApproval(requestUserInput, {
      title: options?.approvalKey ? "Tool approval" : "Command approval",
      details: command,
      metadata: { provider: request.providerType, command, approvalKey: options?.approvalKey },
    }, controller.signal) ? "allow-once" : "deny";
  };

  void (async () => {
    try {
      logInfo("Chat worker started.", {
        runId: request.runId,
        providerType: request.providerType,
      });
      const harness = await createHarnessAdapter(request.providerType, {
        // Codex has a native approval bridge through requestUserInput, including the
        // command, reason and permission scope. Keep those details instead of routing
        // its requests through the command-only callback.
        requestShellApproval: request.providerType === "codex-cli" ? undefined : requestChatShellApproval,
        requestUserInput,
      });
      activeHarness = harness;
      flushCompileCacheSafely();
      controller.signal.throwIfAborted();
      const supportsSkillTools = request.providerType !== "ai-sdk" && request.providerType !== "openrouter"
        || (await loadAiSdkProvider()).supportsOptionalChatTools(request);
      const skills = await createSkillRuntime(request.skills, postChunk, supportsSkillTools);
      const result = await harness.run(
        {
          ...prepareChatWorkspaceSession(request),
          isChat: true,
          repoContext: skills.context || undefined,
        },
        {
          tools: [...chatToolContext.tools, ...hostTools, ...skills.tools.tools],
          executeTool: (call) => SKILL_TOOL_NAMES.some((name) => name === call.name)
            ? skills.tools.executeTool(call)
            : request.themeToolsEnabled && isThemeToolName(call.name) ? executeHostTool(call) : chatToolContext.executeTool(call),
        },
        postChunk,
        controller.signal,
      );
      turnClosed = true;
      await chunks.drain();
      flushCompileCacheSafely();
      if (activeTurn === turn) activeTurn = null;
      activeHarness = null;
      port.postMessage({ type: "done", result });
    } catch (error) {
      turnClosed = true;
      await chunks.drain();
      logError("Chat worker failed.", {
        runId: request.runId,
        providerType: request.providerType,
        error,
      });
      flushCompileCacheSafely();
      if (activeTurn === turn) activeTurn = null;
      activeHarness = null;
      port.postMessage({
        type: "error",
        error: error instanceof Error ? error.message : "Unknown worker error",
      });
    }
  })();
};

port.on("message", (message: ChatWorkerMessage) => {
  if (message.type === "start") {
    runChatTurn(message.request, message.acknowledgeChunks);
    return;
  }
  if (message.type === "shutdown") {
    flushCompileCacheSafely();
    process.exit(0);
  }
  activeTurn?.onMessage(message);
});

const initial = workerData as ChatWorkerInput | undefined;
if (initial?.request) {
  runChatTurn(initial.request, initial.acknowledgeChunks);
}
