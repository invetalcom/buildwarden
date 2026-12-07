import { useLatestRef } from "@buildwarden/renderer/logic";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatDetail, ChatEvent } from "@buildwarden/shared";
import type { BuildWardenClient } from "@buildwarden/renderer";
import { applyLiveChatEventToDetail, isTerminalChatEvent, mergeOrderedRecords, readQueuedFollowUpsFromEvent } from "@buildwarden/renderer/logic";
import { errorMessage } from "../lib/format";
import { hasUnhydratedAttachmentMetadata } from "../lib/task-attachments";

const RELOAD_DEBOUNCE_MS = 300;

export interface ChatDetailStore {
  detail: ChatDetail | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  historyLoading: boolean;
  loadEarlierHistory: () => Promise<void>;
}

export const useChatDetail = (client: BuildWardenClient, chatId: string | null): ChatDetailStore => {
  const [detail, setDetail] = useState<ChatDetail | null>(null);
  const detailRef = useLatestRef<ChatDetail | null>(detail);
  const [loading, setLoading] = useState(Boolean(chatId));
  const [historyLoading, setHistoryLoading] = useState(false);
  const [errorState, setErrorState] = useState<{ source: "detail" | "history"; message: string } | null>(null);
  const error = errorState?.message ?? null;
  const timerRef = useRef<number | null>(null);
  const activeLoadRequestRef = useRef<number | null>(null);
  const liveEventRevisionRef = useRef(0);
  const recentLiveEventsRef = useRef<Array<{ revision: number; event: ChatEvent }>>([]);
  // The chatId changes under an in-flight fetch as the user navigates; only the newest request may
  // write state, or a slow response for the previous chat overwrites this one.
  const requestRef = useRef(0);
  // Earlier turns are fetched for one chat on one client. Opening another chat or connection starts
  // a new generation, and a response from an older one is dropped.
  const historyRequestRef = useRef(0);

  const load = useCallback(async (silent: boolean) => {
    const requestId = ++requestRef.current;
    activeLoadRequestRef.current = requestId;
    const revisionAtStart = liveEventRevisionRef.current;
    if (!chatId) {
      recentLiveEventsRef.current = [];
      activeLoadRequestRef.current = null;
      setDetail(null);
      setErrorState(null);
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const next = await client.getChatDetail(chatId);
      if (requestRef.current !== requestId) return;
      const revisionAtCompletion = liveEventRevisionRef.current;
      const merged = recentLiveEventsRef.current
        .filter(({ revision, event }) => revision > revisionAtStart && event.chatId === chatId)
        .reduce((current, { event }) => applyLiveChatEventToDetail(current, event), next);
      recentLiveEventsRef.current = recentLiveEventsRef.current.filter(({ revision }) => revision > revisionAtCompletion);
      setDetail((current) => {
        const currentPage = current?.historyPage;
        const historyWasExpanded = silent && current?.chat.id === merged.chat.id && Boolean(currentPage &&
          (currentPage.beforeCursor !== merged.historyPage?.beforeCursor || currentPage.hasMore === false));
        return historyWasExpanded
          ? { ...merged, steps: mergeOrderedRecords(merged.steps, current!.steps), historyPage: currentPage }
          : merged;
      });
      setErrorState(null);
    } catch (caught) {
      if (requestRef.current !== requestId) return;
      setErrorState({ source: "detail", message: errorMessage(caught, "Could not load this chat.") });
    } finally {
      if (activeLoadRequestRef.current === requestId) activeLoadRequestRef.current = null;
      if (requestRef.current === requestId) setLoading(false);
    }
  }, [client, chatId]);

  // `load` changes with the chat and the client. Requests for the previous one are dropped during the
  // commit: a passive effect may run after a pending response has already continued.
  useLayoutEffect(() => {
    historyRequestRef.current += 1;
    requestRef.current += 1;
  }, [load]);

  useEffect(() => {
    setHistoryLoading(false);
    void load(false);
  }, [load]);

  const loadEarlierHistory = useCallback(async () => {
    if (!chatId || historyLoading) return;
    const page = detailRef.current?.historyPage;
    if (!page?.hasMore || !page.beforeCursor) return;
    const request = { beforeCursor: page.beforeCursor, snapshotRevision: page.snapshotRevision };
    const requestId = ++historyRequestRef.current;
    const current = () => historyRequestRef.current === requestId;
    setHistoryLoading(true);
    try {
      const result = await client.getEarlierChatHistory(chatId, request);
      if (!current()) return;
      if (result.stale) {
        await load(false);
        return;
      }
      setDetail((detail) => detail?.chat.id === chatId && detail.historyPage?.beforeCursor === request.beforeCursor
        ? { ...detail, steps: mergeOrderedRecords(result.steps, detail.steps), historyPage: result.page }
        : detail);
      setErrorState((previous) => (previous?.source === "history" ? null : previous));
    } catch (caught) {
      if (current()) setErrorState({ source: "history", message: errorMessage(caught, "Could not load earlier turns.") });
    } finally {
      if (current()) setHistoryLoading(false);
    }
  }, [chatId, client, detailRef, historyLoading, load]);

  useEffect(() => {
    if (!chatId) return;
    const unsubscribe = client.onChatEvent((event) => {
      if (event.chatId !== chatId) return;
      const revision = ++liveEventRevisionRef.current;
      if (activeLoadRequestRef.current !== null) recentLiveEventsRef.current.push({ revision, event });
      if (event.step || event.chat || readQueuedFollowUpsFromEvent(event)) {
        setDetail((current) => current ? applyLiveChatEventToDetail(current, event) : current);
      }
      const needsTerminalRefresh = !event.chat && isTerminalChatEvent(event);
      if (event.step && !hasUnhydratedAttachmentMetadata(event.step.metadataJson) && !needsTerminalRefresh) return;
      if (event.metadata?.sessionTitle) return;
      // Queue events carry the whole queue, which the patch above already applied.
      if (readQueuedFollowUpsFromEvent(event)) return;
      if (needsTerminalRefresh) {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        void load(true);
        return;
      }
      if (timerRef.current !== null) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void load(true);
      }, RELOAD_DEBOUNCE_MS);
    });
    const unsubscribeSettings = client.onAppSettingsChanged?.(() => { void load(true); });
    const unsubscribeReconnected = client.onLiveStreamReconnected?.(() => { void load(true); });
    return () => {
      unsubscribe();
      unsubscribeSettings?.();
      unsubscribeReconnected?.();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [chatId, client, load]);

  useEffect(() => {
    if (!chatId) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void load(true);
    };
    const onOnline = () => {
      void load(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [chatId, load]);

  return { detail, loading, error, reload: () => load(false), historyLoading, loadEarlierHistory };
};
