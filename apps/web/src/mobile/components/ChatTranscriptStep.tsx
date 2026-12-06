import {
  getResponseSourceText,
  extractAttachmentNamesFromMetadata,
  extractStoredAttachmentsFromMetadata,
  type ChatStepRecord,
} from "@buildwarden/shared";
import { isVisibleChatStep, getStoredAttachmentMessageContent } from "@buildwarden/renderer/logic";
import { parseStepMetadata } from "../lib/chat-steps";
import { RichText } from "./RichText";
import { MobileStoredAttachments } from "./TaskAttachments";
import { ChatUserInput } from "./ChatUserInput";
import { memo, useMemo, useRef, useState } from "react";
import { ResponseCitationActions, type ResponseCitation } from "@buildwarden/renderer/response-content";

/** Reasoning is collapsed by default; its markdown is rendered only once the reader opens it. */
const ReasoningStep = ({ content }: { content: string }) => {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className="mx-3 my-1.5 rounded-md border border-[var(--ec-reasoning-ring)] bg-[var(--ec-reasoning-soft)] px-3 py-2"
      onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}
    >
      <summary className="cursor-pointer text-[11px] font-semibold text-[var(--ec-reasoning)]">Reasoning</summary>
      {opened ? <RichText className="mt-2 text-[var(--ec-muted)]">{content}</RichText> : null}
    </details>
  );
};

const MobileChatStepView = ({ step, active = false, onCiteResponse }: { step: ChatStepRecord; active?: boolean; onCiteResponse?: (citation: ResponseCitation) => void }) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const metadata = useMemo(() => parseStepMetadata(step.metadataJson), [step.metadataJson]);
  if (!isVisibleChatStep(step, metadata)) return null;
  const isUser = metadata.source === "user";
  const isError = step.eventType === "error";
  const isReasoning = step.eventType === "output" && metadata.assistantKind === "reasoning";
  const attachments = extractStoredAttachmentsFromMetadata(metadata);
  const attachmentNames = extractAttachmentNamesFromMetadata(metadata);
  const content = isUser
    ? getStoredAttachmentMessageContent(step.content || step.title, attachmentNames)
    : step.content;

  if (step.eventType === "user-input-requested" && Array.isArray(metadata.userInputQuestions)) {
    return <ChatUserInput step={step} active={active} />;
  }

  if (isError) {
    return (
      <div className="mx-3 my-1.5 rounded-md border border-[var(--ec-danger-ring)] bg-[var(--ec-danger-soft)] px-3 py-2 text-[var(--ec-danger)]">
        <p className="text-xs font-semibold">{step.title}</p>
        {content ? <RichText className="mt-1">{content}</RichText> : null}
        <MobileStoredAttachments attachments={attachments} fallbackNames={attachmentNames} />
      </div>
    );
  }

  if (isUser) {
    return (
      <div className="flex justify-end px-3 py-1.5">
        <div className="min-w-0 w-[86%] rounded-2xl rounded-br-md border border-[var(--ec-user-input-ring)] bg-[var(--ec-user-input-soft)] px-3 py-2">
          {content ? <RichText>{content}</RichText> : null}
          <MobileStoredAttachments attachments={attachments} fallbackNames={attachmentNames} />
        </div>
      </div>
    );
  }

  if (isReasoning) return <ReasoningStep content={content} />;

  if (step.eventType === "status") {
    return <div className="px-4 py-1 text-[11px] text-[var(--ec-muted)]"><p className="font-medium">{step.title}</p>{content && content !== step.title ? <p className="whitespace-pre-wrap break-words">{content}</p> : null}</div>;
  }

  return (
    <div className="relative min-w-0 px-4 py-1.5 pr-8" data-response-id={step.id}>
      <MobileStoredAttachments attachments={attachments} fallbackNames={attachmentNames} />
      <div ref={contentRef}>{content ? <RichText>{content}</RichText> : null}</div>
      {["output", "plan", "plan-updated"].includes(step.eventType) ? <ResponseCitationActions stepId={step.id} text={getResponseSourceText(step, metadata)} contentRef={contentRef} onCite={onCiteResponse} /> : null}
    </div>
  );
};

/** Transcripts re-render on every streamed step; a step whose record did not change skips its markdown. */
export const MobileChatStep = memo(MobileChatStepView);
