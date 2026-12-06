import { sessionTitle } from "@buildwarden/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { describeFollowUpQueueNotice, FollowUpQueuePanel, useComposerDraft, copyDeepLink } from "@buildwarden/renderer";
import { type ChatAttachmentPayload, type ChatStepRecord, type FollowUpDelivery, type FollowUpQueueAction } from "@buildwarden/shared";
import { Bookmark, BookmarkCheck, Link2, MoreHorizontal, Trash2 } from "lucide-react";
import { useMobileApp } from "../data/mobile-app-context";
import { useAction } from "../data/use-action";
import { useChatDetail } from "../data/use-chat-detail";
import { useFollowUpDelivery } from "../data/use-follow-up-delivery";
import { firstLine } from "../lib/format";
import { AppBar } from "../components/AppBar";
import { Composer } from "../components/Composer";
import { ChatProcessesBar } from "../components/ChatProcessesBar";
import { MobileChatStep } from "../components/ChatTranscriptStep";
import { isVisibleChatStep } from "@buildwarden/renderer/logic";
import { ChatWorkingIndicator } from "@buildwarden/renderer/response-content";
import { ResponseCitationContext, revealRenderedResponse, useResponseCitation } from "@buildwarden/renderer/response-content";
import { parseStepMetadata } from "../lib/chat-steps";
import { ActionSheet, ConfirmSheet } from "../components/Sheet";
import { useSessionTitleEditor } from "../data/use-session-title-editor";
import { ChatStatusPill } from "../components/StatusPill";
import { CenteredSpinner, IconButton, InlineError } from "../components/primitives";

/** Use the same conversation-only history as desktop. */
const visibleSteps = (steps: readonly ChatStepRecord[]) =>
  steps.filter((step) => isVisibleChatStep(step, parseStepMetadata(step.metadataJson)));

export const ChatDetailScreen = ({ chatId }: { chatId: string }) => {
  const draft = useComposerDraft("chat", chatId);
  const { client, snapshot, snapshotStore, router } = useMobileApp();
  const { detail, loading, error, reload, historyLoading, loadEarlierHistory } = useChatDetail(client, chatId);
  const action = useAction();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const titleEditor = useSessionTitleEditor("chat", detail?.chat ?? null, async () => {
    await reload();
    await snapshotStore.refresh();
  });
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const revealResponse = useCallback((stepId: string) => revealRenderedResponse(transcriptRef.current, stepId), []);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const citeResponse = useResponseCitation(draft, promptInputRef, action.busy || !client.capabilities.chatMutations);
  const suppressNextAutoScrollRef = useRef(false);

  const steps = useMemo(() => (detail ? visibleSteps(detail.steps) : []), [detail]);
  const bookmarked = snapshot.chatBookmarks.some((bookmark) => bookmark.originalChatId === chatId);
  const active = detail ? ["queued", "preparing", "running"].includes(detail.chat.status) : false;
  const queue = detail?.queuedFollowUps ?? [];
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const delivery = useFollowUpDelivery({
    active,
    queueLength: queue.length,
    providerType: snapshot.providerAccounts.find((account) => account.id === detail?.chat.providerAccountId)?.providerType,
  });

  useEffect(() => {
    if (historyLoading) return;
    if (suppressNextAutoScrollRef.current) {
      suppressNextAutoScrollRef.current = false;
      return;
    }
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [historyLoading, steps.length]);

  const loadEarlier = async () => {
    const element = transcriptRef.current;
    const previousHeight = element?.scrollHeight ?? 0;
    const previousTop = element?.scrollTop ?? 0;
    suppressNextAutoScrollRef.current = true;
    await loadEarlierHistory();
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    if (element) element.scrollTop = previousTop + (element.scrollHeight - previousHeight);
  };

  const send = async (prompt: string, attachments: ChatAttachmentPayload[], requested?: FollowUpDelivery) => {
    const options = attachments.length ? { attachments } : undefined;
    if (delivery.queues) {
      const result = await client.queueChatFollowUp(chatId, prompt, options, requested ?? delivery.primary);
      setQueueNotice(describeFollowUpQueueNotice(result));
    } else {
      await client.followUpChat(chatId, prompt, options);
    }
    await action.run(reload, "The message was sent, but the chat could not be refreshed.");
  };

  const updateQueue = async (queueAction: FollowUpQueueAction) => {
    try {
      const result = await client.updateChatFollowUpQueue(chatId, queueAction);
      setQueueNotice(describeFollowUpQueueNotice(result));
    } catch (caught) {
      setQueueNotice(caught instanceof Error ? caught.message : "Could not update the queue.");
      throw caught;
    }
    await action.run(reload, "The queue changed, but the chat could not be refreshed.");
  };

  return (
    <>
      <AppBar
        title={detail ? firstLine(sessionTitle(detail.chat), "Chat") : "Chat"}
        subtitle={detail ? undefined : "Loading…"}
        onBack={router.back}
        actions={
          <>
            {detail ? <div className="pr-1"><ChatStatusPill status={detail.chat.status} /></div> : null}
            <IconButton label="Chat actions" onClick={() => setMenuOpen(true)}>
              <MoreHorizontal className="size-5" />
            </IconButton>
          </>
        }
      />

      {error ? <InlineError message={error} onRetry={() => void reload()} /> : null}
      {action.error ? <InlineError message={action.error} /> : null}

      {loading && !detail ? (
        <CenteredSpinner label="Loading chat" />
      ) : (
        <ResponseCitationContext.Provider value={revealResponse}>
        <div ref={transcriptRef} className="m-scroll m-screen-enter flex-1 py-2">
          {detail?.historyPage?.hasMore ? (
            <button
              type="button"
              className="m-tap mx-4 mb-2 block rounded-md border border-[var(--ec-border)] text-xs font-medium text-[var(--ec-muted)] disabled:opacity-60"
              onClick={() => void loadEarlier()}
              disabled={historyLoading}
            >
              {historyLoading ? "Loading earlier turns…" : "Load earlier turns"}
            </button>
          ) : null}
          {steps.map((step) => (
            <MobileChatStep key={step.id} step={step} active={active} onCiteResponse={citeResponse} />
          ))}
          {active ? <ChatWorkingIndicator /> : null}
          <div ref={bottomRef} className="h-2" />
        </div>
        </ResponseCitationContext.Provider>
      )}

      <ChatProcessesBar chatId={chatId} />
      {queue.length > 0 || queueNotice ? (
        <div className="shrink-0 px-2 pt-1">
          <FollowUpQueuePanel
            touch
            queue={queue}
            active={active}
            steeringAvailable={delivery.steeringAvailable}
            readOnly={!client.capabilities.chatMutations}
            busy={action.busy}
            notice={queueNotice}
            onDismissNotice={() => setQueueNotice(null)}
            onAction={updateQueue}
          />
        </div>
      ) : null}
      <Composer
        promptInputRef={promptInputRef}
        draft={draft}
        placeholder={active ? "Queue a message" : "Message"}
        activeDelivery={delivery.activeDelivery}
        busy={action.busy}
        disabled={!client.capabilities.chatMutations}
        disabledReason="This session cannot send chat messages."
        onSubmit={send}
        onCancel={active ? () => void action.run(() => client.cancelChat(chatId), "Could not cancel.") : undefined}
      />

      <ActionSheet
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        actions={[
          ...titleEditor.actions,
          {
            label: "Copy link",
            icon: <Link2 className="size-4" />,
            onSelect: () => void action.run(async () => {
              if (!await copyDeepLink("chat", chatId, client.capabilities.platform)) throw new Error("Could not copy the link.");
            }),
          },
          {
            label: bookmarked ? "Remove bookmark" : "Bookmark chat",
            icon: bookmarked ? <BookmarkCheck className="size-4" /> : <Bookmark className="size-4" />,
            disabled: !client.capabilities.bookmarkMutations,
            onSelect: () => {
              void action
                .run(() => (bookmarked ? client.removeChatBookmark(chatId) : client.addChatBookmark(chatId)))
                .then(() => snapshotStore.refresh());
            },
          },
          {
            label: "Delete chat",
            icon: <Trash2 className="size-4" />,
            danger: true,
            disabled: !client.capabilities.chatMutations,
            onSelect: () => setConfirmDelete(true),
          },
        ]}
      />

      {titleEditor.sheet}
      <ConfirmSheet
        open={confirmDelete}
        title="Delete chat"
        message="This removes the chat and its transcript from the host. It cannot be undone."
        confirmLabel="Delete"
        danger
        busy={action.busy}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => {
          void action.ok(() => client.deleteChat(chatId), "Could not delete the chat.").then(async (deleted) => {
            // Stay in the sheet on failure: leaving would hide both the error and the chat it names.
            if (!deleted) return;
            setConfirmDelete(false);
            await snapshotStore.refresh();
            router.back();
          });
        }}
      />
    </>
  );
};
