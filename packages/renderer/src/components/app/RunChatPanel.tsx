import { notifyError } from "../../lib/app-dialogs";
import { revealRenderedResponse } from "../../lib/response-citation";
import { useLatestRef } from "../../lib/use-latest-ref";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  appendChatAttachmentFiles,
  type ChatDetail,
  type ChatEvent,
  type FollowUpDelivery,
  type KeyboardShortcutId,
  type ModelExecutionProfile,
  type ProviderExecutionOptions,
  type ProviderType,
  type UnifiedProviderFamily,
} from "@buildwarden/shared";
import { MessagesSquare } from "lucide-react";
import { readFilesAsChatPayloads } from "../../lib/read-chat-attachments";
import { buildVisibleConversationHistory, CONTEXT_HISTORY_INTERVAL_MS } from "../../lib/context-window-estimate";
import { useThrottledValue } from "../../lib/use-throttled-value";
import { ChatAttachmentPicker } from "./ChatAttachmentPicker";
import { isVisibleChatStep } from "../../lib/chat-transcript";
import { ChatTranscript } from "./ChatTranscript";
import { RunComposer } from "./RunComposer";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { buildRunReasoningInput } from "./app-model";
import { applyLiveChatEventToDetail, chatEventNeedsDetailRefresh, mergeOrderedRecords, mergeRefreshedHistoryPage, readQueuedFollowUpsFromEvent } from "../../lib/live-state";
import { Button } from "../ui/button";
import { useChatFollowUpQueue } from "../../lib/use-chat-follow-up-queue";
import { FollowUpQueuePanel } from "./FollowUpQueuePanel";
import { useComposerDraftControls } from "../../lib/use-composer-draft";
import { ComposerDraftPrompt } from "./ComposerDraftPrompt";
import { useResponseCitation } from "../../lib/use-response-citation";
import { ComposerDraftStatus } from "./ComposerDraftStatus";

import { parseStepMetadataJson as safeParseMetadata } from "../../lib/parse-step-metadata";

interface RunChatPanelModelOption {
  id: string;
  label: string;
  modelId: string;
  providerType: ProviderType;
  providerFamily: UnifiedProviderFamily | null;
  executionProfile?: ModelExecutionProfile;
}

interface RunChatPanelProps {
  runId: string;
  projectId: string;
  /** Model preselected for the first message; falls back to the first option. */
  defaultModelId: string;
  modelOptions: RunChatPanelModelOption[];
  keyboardShortcuts: Record<KeyboardShortcutId, string>;
}

/**
 * Run-scoped Q&A chat rendered as a secondary panel in the run detail view.
 * Reuses the standalone chat pipeline; the chat is created lazily on first send
 * and seeded with the run's output + diff in a hidden context step.
 */
export const RunChatPanel = ({ runId, projectId, defaultModelId, modelOptions, keyboardShortcuts }: RunChatPanelProps) => {
  const [detail, setDetail] = useState<ChatDetail | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [pendingOptimisticStep, setPendingOptimisticStep] = useState<ChatDetail["steps"][number] | null>(null);
  const draft = useComposerDraftControls("run-chat", runId);
  const { setPrompt, files, setFiles } = draft;
  const [selectedModelId, setSelectedModelId] = useState(defaultModelId);
  const [selectedReasoningEffort, setSelectedReasoningEffort] = useState("auto");
  const [selectedAnthropicEffort, setSelectedAnthropicEffort] = useState("auto");
  const [selectedExecutionMode, setSelectedExecutionMode] = useState("auto");
  const sending = draft.submitting;
  const transcriptRef = useRef<HTMLDivElement>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const revealTranscriptResponseRef = useRef<((stepId: string) => boolean) | null>(null);
  const chatIdRef = useLatestRef<string | null>(detail?.chat.id ?? null);
  const loadRequestRef = useRef(0);
  const historyRequestRef = useRef(0);
  const activeLoadRequestRef = useRef<number | null>(null);
  const liveEventRevisionRef = useRef(0);
  const recentLiveEventsRef = useRef<Array<{ revision: number; event: ChatEvent }>>([]);
  const suppressNextAutoScrollRef = useRef(false);

  const buildwarden = useBuildWardenClient();


  const isChatActive = detail ? ["queued", "preparing", "running"].includes(detail.chat.status) : Boolean(pendingOptimisticStep);
  const readOnly = !buildwarden.capabilities.chatMutations;
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const citeResponse = useResponseCitation(draft, promptInputRef, readOnly);
  const followUpQueue = useChatFollowUpQueue({
    chatId: detail?.chat.id ?? null,
    serverQueue: detail?.queuedFollowUps,
    active: isChatActive,
    providerType: modelOptions.find((option) => option.id === detail?.chat.modelId)?.providerType,
  });

  useEffect(() => {
    if (modelOptions.some((option) => option.id === selectedModelId)) {
      return;
    }
    setSelectedModelId(modelOptions[0]?.id ?? "");
  }, [modelOptions, selectedModelId]);

  const loadRunChat = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    activeLoadRequestRef.current = requestId;
    const revisionAtStart = liveEventRevisionRef.current;
    try {
      let next = await buildwarden.getRunChat(runId);
      if (loadRequestRef.current !== requestId) return;
      const sawRunChatCreation = next === null && recentLiveEventsRef.current.some(({ revision, event }) =>
        revision > revisionAtStart && event.chat?.runId === runId);
      if (sawRunChatCreation) {
        // The first response raced creation on another client. Keep the request active so any
        // subsequent events remain buffered, then perform one authoritative follow-up read.
        next = await buildwarden.getRunChat(runId);
        if (loadRequestRef.current !== requestId) return;
      }
      const revisionAtCompletion = liveEventRevisionRef.current;
      const merged = next
        ? recentLiveEventsRef.current
            .filter(({ revision, event }) => revision > revisionAtStart && event.chatId === next.chat.id)
            .reduce((current, { event }) => applyLiveChatEventToDetail(current, event), next)
        : null;
      recentLiveEventsRef.current = recentLiveEventsRef.current.filter(({ revision }) => revision > revisionAtCompletion);
      chatIdRef.current = merged?.chat.id ?? null;
      setDetail((current) => {
        if (!merged || !current || current.chat.id !== merged.chat.id) return merged;
        const mergedHistory = mergeRefreshedHistoryPage(current, merged);
        return { ...merged, steps: mergedHistory.steps, historyPage: mergedHistory.historyPage };
      });
    } finally {
      if (activeLoadRequestRef.current === requestId) activeLoadRequestRef.current = null;
    }
  }, [buildwarden, chatIdRef, runId]);

  const loadEarlierHistory = useCallback(async () => {
    const chatId = detail?.chat.id;
    const page = detail?.historyPage;
    if (!chatId || !page?.hasMore || !page.beforeCursor || loadingEarlier) return;
    const container = transcriptRef.current;
    const previousHeight = container?.scrollHeight ?? 0;
    const previousTop = container?.scrollTop ?? 0;
    const request = { beforeCursor: page.beforeCursor, snapshotRevision: page.snapshotRevision };
    const requestId = ++historyRequestRef.current;
    suppressNextAutoScrollRef.current = true;
    setLoadingEarlier(true);
    try {
      const result = await buildwarden.getEarlierChatHistory(chatId, request);
      if (historyRequestRef.current !== requestId) return;
      if (result.stale) {
        await loadRunChat();
        return;
      }
      setDetail((current) =>
        current?.chat.id === chatId && current.historyPage?.beforeCursor === request.beforeCursor
          ? { ...current, steps: mergeOrderedRecords(current.steps, result.steps), historyPage: result.page }
          : current,
      );
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      const currentContainer = transcriptRef.current;
      if (currentContainer) {
        currentContainer.scrollTop = previousTop + (currentContainer.scrollHeight - previousHeight);
      }
    } catch (e) {
      notifyError(e instanceof Error ? e.message : "Could not load earlier turns.");
    } finally {
      if (historyRequestRef.current === requestId) setLoadingEarlier(false);
    }
  }, [buildwarden, detail?.chat.id, detail?.historyPage, loadRunChat, loadingEarlier]);

  useEffect(() => {
    loadRequestRef.current += 1;
    historyRequestRef.current += 1;
    recentLiveEventsRef.current = [];
    liveEventRevisionRef.current = 0;
    chatIdRef.current = null;
    setLoadingEarlier(false);
    setDetail(null);
    void loadRunChat();
  }, [chatIdRef, loadRunChat]);

  useEffect(() => {
    const unsubscribe = buildwarden.onChatEvent((event) => {
      const revision = ++liveEventRevisionRef.current;
      if (activeLoadRequestRef.current !== null) recentLiveEventsRef.current.push({ revision, event });
      const currentChatId = chatIdRef.current;
      if (!currentChatId || event.chatId !== currentChatId) return;
      if (event.step || event.chat || readQueuedFollowUpsFromEvent(event)) {
        setDetail((current) => current?.chat.id === event.chatId ? applyLiveChatEventToDetail(current, event) : current);
      }
      if (chatEventNeedsDetailRefresh(event)) void loadRunChat();
    });
    const unsubscribeReconnected = buildwarden.onLiveStreamReconnected?.(() => { void loadRunChat(); });
    return () => {
      unsubscribe();
      unsubscribeReconnected?.();
    };
  }, [buildwarden, chatIdRef, loadRunChat]);

  const steps = useMemo(() => {
    const persisted = detail?.steps ?? [];
    if (pendingOptimisticStep && persisted.length === 0) return [pendingOptimisticStep];
    return persisted;
  }, [detail, pendingOptimisticStep]);

  const latestUserMessageOptions = useMemo(() => {
    const latestUserStep = [...steps].reverse().find((step) => safeParseMetadata(step.metadataJson).source === "user");
    if (!latestUserStep) return null;
    const metadata = safeParseMetadata(latestUserStep.metadataJson);
    const executionOptions = metadata.executionOptions && typeof metadata.executionOptions === "object" && !Array.isArray(metadata.executionOptions)
      ? metadata.executionOptions as ProviderExecutionOptions
      : undefined;
    return {
      reasoningEffort: typeof metadata.reasoningEffort === "string" ? metadata.reasoningEffort : executionOptions?.reasoningEffort ?? "auto",
      anthropicEffort: typeof metadata.anthropicEffort === "string" ? metadata.anthropicEffort : executionOptions?.anthropicEffort ?? "auto",
      executionMode: executionOptions?.serviceTier ?? executionOptions?.speed ?? executionOptions?.contextMode ?? executionOptions?.workflowMode ?? "auto",
    };
  }, [steps]);
  const latestReasoningEffort = latestUserMessageOptions?.reasoningEffort;
  const latestAnthropicEffort = latestUserMessageOptions?.anthropicEffort;
  const latestExecutionMode = latestUserMessageOptions?.executionMode;

  useEffect(() => {
    if (latestReasoningEffort === undefined || latestAnthropicEffort === undefined || latestExecutionMode === undefined) return;
    setSelectedReasoningEffort(latestReasoningEffort);
    setSelectedAnthropicEffort(latestAnthropicEffort);
    setSelectedExecutionMode(latestExecutionMode);
  }, [latestAnthropicEffort, latestExecutionMode, latestReasoningEffort]);

  const visibleSteps = useMemo(
    () => steps.filter((step) => isVisibleChatStep(step, safeParseMetadata(step.metadataJson))),
    [steps],
  );

  const transcriptScrollKey = useMemo(() => {
    const last = visibleSteps[visibleSteps.length - 1];
    return last
      ? `${visibleSteps.length}:${last.id}:${last.title}:${last.content.length}:${last.metadataJson.length}`
      : "0";
  }, [visibleSteps]);

  const hasTranscript = visibleSteps.length > 0 || isChatActive;
  const pinnedToBottomRef = useRef(true);

  useEffect(() => {
    pinnedToBottomRef.current = true;
  }, [runId]);

  useEffect(() => {
    const container = transcriptRef.current;
    if (!container) return;
    const handleScroll = () => {
      const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
      pinnedToBottomRef.current = distanceFromBottom <= 72;
    };
    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => container.removeEventListener("scroll", handleScroll);
  }, [runId, hasTranscript]);

  useEffect(() => {
    if (suppressNextAutoScrollRef.current) {
      suppressNextAutoScrollRef.current = false;
      return;
    }
    if (!pinnedToBottomRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      if (pinnedToBottomRef.current) transcriptEndRef.current?.scrollIntoView({ block: "end" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [transcriptScrollKey, isChatActive]);

  const historySteps = useThrottledValue(steps, CONTEXT_HISTORY_INTERVAL_MS);
  const contextHistoryText = useMemo(() => buildVisibleConversationHistory(historySteps), [historySteps]);

  const handleSubmit = async (delivery: FollowUpDelivery = followUpQueue.primaryDelivery) => {
    const submitted = draft.currentSnapshot();
    const trimmed = submitted.prompt.trim();
    if ((!trimmed && submitted.files.length === 0) || readOnly || draft.blocked) return;
    if (isChatActive && !followUpQueue.queues) return;
    const releaseSubmission = draft.beginSubmission(submitted);
    if (!releaseSubmission) return;
    try {
      const attachments = submitted.files.length > 0 ? await readFilesAsChatPayloads(submitted.files) : undefined;
      const selectedModel = modelOptions.find((option) => option.id === selectedModelId);
      if (!selectedModel) throw new Error("Select a configured model.");
      const reasoning = buildRunReasoningInput(
        selectedModel.providerType,
        selectedModel.providerFamily,
        selectedReasoningEffort,
        selectedAnthropicEffort,
        selectedModel.executionProfile,
        selectedExecutionMode,
      );
      if (followUpQueue.queues && detail) {
        await followUpQueue.queueFollowUp(trimmed, {
          modelId: selectedModelId !== detail.chat.modelId ? selectedModelId : undefined,
          attachments,
          ...reasoning,
        }, delivery);
        draft.clearSubmitted(submitted);
        return;
      }
      pinnedToBottomRef.current = true;
      if (!detail) {
        setPendingOptimisticStep({
          id: `optimistic-run-chat-${runId}`,
          chatId: `pending-${runId}`,
          eventType: "log",
          title: "Initial message",
          content: trimmed || "(no text)",
          metadataJson: JSON.stringify({
            source: "user",
            commandType: "initial",
            modelId: selectedModelId,
            ...(attachments?.length ? { attachments } : {}),
          }),
          createdAt: new Date().toISOString(),
        });
      }
      const chat = await buildwarden.createRunChat(runId, {
        prompt: trimmed,
        modelId: selectedModelId,
        attachments,
        ...reasoning,
      });
      chatIdRef.current = chat.id;
      draft.clearSubmitted(submitted);
      await loadRunChat();
    } catch (e) {
      notifyError(e instanceof Error ? e.message : "Could not send the message.");
    } finally {
      setPendingOptimisticStep(null);
      releaseSubmission();
    }
  };

  const composerModelOptions = useMemo(
    () => modelOptions.map((option) => ({
      value: option.id,
      label: option.label,
      contextModelId: option.modelId,
      providerType: option.providerType,
      providerFamily: option.providerFamily,
      executionProfile: option.executionProfile,
    })),
    [modelOptions],
  );

  const handleCancel = () => {
    const chatId = chatIdRef.current;
    if (!chatId) return;
    void buildwarden
      .cancelChat(chatId)
      .then(() => loadRunChat())
      .catch((e) => {
        notifyError(e instanceof Error ? e.message : "Could not cancel the chat.");
      });
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {visibleSteps.length === 0 && !isChatActive ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-8 text-center">
          <MessagesSquare className="h-8 w-8 text-[var(--ec-faint)]" aria-hidden />
          <p className="text-sm font-medium text-[var(--ec-muted)]">Ask about this run</p>
          <p className="max-w-sm text-xs text-[var(--ec-faint)]">
            Questions about the agent&apos;s output or code changes — the run context and diff are attached
            automatically. This chat stays with the run and has no tools.
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {detail?.historyPage?.hasMore && detail.historyPage.beforeCursor ? (
            <div className="flex shrink-0 justify-center border-b border-[var(--ec-border)] py-1">
              <Button variant="ghost" size="sm" className="h-7 text-[11px]" onClick={() => void loadEarlierHistory()} disabled={loadingEarlier}>
                {loadingEarlier ? "Loading earlier turns..." : "Load earlier turns"}
              </Button>
            </div>
          ) : null}
          <ChatTranscript
            virtualized
            revealResponseRef={revealTranscriptResponseRef}
            readOnly={readOnly}
            onCiteResponse={citeResponse}
            chatId={detail?.chat.id}
            active={Boolean(detail && ["queued", "preparing", "running"].includes(detail.chat.status))}
            ref={transcriptRef}
            endRef={transcriptEndRef}
            className="app-scrollbar min-h-0 flex-1 overflow-auto px-3 py-2"
            items={visibleSteps}
            emptyMessage="No messages yet."
            showLoading={isChatActive}
          />
        </div>
      )}
      <div className="shrink-0 border-t border-[var(--ec-border)] p-2">
        {followUpQueue.queue.length > 0 || followUpQueue.notice ? (
          <FollowUpQueuePanel
            queue={followUpQueue.queue}
            active={isChatActive}
            steeringAvailable={followUpQueue.steeringAvailable}
            readOnly={readOnly}
            busy={sending}
            notice={followUpQueue.notice}
            onDismissNotice={() => followUpQueue.setNotice(null)}
            modelLabel={(modelId) => modelId === detail?.chat.modelId ? null : modelOptions.find((option) => option.id === modelId)?.label ?? null}
            onAction={followUpQueue.updateQueue}
          />
        ) : null}
        <ComposerDraftPrompt kind="run-chat" entityId={runId}>{(prompt) => <RunComposer
          promptInputRef={promptInputRef}
          projectId={projectId}
          skillSession={detail ? { kind: "chat", id: detail.chat.id } : undefined}
          variant="chat"
          notice={<ComposerDraftStatus draft={draft} />}
          attachments={
            <ChatAttachmentPicker
              onRevealResponse={(stepId) => revealTranscriptResponseRef.current?.(stepId) ?? revealRenderedResponse(transcriptRef.current, stepId)}
              variant="footer"
              files={files}
              onChange={setFiles}
              disabled={sending || (isChatActive && !followUpQueue.queues) || draft.loading || draft.readOnly}
            />
          }
          prompt={prompt}
          onPromptChange={setPrompt}
          selectedMode="ask"
          onModeChange={() => {}}
          selectedModelId={selectedModelId}
          onModelChange={setSelectedModelId}
          modelOptions={composerModelOptions}
          busy={sending}
          readOnly={draft.readOnly}
          isRunActive={isChatActive}
          allowInputWhileActive={followUpQueue.queues}
          activeDelivery={followUpQueue.primaryDelivery}
          onAlternateSubmit={followUpQueue.steeringAvailable ? () => void handleSubmit(followUpQueue.alternateDelivery) : undefined}
          alternateShortcut={keyboardShortcuts.alternateFollowUpDelivery}
          onCancel={handleCancel}
          onSubmit={() => void handleSubmit()}
          submitLabel="Send"
          placeholder="Ask about the output or changes…"
          submitShortcut={keyboardShortcuts.submitComposer}
          attachmentInputDisabled={draft.loading}
          onAddAttachmentFiles={(incoming) => setFiles((prev) => appendChatAttachmentFiles(prev, incoming))}
          submitDisabled={sending || (isChatActive && !followUpQueue.queues) || draft.blocked || !selectedModelId || (!prompt.trim() && files.length === 0)}
          contextHistoryText={contextHistoryText}
          contextAttachmentFiles={files}
          reasoningEffort={selectedReasoningEffort}
          anthropicEffort={selectedAnthropicEffort}
          onReasoningEffortChange={setSelectedReasoningEffort}
          onAnthropicEffortChange={setSelectedAnthropicEffort}
          executionMode={selectedExecutionMode}
          onExecutionModeChange={setSelectedExecutionMode}
          dropdownSide="top"
          dense
        />}</ComposerDraftPrompt>
      </div>
    </div>
  );
};
