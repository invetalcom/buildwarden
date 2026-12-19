import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useComposerDraftControls } from "../../lib/use-composer-draft";
import { ComposerDraftPrompt } from "./ComposerDraftPrompt";
import { formatAppErrorMessage } from "../../lib/app-error-message";
import { ComposerDraftStatus } from "./ComposerDraftStatus";
import { ComposerErrorNotice } from "./ComposerErrorNotice";
import {
  appendChatAttachmentFiles,
  type ChatAttachmentPayload,
  type ChatRecord,
  type ModelExecutionProfile,
  type ProviderExecutionOptions,
  type ProviderType,
  type UnifiedProviderFamily,
} from "@buildwarden/shared";
import { ArrowUp } from "lucide-react";
import { ChatAttachmentPicker } from "./ChatAttachmentPicker";
import { RunComposer } from "./RunComposer";
import { readFilesAsChatPayloads } from "../../lib/read-chat-attachments";
import { chatMatchesSearch } from "../../lib/chat-search";
import { useHostSearch } from "../../lib/use-host-search";
import { Badge } from "../ui/badge";
import { CardDescription, CardHeader, CardTitle } from "../ui/card";
import { ChatHistory } from "./ChatHistory";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { InstanceTargetSelector } from "../../lib/instance-context";
import { buildRunReasoningInput } from "./app-model";


interface ChatPageProps {
  modelOptions: Array<{ id: string; label: string; modelId: string; providerType: ProviderType; providerFamily: UnifiedProviderFamily | null; executionProfile?: ModelExecutionProfile }>;
  defaultModelId: string;
  submitShortcut: string;
  onSelectChat: (chat: ChatRecord) => void;
  onCreateChat: (input: {
    prompt: string;
    modelId: string;
    attachments?: ChatAttachmentPayload[];
    reasoningEffort?: string;
    anthropicEffort?: string;
    executionOptions?: ProviderExecutionOptions;
  }) => Promise<void>;
  reasoningEffort: string;
  anthropicEffort: string;
  onReasoningEffortChange: (value: string) => void;
  onAnthropicEffortChange: (value: string) => void;
  executionMode?: string;
  onExecutionModeChange?: (value: string) => void;
  onDeleteChat: (chatId: string) => Promise<void>;
}

const chatListCacheByClient = new WeakMap<object, ChatRecord[]>();

export const ChatPage = ({
  modelOptions,
  defaultModelId,
  submitShortcut,
  onSelectChat,
  onCreateChat,
  reasoningEffort,
  anthropicEffort,
  onReasoningEffortChange,
  onAnthropicEffortChange,
  executionMode = "auto",
  onExecutionModeChange,
  onDeleteChat,
}: ChatPageProps) => {
  const buildwarden = useBuildWardenClient();
  const cachedChats = buildwarden ? chatListCacheByClient.get(buildwarden) : undefined;
  const [searchQuery, setSearchQuery] = useState("");
  // The list holds no steps; the host searches them.
  const [chats, setChats] = useState<ChatRecord[]>(() => cachedChats ?? []);
  const [loading, setLoading] = useState(() => cachedChats === undefined);
  const draft = useComposerDraftControls("new-chat");
  const { setPrompt: setNewChatPrompt, files: newChatFiles, setFiles: setNewChatFiles } = draft;
  const submitting = draft.submitting;
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState(defaultModelId);
  const readOnly = !buildwarden.capabilities.chatMutations;
  const hasChatModels = modelOptions.length > 0;
  const modelNameById = useMemo(() => new Map(modelOptions.map((model) => [model.id, model.label])), [modelOptions]);

  const loadSequence = useRef(0);
  const liveChats = useRef(new Map<string, ChatRecord>());
  const invalidateLoads = useCallback(() => {
    ++loadSequence.current;
    liveChats.current.clear();
  }, []);
  const loadChats = useCallback(async () => {
    if (!buildwarden) return;
    const sequence = ++loadSequence.current;
    liveChats.current.clear();
    if (!chatListCacheByClient.has(buildwarden)) setLoading(true);
    try {
      const data = await buildwarden.listChats();
      if (sequence !== loadSequence.current) return;
      const merged = data.map((chat) => liveChats.current.get(chat.id) ?? chat);
      chatListCacheByClient.set(buildwarden, merged);
      setChats(merged);
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, [buildwarden]);

  useEffect(() => {
    void loadChats();
    const unsubscribe = buildwarden.onChatEvent?.((event) => {
      if (!event.chat) return;
      liveChats.current.set(event.chatId, event.chat);
      setChats((current) => {
        const next = current.map((chat) => chat.id === event.chatId ? event.chat! : chat);
        chatListCacheByClient.set(buildwarden, next);
        return next;
      });
    });
    const unsubscribeSettings = buildwarden.onAppSettingsChanged?.(() => { void loadChats(); });
    return () => { invalidateLoads(); unsubscribe?.(); unsubscribeSettings?.(); };
  }, [buildwarden, loadChats, invalidateLoads]);

  useEffect(() => {
    if (modelOptions.some((option) => option.id === selectedModelId)) {
      return;
    }
    setSelectedModelId(defaultModelId || modelOptions[0]?.id || "");
  }, [defaultModelId, modelOptions, selectedModelId]);

  const searchChats = useCallback((text: string) => buildwarden.searchChats(text), [buildwarden]);
  // A chat's steps grow while it runs; its update time changes with them.
  const chatsRevision = useMemo(() => chats.map((chat) => `${chat.id}:${chat.updatedAt}`).join("|"), [chats]);
  const { ids: stepMatches, failed: stepSearchFailed, retry: retryStepSearch } = useHostSearch(searchQuery, searchChats, chatsRevision);
  const filteredChats = useMemo(() => {
    return chats
      .filter((chat) => chatMatchesSearch(chat, searchQuery) || stepMatches?.has(chat.id))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [chats, searchQuery, stepMatches]);

  const handleNewChat = async () => {
    const submitted = draft.currentSnapshot();
    const prompt = submitted.prompt.trim();
    if ((!prompt && submitted.files.length === 0) || readOnly || draft.blocked) return;
    const selectedModel = modelOptions.find((option) => option.id === selectedModelId);
    if (!selectedModel) return;
    const releaseSubmission = draft.beginSubmission(submitted);
    if (!releaseSubmission) return;
    setSubmissionError(null);
    try {
      const attachments = submitted.files.length > 0 ? await readFilesAsChatPayloads(submitted.files) : undefined;
      await onCreateChat({
        prompt,
        modelId: selectedModelId,
        attachments,
        ...buildRunReasoningInput(
          selectedModel.providerType,
          selectedModel.providerFamily,
          reasoningEffort,
          anthropicEffort,
          selectedModel.executionProfile,
          executionMode,
        ),
      });
      draft.clearSubmitted(submitted);
    } catch (caught) {
      setSubmissionError(formatAppErrorMessage(caught, "Could not start the chat. Your draft has been kept."));
    } finally {
      releaseSubmission();
    }
  };

  const composerModelOptions = useMemo(
    () => modelOptions.map((opt) => ({
      value: opt.id,
      label: opt.label,
      contextModelId: opt.modelId,
      providerType: opt.providerType,
      providerFamily: opt.providerFamily,
      executionProfile: opt.executionProfile,
    })),
    [modelOptions],
  );

  return (
    <div className="mx-auto flex min-h-0 min-w-0 w-full max-w-7xl flex-1 flex-col gap-3">
      <InstanceTargetSelector purpose="New chats on" />
      <CardHeader className="shrink-0 flex-row items-center justify-between gap-3 px-1 py-1">
        <div className="min-w-0">
          <CardTitle className="mt-0.5 text-xl">Chats</CardTitle>
          <CardDescription>Ask questions, explore ideas, and work with attached files.</CardDescription>
          {!hasChatModels ? (
            <p className="mt-1 text-xs text-[var(--ec-warning)]">
              No chat-compatible models are configured. CodexCLI models only work from a real workspace or run.
            </p>
          ) : null}
        </div>
        <Badge tone="neutral" className="shrink-0">{chats.length} {chats.length === 1 ? "chat" : "chats"}</Badge>
      </CardHeader>

      {!readOnly ? <ComposerDraftPrompt kind="new-chat" entityId="new">{(newChatPrompt) => <RunComposer
        variant="chat-launch"
        notice={<><ComposerDraftStatus draft={draft} /><ComposerErrorNotice message={submissionError} onDismiss={() => setSubmissionError(null)} /></>}
        attachments={
          <ChatAttachmentPicker variant="footer" files={newChatFiles} onChange={setNewChatFiles} disabled={submitting || draft.loading || draft.readOnly} />
        }
        prompt={newChatPrompt}
        onPromptChange={setNewChatPrompt}
        selectedMode="ask"
        onModeChange={() => {}}
        selectedModelId={selectedModelId}
        onModelChange={setSelectedModelId}
        modelOptions={composerModelOptions}
        busy={submitting}
        readOnly={draft.readOnly}
        onSubmit={() => void handleNewChat()}
        submitLabel="Start chat"
        submitIcon={<ArrowUp />}
        placeholder="What would you like to talk about?"
        autoFocus
        dropdownSide="bottom"
        submitShortcut={submitShortcut}
        attachmentInputDisabled={draft.loading}
        onAddAttachmentFiles={(incoming) => setNewChatFiles((prev) => appendChatAttachmentFiles(prev, incoming))}
        submitDisabled={(!newChatPrompt.trim() && newChatFiles.length === 0) || submitting || draft.blocked || !selectedModelId || !hasChatModels}
        sticky={false}
        showContextBadge={false}
        reasoningEffort={reasoningEffort}
        anthropicEffort={anthropicEffort}
        onReasoningEffortChange={onReasoningEffortChange}
        onAnthropicEffortChange={onAnthropicEffortChange}
        executionMode={executionMode}
        onExecutionModeChange={onExecutionModeChange}
      />}</ComposerDraftPrompt> : null}

      <ChatHistory
        chats={filteredChats}
        totalCount={chats.length}
        loading={loading}
        readOnly={readOnly}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        searchIncomplete={stepSearchFailed}
        onRetrySearch={retryStepSearch}
        modelNameById={modelNameById}
        onSelectChat={onSelectChat}
        onDeleteChat={async (chatId) => {
          await onDeleteChat(chatId);
          void loadChats();
        }}
      />
    </div>
  );
};
