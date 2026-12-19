import { useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { SessionTitleActions } from "./SessionTitleActions";
import { sessionTitle } from "@buildwarden/shared";
import type { ChatRecord } from "@buildwarden/shared";
import { Clock3, MessageSquare, Search, Trash2, X } from "lucide-react";
import { formatCompactTokens } from "../../lib/context-window-estimate";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { RUN_DISPLAY_STATUS_LABELS } from "./run-display-status";
import { SearchIncompleteNote } from "./SearchIncompleteNote";
import { InstanceBadge, useInstanceContext } from "../../lib/instance-context";
import { formatDate, formatDateTime, formatNumber, LIST_DATE, LIST_TIME } from "../../lib/locale-format";

interface ChatHistoryProps {
  chats: ChatRecord[];
  totalCount: number;
  loading: boolean;
  readOnly: boolean;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  /** The messages could not be searched, so the list holds only the chats that match by title or prompt. */
  searchIncomplete?: boolean;
  onRetrySearch?: () => void;
  modelNameById: ReadonlyMap<string, string>;
  onSelectChat: (chat: ChatRecord) => void;
  onDeleteChat: (chatId: string) => void | Promise<void>;
}

const ChatHistoryRow = ({ chat, modelName, readOnly, onSelectChat, onDeleteChat }: {
  chat: ChatRecord;
  modelName?: string;
  readOnly: boolean;
  onSelectChat: ChatHistoryProps["onSelectChat"];
  onDeleteChat: ChatHistoryProps["onDeleteChat"];
}) => {
  const instances = useInstanceContext();
  const rowReadOnly = instances ? !instances.clientForEntity(chat.id).capabilities.chatMutations : readOnly;
  const title = sessionTitle(chat, "Chat with attachments");
  const updatedAt = new Date(chat.updatedAt);
  const tokenCount = chat.inputTokens + chat.outputTokens;
  return (
    <div data-chat-history-id={chat.id} className="flex min-w-0 items-center gap-2 rounded-lg border border-transparent px-2.5 py-2.5 transition-colors hover:border-[var(--ec-border)] hover:bg-[var(--ec-hover)]">
      <Button type="button" variant="ghost" className="h-auto min-w-0 flex-1 justify-start gap-3 p-0 text-left hover:bg-transparent" onClick={() => onSelectChat(chat)} title="Open chat">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--ec-border)] bg-[var(--ec-panel-soft)] text-[var(--ec-muted)]">
          <MessageSquare className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-[var(--ec-text)]" title={title}>{title}</span>
          <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] font-normal text-[var(--ec-muted)]">
            <InstanceBadge entityId={chat.id} />
            {modelName ? <span className="max-w-48 truncate" title={modelName}>{modelName}</span> : null}
            <time dateTime={chat.updatedAt} title={formatDateTime(updatedAt)} className="tabular-nums">
              {formatDate(updatedAt, LIST_DATE)}
              {" · "}{formatDate(updatedAt, LIST_TIME)}
            </time>
          </span>
        </span>
      </Button>
      <SessionTitleActions kind="chat" session={chat} />
      <div className="flex min-w-20 shrink-0 flex-col items-end gap-1">
        <Badge dot tone={chat.status}>{RUN_DISPLAY_STATUS_LABELS[chat.status]}</Badge>
        <span className="text-[10px] tabular-nums text-[var(--ec-muted)]" title={`${formatNumber(tokenCount)} tokens`}>
          {formatCompactTokens(tokenCount)} tokens
        </span>
      </div>
      {!rowReadOnly ? <Button type="button" variant="ghost" size="icon" className="size-7 hover:text-[var(--ec-danger)]" onClick={() => void onDeleteChat(chat.id)} title="Delete chat" aria-label={`Delete chat: ${title}`}>
        <Trash2 className="size-3.5" />
      </Button> : null}
    </div>
  );
};

const CHAT_HISTORY_VIRTUALIZE_THRESHOLD = 40;

export const ChatHistory = ({ chats, totalCount, loading, readOnly, searchQuery, onSearchChange, searchIncomplete = false, onRetrySearch, modelNameById, onSelectChat, onDeleteChat }: ChatHistoryProps) => {
  const hasSearch = Boolean(searchQuery.trim());
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const shouldVirtualize = chats.length > CHAT_HISTORY_VIRTUALIZE_THRESHOLD;
  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? chats.length : 0,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 56,
    overscan: 8,
    getItemKey: (index) => chats[index]?.id ?? index,
  });
  const virtualItems = shouldVirtualize ? rowVirtualizer.getVirtualItems() : [];
  const renderVirtualized = shouldVirtualize && virtualItems.length > 0;
  return (
    <Card className="flex min-h-0 min-w-0 flex-1 flex-col rounded-xl shadow-none">
      <CardHeader className="shrink-0 flex-row flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--ec-border)] px-4 py-3">
        <div className="flex items-start gap-2">
          <Clock3 className="mt-0.5 size-4 shrink-0 text-[var(--ec-muted)]" aria-hidden />
          <div>
            <CardTitle>Chat History</CardTitle>
            <CardDescription>{loading ? "Loading conversations…" : hasSearch ? `${chats.length} matching of ${totalCount} chats.` : `${totalCount} ${totalCount === 1 ? "conversation" : "conversations"}.`}</CardDescription>
            {searchIncomplete && onRetrySearch ? <SearchIncompleteNote scope="the chat messages" onRetry={onRetrySearch} /> : null}
          </div>
        </div>
        <span className="relative block min-w-40 max-w-72 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--ec-faint)]" />
          <Input value={searchQuery} onChange={(event) => onSearchChange(event.target.value)} placeholder="Search chats" aria-label="Search chats" className="h-8 pr-8 pl-8 text-xs" />
          {searchQuery ? <Button type="button" variant="ghost" size="icon" className="absolute right-0.5 top-1/2 size-7 -translate-y-1/2" onClick={() => onSearchChange("")} aria-label="Clear chat search" title="Clear search">
            <X className="size-3.5" />
          </Button> : null}
        </span>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col rounded-b-xl p-0" aria-busy={loading}>
        <div ref={scrollContainerRef} className="app-scrollbar min-h-0 flex-1 overflow-y-auto p-1.5">
        {loading ? (
          <Empty><p role="status" className="text-sm text-[var(--ec-muted)]">Loading chats…</p></Empty>
        ) : chats.length === 0 ? (
          <Empty><EmptyHeader>
            {hasSearch ? <Search className="size-10 text-[var(--ec-muted)]" aria-hidden /> : <MessageSquare className="size-10 text-[var(--ec-muted)]" aria-hidden />}
            <EmptyTitle>{hasSearch ? "No matching chats" : "No chats yet"}</EmptyTitle>
            <EmptyDescription>{hasSearch ? "Try another search. Messages and replies are included." : readOnly ? "No chats are available on the BuildWarden host." : "Start a conversation above, with a message or an attachment."}</EmptyDescription>
          </EmptyHeader></Empty>
        ) : renderVirtualized ? (
          <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, width: "100%", position: "relative" }}>
            {virtualItems.map((virtualRow) => {
              const chat = chats[virtualRow.index];
              if (!chat) return null;
              return (
                <div
                  key={chat.id}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  className="pb-0.5"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <ChatHistoryRow chat={chat} modelName={modelNameById.get(chat.modelId)} readOnly={readOnly} onSelectChat={onSelectChat} onDeleteChat={onDeleteChat} />
                </div>
              );
            })}
          </div>
        ) : <div className="space-y-0.5">{chats.map((chat) => <ChatHistoryRow key={chat.id} chat={chat} modelName={modelNameById.get(chat.modelId)} readOnly={readOnly} onSelectChat={onSelectChat} onDeleteChat={onDeleteChat} />)}</div>}
        </div>
      </CardContent>
    </Card>
  );
};
