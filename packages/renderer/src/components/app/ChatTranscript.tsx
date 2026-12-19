import { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type Ref } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ResponseCitationContext } from "../../lib/response-citation-context";
import { revealRenderedResponse, type ResponseCitation } from "../../lib/response-citation";
import {
  normalizeRunSubagentInfo,
  getResponseSourceText,
  type RunEventType,
} from "@buildwarden/shared";
import { ChatWorkingIndicator } from "../ui/chat-working-indicator";
import { isVisibleChatStep } from "../../lib/chat-transcript";
import { ChatTranscriptEntryView } from "./chat-transcript-entry";
import { writeClipboardText } from "../../lib/clipboard";
import { parseStepMetadataJson as safeParseMetadata } from "../../lib/parse-step-metadata";
import { readUserInputQuestions } from "../../logic";

export type ChatTranscriptItem = {
  id: string;
  eventType: RunEventType;
  title: string;
  content: string;
  metadataJson: string;
  createdAt: string;
};

type ChatTranscriptEntry = { item: ChatTranscriptItem; metadata: Record<string, unknown> };

// The chat pipeline appends a new step for every subagent lifecycle chunk
// (only "message" chunks replace in place), so a subagent would otherwise
// render one panel per update. Keep a single panel anchored where the
// subagent first appeared, showing its latest state.
// Exported for focused transcript shaping tests.
// eslint-disable-next-line react-refresh/only-export-components
export const collapseChatSubagentEntries = (entries: ChatTranscriptEntry[]): ChatTranscriptEntry[] => {
  const anchorIndexBySubagentId = new Map<string, number>();
  const out: ChatTranscriptEntry[] = [];
  for (const entry of entries) {
    const info = normalizeRunSubagentInfo(entry.metadata.subagent);
    if (!info) {
      out.push(entry);
      continue;
    }
    const anchorIndex = anchorIndexBySubagentId.get(info.id);
    if (anchorIndex === undefined) {
      anchorIndexBySubagentId.set(info.id, out.length);
      out.push(entry);
      continue;
    }
    out[anchorIndex] = entry;
  }
  return out;
};

const VIRTUALIZE_THRESHOLD = 16;

export const ChatTranscript = memo(forwardRef<
  HTMLDivElement,
  {
    items: ChatTranscriptItem[];
    emptyMessage: string;
    readOnly?: boolean;
    chatId?: string;
    active?: boolean;
    showLoading?: boolean;
    loadingLabel?: string;
    virtualized?: boolean;
    revealResponseRef?: MutableRefObject<((stepId: string) => boolean) | null>;
    endRef?: Ref<HTMLDivElement>;
    className?: string;
    onCopyOutput?: (text: string, itemId: string) => void | Promise<void>;
    onCiteResponse?: (citation: ResponseCitation) => void;
  }
>(
  (
    {
      items,
      emptyMessage,
      readOnly = false,
      chatId,
      active = false,
      showLoading = false,
      loadingLabel = "Agent is working...",
      virtualized = false,
      revealResponseRef,
      endRef,
      className,
      onCopyOutput,
      onCiteResponse,
    },
    ref,
  ) => {
    const [copiedItemId, setCopiedItemId] = useState<string | null>(null);
    const transcriptRef = useRef<HTMLDivElement>(null);
    const setRef = useCallback((node: HTMLDivElement | null) => {
      transcriptRef.current = node;
      if (typeof ref === "function") {
        // ForwardedRef still declares a void result, but React 19 callback refs may return cleanup.
        const cleanup: unknown = ref(node);
        if (typeof cleanup === "function") {
          return () => {
            transcriptRef.current = null;
            cleanup();
          };
        }
      } else if (ref) ref.current = node;
    }, [ref]);

    const entries = useMemo(
      () =>
        collapseChatSubagentEntries(
          items
            .map((item) => ({ item, metadata: safeParseMetadata(item.metadataJson) }))
            .filter(({ item, metadata }) => isVisibleChatStep(item, metadata)),
        ),
      [items],
    );

    const hasOpenUserInputRequest = useMemo(() => {
      if (readOnly || !active || !chatId) return false;
      return entries.some(
        ({ item, metadata }) =>
          item.eventType === "user-input-requested" &&
          metadata.requestStatus === "opened" &&
          typeof metadata.userInputRequestId === "string" &&
          readUserInputQuestions(metadata).length > 0,
      );
    }, [active, chatId, entries, readOnly]);

    const shouldVirtualize = virtualized && entries.length > VIRTUALIZE_THRESHOLD && !hasOpenUserInputRequest;
    const rowVirtualizer = useVirtualizer({
      count: shouldVirtualize ? entries.length : 0,
      getScrollElement: () => transcriptRef.current,
      estimateSize: () => 140,
      overscan: 5,
      getItemKey: (index) => entries[index]?.item.id ?? index,
    });
    const virtualItems = shouldVirtualize ? rowVirtualizer.getVirtualItems() : [];
    const renderVirtualized = shouldVirtualize && virtualItems.length > 0;

    const revealResponse = useCallback((stepId: string): boolean => {
      if (renderVirtualized) {
        const index = entries.findIndex((entry) => entry.item.id === stepId);
        if (index >= 0) {
          rowVirtualizer.scrollToIndex(index, { align: "center" });
          window.requestAnimationFrame(() => revealRenderedResponse(transcriptRef.current, stepId));
          return true;
        }
      }
      return revealRenderedResponse(transcriptRef.current, stepId);
    }, [entries, renderVirtualized, rowVirtualizer]);

    useEffect(() => {
      if (!revealResponseRef) return;
      revealResponseRef.current = revealResponse;
      return () => {
        if (revealResponseRef.current === revealResponse) {
          revealResponseRef.current = null;
        }
      };
    }, [revealResponse, revealResponseRef]);

    const copyOutput = useCallback(
      async (text: string, itemId: string) => {
        if (onCopyOutput) {
          await onCopyOutput(text, itemId);
        } else if (!(await writeClipboardText(text))) {
          return;
        }
        setCopiedItemId(itemId);
        window.setTimeout(() => {
          setCopiedItemId((current) => (current === itemId ? null : current));
        }, 1500);
      },
      [onCopyOutput],
    );

    const handleCopyEntry = useCallback(
      (item: ChatTranscriptItem, metadata: Record<string, unknown>) => {
        void copyOutput(getResponseSourceText(item, metadata), item.id);
      },
      [copyOutput],
    );

    return (
      <ResponseCitationContext.Provider value={revealResponse}>
      <div ref={setRef} className={`chat-transcript ${readOnly ? "chat-transcript--readonly" : ""} ${className ?? ""}`}>
        {entries.length === 0 && !active && !showLoading ? <p className="text-sm text-[color:var(--ec-muted)]">{emptyMessage}</p> : null}
        {renderVirtualized ? (
          <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, width: "100%", position: "relative" }}>
            {virtualItems.map((virtualRow) => {
              const entry = entries[virtualRow.index];
              if (!entry) return null;
              const { item, metadata } = entry;
              return (
                <div
                  key={item.id}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <ChatTranscriptEntryView
                    item={item}
                    metadata={metadata}
                    showLoading={active || showLoading}
                    chatId={chatId}
                    canAnswer={!readOnly && active}
                    onCiteResponse={readOnly ? undefined : onCiteResponse}
                    copied={copiedItemId === item.id}
                    onCopyItem={handleCopyEntry}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          entries.map(({ item, metadata }) => (
            <ChatTranscriptEntryView
              key={item.id}
              item={item}
              metadata={metadata}
              showLoading={active || showLoading}
              chatId={chatId}
              canAnswer={!readOnly && active}
              onCiteResponse={readOnly ? undefined : onCiteResponse}
              copied={copiedItemId === item.id}
              onCopyItem={handleCopyEntry}
            />
          ))
        )}
        {active || showLoading ? <ChatWorkingIndicator label={loadingLabel} /> : null}
        <div ref={endRef} />
      </div>
      </ResponseCitationContext.Provider>
    );
  },
));

ChatTranscript.displayName = "ChatTranscript";
