import { statusLabel } from "./run-display-status";
import {
  extractAttachmentNamesFromMetadata,
  extractStoredAttachmentsFromMetadata,
  isTerminalRunSubagentStatus,
  normalizeRunSubagentInfo,
  readEffortChangeMetadata,
  readModelHandoffMetadata,
} from "@buildwarden/shared";
import { memo, useCallback, useRef, useState } from "react";
import { formatTime } from "../../lib/locale-format";
import { ResponseCitationActions } from "../ui/response-citation-actions";
import { getResponseSourceText } from "@buildwarden/shared";
import type { ResponseCitation } from "../../lib/response-citation";
import { Bot, BrainCircuit, Check, ChevronDown, Copy, MessageSquareText, ShieldCheck } from "lucide-react";
import { Spinner } from "../ui/motion";
import { ActivityMarkdownOrGitDiff } from "./activity-message-body";
import { EffortChangeDivider, ModelHandoffDivider } from "./ModelHandoffDivider";
import { StoredChatAttachments } from "./StoredChatAttachments";
import { PromptAction, UserPrompt } from "./user-prompt";
import { getStoredAttachmentMessageContent, getStoredAttachmentRenderMode } from "./stored-chat-attachment-utils";
import type { ChatTranscriptItem } from "./ChatTranscript";
import { RunUserInputRequestCard } from "./RunUserInputRequestCard";
import { readUserInputAnswers, readUserInputQuestions } from "../../logic";
import { useBuildWardenClient } from "../../lib/buildwarden-client";

type EntryKind = "user" | "assistant" | "reasoning" | "subagent" | "request" | "plan" | "diff" | "status" | "error" | "note";

const entryKind = (item: ChatTranscriptItem, metadata: Record<string, unknown>): EntryKind => {
  if (metadata.source === "user") return "user";
  if (item.eventType === "output" && metadata.assistantKind === "reasoning") return "reasoning";
  if (normalizeRunSubagentInfo(metadata.subagent)) return "subagent";
  if (["request", "user-input-requested", "approval-requested", "approval-resolved"].includes(item.eventType)) return "request";
  if (item.eventType === "plan" || item.eventType === "plan-updated") return "plan";
  if (item.eventType === "diff-updated") return "diff";
  if (item.eventType === "status") return "status";
  if (item.eventType === "error") return "error";
  if (item.eventType === "output") return "assistant";
  return "note";
};

const UserEntry = ({ item, metadata, timestamp, copied, onCopy }: EntryViewProps & { copied: boolean; onCopy: () => void }) => {
  const attachmentNames = extractAttachmentNamesFromMetadata(metadata);
  const attachments = extractStoredAttachmentsFromMetadata(metadata);
  const messageContent = getStoredAttachmentMessageContent(item.content, attachmentNames);

  return (
    <section className="chat-turn chat-turn--user">
      <UserPrompt
        text={messageContent ? <ActivityMarkdownOrGitDiff content={messageContent} className="chat-message-body" /> : null}
        attachments={attachments}
        fallbackNames={attachmentNames}
        kind={metadata.commandType === "steer" ? "steered" : metadata.commandType === "follow-up" ? "follow-up" : null}
        time={timestamp}
        actions={(
          <PromptAction label={copied ? "Copied" : "Copy prompt"} onClick={onCopy}>
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--ec-success)]" /> : <Copy className="h-3.5 w-3.5" />}
          </PromptAction>
        )}
      />
    </section>
  );
};

const ReasoningEntry = ({ item, timestamp }: EntryViewProps) => {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="chat-turn chat-turn--assistant chat-turn--reasoning">
      <div className="chat-avatar chat-avatar--assistant" aria-hidden>AI</div>
      <div className="chat-turn-stack chat-turn-stack--reasoning">
        <details
          className="chat-bubble chat-bubble--assistant chat-bubble--reasoning"
          onToggle={(event) => setExpanded(event.currentTarget.open)}
        >
          <summary className="chat-reasoning-summary">
            <span className="flex min-w-0 items-center gap-2"><BrainCircuit className="h-4 w-4 shrink-0 text-[color:var(--ec-reasoning)]" aria-hidden /><span className="truncate text-sm font-semibold text-[color:var(--ec-text)]">{item.title || "Reasoning"}</span></span>
            <span className="flex shrink-0 items-center gap-2"><span className="chat-message-time">{timestamp}</span><ChevronDown className="chat-reasoning-chevron h-4 w-4 text-[color:var(--ec-faint)]" aria-hidden /></span>
          </summary>
          {expanded ? <ActivityMarkdownOrGitDiff content={item.content} className="chat-reasoning-body" /> : null}
        </details>
      </div>
    </section>
  );
};

type EntryViewProps = { item: ChatTranscriptItem; metadata: Record<string, unknown>; timestamp: string };

const AssistantEntry = ({ item, metadata, timestamp, copied, onCopy, onCiteResponse }: EntryViewProps & { copied: boolean; onCopy: () => void; onCiteResponse?: (citation: ResponseCitation) => void }) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const attachments = extractStoredAttachmentsFromMetadata(metadata);
  const generatedFileLabel = `Generated ${attachments.length} file${attachments.length === 1 ? "" : "s"}.`;
  const mediaOnly = attachments.length > 0 &&
    attachments.every((attachment) => ["image", "audio", "video"].includes(getStoredAttachmentRenderMode(attachment))) &&
    (!item.content.trim() || (metadata.assistantKind === "files" && item.content.trim() === generatedFileLabel));

  return (
    <section className="chat-turn chat-turn--assistant" data-response-id={item.id}>
      <div className="chat-avatar chat-avatar--assistant" aria-hidden>AI</div>
      <div className={`chat-turn-stack${mediaOnly ? " chat-turn-stack--media" : ""}`}>
        <div data-ui="message-assistant" className={`chat-bubble chat-bubble--assistant${mediaOnly ? " chat-bubble--media" : ""}`}>
          {!mediaOnly && <div className="chat-response-actions absolute right-[0.44rem] top-[0.44rem] flex items-center gap-0.5">
          <ResponseCitationActions stepId={item.id} text={getResponseSourceText(item, metadata)} contentRef={contentRef} onCite={onCiteResponse} className="h-[1.85rem] w-[1.85rem]" />
          <button type="button" className="chat-bubble-copy" onClick={onCopy} title={copied ? "Copied" : "Copy output"}>
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--ec-success)]" /> : <Copy className="h-3.5 w-3.5" />}
          </button></div>}
          <div className="chat-bubble-meta"><span>Assistant</span><span>{timestamp}</span></div>
          <StoredChatAttachments attachments={attachments} fallbackNames={extractAttachmentNamesFromMetadata(metadata)} prominentMedia={mediaOnly} lazyLoad />
          {!mediaOnly && <div ref={contentRef}><ActivityMarkdownOrGitDiff content={item.content} className="chat-message-body chat-message-body--assistant" /></div>}
        </div>
      </div>
    </section>
  );
};

const SubagentEntry = ({ metadata, timestamp, showLoading }: Omit<EntryViewProps, "item"> & { showLoading: boolean }) => {
  const raw = normalizeRunSubagentInfo(metadata.subagent)!;
  const subagent = !showLoading && !isTerminalRunSubagentStatus(raw.status) ? { ...raw, status: "cancelled" as const } : raw;
  const running = subagent.status === "running" || subagent.status === "pending";
  const heading = subagent.description?.trim() || subagent.prompt?.trim().split("\n")[0] || "Delegated task";
  return (
    <section className="chat-inline-panel chat-inline-panel--note">
      <div className="chat-panel-header">
        <div className="flex min-w-0 items-center gap-2">
          {running ? <Spinner className="h-4 w-4 shrink-0 text-[color:var(--ec-info)]" /> : <Bot className="h-4 w-4 shrink-0 text-[color:var(--ec-muted)]" />}
          <p className="truncate text-sm font-medium text-[color:var(--ec-text)]">Subagent{subagent.name ? `: ${subagent.name}` : ""}</p>
          <span className="chat-panel-kicker">{statusLabel(subagent.status)}</span>
        </div>
        <span className="chat-message-time">{timestamp}</span>
      </div>
      <p className="mt-1 truncate text-xs text-[color:var(--ec-muted)]" title={heading}>{heading}</p>
      {subagent.summary?.trim() && <ActivityMarkdownOrGitDiff content={subagent.summary.trim()} className="chat-panel-body" />}
    </section>
  );
};

const panelClassName = (kind: EntryKind): string => {
  if (kind === "request") return "chat-inline-panel--request";
  if (kind === "plan") return "chat-inline-panel--plan";
  if (kind === "diff") return "chat-inline-panel--diff";
  return "chat-inline-panel--note";
};

const PanelEntry = ({ item, metadata, timestamp, kind }: EntryViewProps & { kind: EntryKind }) => {
  const modelHandoff = kind === "status" ? readModelHandoffMetadata(metadata) : null;
  const effortChange = kind === "status" ? readEffortChangeMetadata(metadata) : null;
  if (modelHandoff) return <ModelHandoffDivider handoff={modelHandoff} effortChange={effortChange} time={timestamp} />;
  if (effortChange) return <EffortChangeDivider change={effortChange} time={timestamp} />;
  if (kind === "status") return <section className="chat-system-message"><div className="min-w-0"><p className="text-xs font-medium text-[color:var(--ec-muted)]">{item.title}</p>{item.content && item.content !== item.title ? <p className="whitespace-pre-wrap break-words text-xs text-[color:var(--ec-muted)]">{item.content}</p> : null}</div><span className="chat-message-time">{timestamp}</span></section>;
  if (kind === "error") return <section className="chat-inline-panel chat-inline-panel--error"><div className="chat-panel-header"><p className="text-sm font-medium text-[color:var(--ec-danger)]">{item.title}</p><span className="chat-message-time">{timestamp}</span></div><pre className="chat-pre app-scrollbar mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words text-xs">{item.content}</pre></section>;
  const panelClass = panelClassName(kind);
  let icon = null;
  if (kind === "request") icon = <MessageSquareText className="h-4 w-4 shrink-0 text-[color:var(--ec-info)]" />;
  if (kind === "plan") icon = <ShieldCheck className="h-4 w-4 shrink-0 text-[color:var(--ec-success)]" />;
  let requestKind = typeof metadata.requestKind === "string" ? metadata.requestKind : "user-input";
  if (kind === "request" && item.eventType.startsWith("approval")) requestKind = "approval";
  return (
    <section className={`chat-inline-panel ${panelClass}`}>
      <div className="chat-panel-header">
        <div className="flex min-w-0 items-center gap-2">{icon}<p className="truncate text-sm font-medium text-[color:var(--ec-text)]">{item.title}</p>{kind === "request" && <span className="chat-panel-kicker">{requestKind}</span>}</div>
        <span className="chat-message-time">{timestamp}</span>
      </div>
      <ActivityMarkdownOrGitDiff content={item.content} className={kind === "note" ? "chat-panel-body text-[color:var(--ec-muted)]" : "chat-panel-body"} />
    </section>
  );
};

export const ChatTranscriptEntryView = memo(({ item, metadata, showLoading, copied, onCopyItem, chatId, canAnswer = false, onCiteResponse }: {
  item: ChatTranscriptItem;
  metadata: Record<string, unknown>;
  showLoading: boolean;
  copied: boolean;
  onCopyItem: (item: ChatTranscriptItem, metadata: Record<string, unknown>) => void;
  chatId?: string;
  canAnswer?: boolean;
  onCiteResponse?: (citation: ResponseCitation) => void;
}) => {
  const client = useBuildWardenClient();
  const timestamp = formatTime(item.createdAt);
  const onCopy = useCallback(() => onCopyItem(item, metadata), [item, metadata, onCopyItem]);
  const questions = readUserInputQuestions(metadata);
  const requestId = metadata.userInputRequestId;
  if (item.eventType === "user-input-requested" && questions.length && typeof requestId === "string") {
    return <RunUserInputRequestCard key={requestId} runId={chatId ?? ""} requestId={requestId}
      title={item.title} content={item.content} timestamp={timestamp} questions={questions}
      answers={readUserInputAnswers(metadata)} resolved={metadata.requestStatus === "resolved"}
      closed={!canAnswer || !chatId || metadata.requestStatus !== "opened"}
      disabled={!client.capabilities.chatMutations}
      onSubmitAnswers={(answers) => client.respondToChatUserInput(chatId!, requestId, answers)} />;
  }
  const props = { item, metadata, timestamp };
  const kind = entryKind(item, metadata);
  switch (kind) {
    case "user": return <UserEntry {...props} copied={copied} onCopy={onCopy} />;
    case "reasoning": return <ReasoningEntry {...props} />;
    case "assistant": return <AssistantEntry {...props} copied={copied} onCopy={onCopy} onCiteResponse={onCiteResponse} />;
    case "subagent": return <SubagentEntry {...props} showLoading={showLoading} />;
    default: return <PanelEntry {...props} kind={kind} />;
  }
});

ChatTranscriptEntryView.displayName = "ChatTranscriptEntryView";
