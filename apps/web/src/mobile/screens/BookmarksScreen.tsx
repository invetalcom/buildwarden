import { sessionTitle } from "@buildwarden/shared";
import { useCallback, useEffect, useState } from "react";
import type { BookmarkListEntry, BookmarkRecord, ChatBookmarkRecord } from "@buildwarden/shared";
import { bookmarkModelDisplay } from "@buildwarden/renderer/logic";
import { InstanceBadge } from "@buildwarden/renderer";
import { Bookmark } from "lucide-react";
import { useMobileApp } from "../data/mobile-app-context";
import { errorMessage, firstLine, relativeTime } from "../lib/format";
import { AppBar } from "../components/AppBar";
import { ChatStatusPill } from "../components/StatusPill";
import { CenteredSpinner, EmptyState, InlineError, ListRow, SectionLabel } from "../components/primitives";

type RunBookmarkEntry = Omit<BookmarkRecord, "steps">;
type ChatBookmarkEntry = Omit<ChatBookmarkRecord, "steps">;
const isChatBookmark = (entry: BookmarkListEntry): entry is ChatBookmarkEntry => "originalChatId" in entry;

/**
 * Bookmarks are snapshots taken at bookmark time, not live runs, so they are read from the host
 * rather than derived from the app snapshot. The list has no steps: a row opens the run or chat.
 */
export const BookmarksScreen = () => {
  const { client, snapshot, router } = useMobileApp();
  const [runBookmarks, setRunBookmarks] = useState<RunBookmarkEntry[]>([]);
  const [chatBookmarks, setChatBookmarks] = useState<ChatBookmarkEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const entries = await client.listBookmarkEntries();
      setRunBookmarks(entries.filter((entry): entry is RunBookmarkEntry => !isChatBookmark(entry)));
      setChatBookmarks(entries.filter(isChatBookmark));
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught, "Could not load bookmarks."));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const empty = runBookmarks.length === 0 && chatBookmarks.length === 0;

  return (
    <>
      <AppBar title="Bookmarks" onBack={router.back} />

      <div className="m-scroll m-screen-enter flex-1">
        {error ? <InlineError message={error} onRetry={() => void load()} /> : null}
        {loading ? (
          <CenteredSpinner />
        ) : empty ? (
          <EmptyState icon={<Bookmark className="size-7" />} title="No bookmarks" message="Bookmark a run or chat to keep a snapshot of it." />
        ) : (
          <>
            {runBookmarks.length > 0 ? (
              <>
                <SectionLabel>Runs</SectionLabel>
                {runBookmarks.map((bookmark) => (
                  <ListRow
                    key={bookmark.id}
                    title={firstLine(sessionTitle(bookmark), "Untitled run")}
                    subtitle={`${bookmark.projectName} · ${bookmarkModelDisplay(snapshot.models, bookmark.modelId)}`}
                    trailing={relativeTime(bookmark.bookmarkedAt)}
                    className="border-b border-[var(--ec-border)]"
                    onClick={() => router.push({ name: "run", runId: bookmark.originalRunId, segment: "activity" })}
                  />
                ))}
              </>
            ) : null}

            {chatBookmarks.length > 0 ? (
              <>
                <SectionLabel>Chats</SectionLabel>
                {chatBookmarks.map((bookmark) => (
                  <ListRow
                    key={bookmark.id}
                    title={firstLine(sessionTitle(bookmark), "Untitled chat")}
                    subtitle={<><InstanceBadge entityId={bookmark.id} /> {bookmarkModelDisplay(snapshot.models, bookmark.modelId)}</>}
                    trailing={<ChatStatusPill status={bookmark.status} />}
                    className="border-b border-[var(--ec-border)]"
                    onClick={() => router.push({ name: "chat", chatId: bookmark.originalChatId })}
                  />
                ))}
              </>
            ) : null}
            <div className="h-6" />
          </>
        )}
      </div>
    </>
  );
};
