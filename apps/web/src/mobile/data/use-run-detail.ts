import { useLatestRef } from "@buildwarden/renderer/logic";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RunDetail, RunEvent, RunForgeRequestChangedPayload, RunWorktreeDiffResult, WorkspaceRevision } from "@buildwarden/shared";
import type { BuildWardenClient } from "@buildwarden/renderer";
import { applyLiveRunEventToDetail, mergeOrderedRecords, readQueuedFollowUpsFromEvent } from "@buildwarden/renderer/logic";
import { errorMessage } from "../lib/format";
import { hasUnhydratedAttachmentMetadata } from "../lib/task-attachments";

const RELOAD_DEBOUNCE_MS = 400;

export interface RunDetailStore {
  detail: RunDetail | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  historyLoading: boolean;
  loadEarlierHistory: () => Promise<void>;
  /** Worktree diff text; empty until {@link loadDiff} has been called at least once. */
  diff: string;
  diffRevision?: WorkspaceRevision | null;
  diffLoading: boolean;
  diffError: string | null;
  diffUnavailable: boolean;
  /** Files the host left out of a patch too large to show. */
  diffOmittedFiles: string[];
  loadDiff: () => Promise<void>;
}

/**
 * Loads one run and keeps it live.
 *
 * The worktree diff is fetched separately and only on demand: `getRunWorktreeDiff` is the slow
 * call on large repos, and on a phone it is behind a tab the user may never open.
 */
export const useRunDetail = (client: BuildWardenClient, runId: string | null): RunDetailStore => {
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const detailRef = useLatestRef<RunDetail | null>(detail);
  const [loading, setLoading] = useState(Boolean(runId));
  const [errorState, setErrorState] = useState<{ source: "detail" | "history"; message: string } | null>(null);
  const error = errorState?.message ?? null;
  const [historyLoading, setHistoryLoading] = useState(false);
  const [diffRevision, setDiffRevision] = useState<WorkspaceRevision | null | undefined>(undefined);
  const [diff, setDiff] = useState("");
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffUnavailable, setDiffUnavailable] = useState(false);
  const [diffOmittedFiles, setDiffOmittedFiles] = useState<string[]>([]);
  const diffRequested = useRef(false);
  const timerRef = useRef<number | null>(null);
  // Both fetches are keyed by a runId that changes under them as the user navigates. On a phone
  // link the previous run's response can easily land after the new one's, so every write is gated
  // on still being the newest request.
  const loadRequestRef = useRef(0);
  const activeLoadRequestRef = useRef<number | null>(null);
  const liveEventRevisionRef = useRef(0);
  const recentLiveEventsRef = useRef<Array<{ revision: number; event: RunEvent }>>([]);
  const diffRequestRef = useRef(0);
  // Earlier turns are fetched for one run on one client. Opening another run or connection starts
  // a new generation, and a response from an older one is dropped.
  const historyRequestRef = useRef(0);
  const forgeProbeRunIdRef = useRef<string | null>(null);
  const latestForgeEventRef = useRef<RunForgeRequestChangedPayload | null>(null);

  const load = useCallback(async (silent: boolean) => {
    const requestId = ++loadRequestRef.current;
    activeLoadRequestRef.current = requestId;
    const revisionAtStart = liveEventRevisionRef.current;
    const forgeAtStart = latestForgeEventRef.current;
    if (!runId) {
      recentLiveEventsRef.current = [];
      activeLoadRequestRef.current = null;
      setDetail(null);
      setErrorState(null);
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const next = await client.getRunDetail(runId);
      if (loadRequestRef.current !== requestId) return;
      const revisionAtCompletion = liveEventRevisionRef.current;
      let merged = recentLiveEventsRef.current
        .filter(({ revision, event }) => revision > revisionAtStart && event.runId === runId)
        .reduce((current, { event }) => applyLiveRunEventToDetail(current, event), next);
      const latestForge = latestForgeEventRef.current;
      if (latestForge !== forgeAtStart && latestForge?.runId === runId) {
        merged = { ...merged, run: { ...merged.run, forgeRequest: latestForge.forgeRequest } };
      }
      recentLiveEventsRef.current = recentLiveEventsRef.current.filter(({ revision }) => revision > revisionAtCompletion);
      setDetail((current) => {
        const currentPage = current?.historyPage;
        const historyWasExpanded = silent && current?.run.id === merged.run.id && Boolean(currentPage &&
          (currentPage.beforeCursor !== merged.historyPage?.beforeCursor || currentPage.hasMore === false));
        return historyWasExpanded
          ? { ...merged, steps: mergeOrderedRecords(merged.steps, current!.steps), historyPage: currentPage }
          : merged;
      });
      setErrorState(null);
    } catch (caught) {
      if (loadRequestRef.current !== requestId) return;
      setErrorState({ source: "detail", message: errorMessage(caught, "Could not load this run.") });
    } finally {
      if (activeLoadRequestRef.current === requestId) activeLoadRequestRef.current = null;
      if (loadRequestRef.current === requestId) setLoading(false);
    }
  }, [client, runId]);

  const reload = useCallback(() => load(false), [load]);

  const loadEarlierHistory = useCallback(async () => {
    if (!runId || historyLoading) return;
    const page = detailRef.current?.historyPage;
    if (!page?.hasMore || !page.beforeCursor) return;
    const request = { beforeCursor: page.beforeCursor, snapshotRevision: page.snapshotRevision };
    const requestId = ++historyRequestRef.current;
    const current = () => historyRequestRef.current === requestId;
    setHistoryLoading(true);
    try {
      const result = await client.getEarlierRunHistory(runId, request);
      if (!current()) return;
      if (result.stale) {
        await load(false);
        return;
      }
      setDetail((detail) => detail?.run.id === runId && detail.historyPage?.beforeCursor === request.beforeCursor
        ? { ...detail, steps: mergeOrderedRecords(result.steps, detail.steps), historyPage: result.page }
        : detail);
      setErrorState((previous) => (previous?.source === "history" ? null : previous));
    } catch (err) {
      if (current()) setErrorState({ source: "history", message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (current()) setHistoryLoading(false);
    }
  }, [client, detailRef, historyLoading, load, runId]);

  // `load` changes with the run and the client. Requests for the previous one are dropped during the
  // commit: a passive effect may run after a pending response has already continued.
  useLayoutEffect(() => {
    historyRequestRef.current += 1;
    loadRequestRef.current += 1;
  }, [load]);

  useEffect(() => {
    let active = true;
    const diffRequests = diffRequestRef;
    ++diffRequests.current;
    setHistoryLoading(false);
    diffRequested.current = false;
    setDiffLoading(false);
    setDiff("");
    setDiffRevision(undefined);
    setDiffError(null);
    setDiffUnavailable(false);
    setDiffOmittedFiles([]);
    void load(false);
    if (runId && forgeProbeRunIdRef.current !== runId && document.visibilityState !== "hidden") {
      forgeProbeRunIdRef.current = runId;
      void client.refreshRunForgeRequest(runId, { automatic: true, onOpen: true })
        .then(() => active ? load(true) : undefined)
        .catch(() => undefined);
    }
    return () => { active = false; ++diffRequests.current; };
  }, [client, load, runId, detailRef]);

  const loadDiff = useCallback(async () => {
    if (!runId) return;
    const requestId = ++diffRequestRef.current;
    diffRequested.current = true;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const result: RunWorktreeDiffResult = await client.getRunWorktreeDiff(runId);
      if (diffRequestRef.current !== requestId) return;
      setDiff(result.diff ?? "");
      setDiffOmittedFiles(result.omittedFiles ?? []);
      setDiffRevision(result.diffRevision ?? null);
      setDiffUnavailable(result.worktreeUnavailable === true);
    } catch (caught) {
      if (diffRequestRef.current !== requestId) return;
      setDiffError(errorMessage(caught, "Could not load the diff."));
    } finally {
      if (diffRequestRef.current === requestId) setDiffLoading(false);
    }
  }, [client, runId]);

  useEffect(() => {
    if (!runId) return;
    const unsubscribe = client.onRunEvent((event) => {
      if (event.runId !== runId) return;
      const revision = ++liveEventRevisionRef.current;
      if (activeLoadRequestRef.current !== null) recentLiveEventsRef.current.push({ revision, event });
      if (event.step || event.run || readQueuedFollowUpsFromEvent(event)) {
        setDetail((current) => current ? applyLiveRunEventToDetail(current, event) : current);
      }
      if (event.step && event.type !== "diff-updated" && !hasUnhydratedAttachmentMetadata(event.step.metadataJson)) return;
      if (event.metadata?.sessionTitle) return;
      // Queue events carry the whole queue, which the patch above already applied.
      if (readQueuedFollowUpsFromEvent(event)) return;
      if (timerRef.current !== null) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void load(true);
        // Only keep the diff warm once the user has actually opened it.
        if (diffRequested.current) void loadDiff();
      }, RELOAD_DEBOUNCE_MS);
    });
    const unsubscribeSettings = client.onAppSettingsChanged?.(() => { void load(true); });
    const unsubscribeReconnected = client.onLiveStreamReconnected?.(() => {
      void load(true);
      if (diffRequested.current) void loadDiff();
    });
    const unsubscribeForge = client.onRunForgeRequestChanged((event) => {
      if (event.runId !== runId) return;
      latestForgeEventRef.current = event;
      setDetail((current) => current?.run.id === runId ? { ...current, run: { ...current.run, forgeRequest: event.forgeRequest } } : current);
    });
    return () => {
      unsubscribe();
      unsubscribeForge();
      unsubscribeSettings?.();
      unsubscribeReconnected?.();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [client, load, loadDiff, runId]);

  useEffect(() => {
    const refreshForge = () => {
      if (document.visibilityState !== "visible") return;
      if (runId) {
        const state = detailRef.current?.run.forgeRequest?.state;
        if (state !== "closed" && state !== "merged") void client.refreshRunForgeRequest(runId, { automatic: true }).catch(() => undefined);
      }
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void load(true);
      refreshForge();
    };
    document.addEventListener("visibilitychange", onVisible);
    const interval = window.setInterval(refreshForge, 60_000);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(interval);
    };
  }, [client, load, runId, detailRef]);

  return {
    detail,
    loading,
    error,
    reload,
    historyLoading,
    loadEarlierHistory,
    diff,
    diffRevision,
    diffLoading,
    diffError,
    diffUnavailable,
    diffOmittedFiles,
    loadDiff,
  };
};
