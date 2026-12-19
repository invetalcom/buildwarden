import type {
  AppSnapshot,
  ChatDetail,
  ChatEvent,
  ChatRecord,
  QueuedFollowUpRecord,
  RunDetail,
  RunEvent,
  RunListItem,
  RunStepRecord,
  UserAnchoredHistoryPageInfo,
} from "@buildwarden/shared";

/** Queue events carry the owner's whole follow-up queue. */
export const readQueuedFollowUpsFromEvent = (event: Pick<RunEvent, "metadata">): QueuedFollowUpRecord[] | null =>
  event.metadata?.followUpQueue === true && Array.isArray(event.metadata.queuedFollowUps)
    ? event.metadata.queuedFollowUps as QueuedFollowUpRecord[]
    : null;

const compareIsoTimestamps = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const isTimestampOrdered = (records: readonly { createdAt: string }[]): boolean => {
  for (let i = 1; i < records.length; i += 1) {
    if (records[i - 1]!.createdAt > records[i]!.createdAt) return false;
  }
  return true;
};

const upsertOrderedRecord = <RecordType extends { id: string; createdAt: string }>(
  records: readonly RecordType[],
  record: RecordType,
): RecordType[] => {
  const index = records.findIndex((entry) => entry.id === record.id);
  if (index >= 0) {
    const next = [...records];
    next[index] = record;
    return next;
  }
  const last = records[records.length - 1];
  if ((!last || last.createdAt <= record.createdAt) && isTimestampOrdered(records)) {
    return [...records, record];
  }
  return [...records, record].sort((left, right) => compareIsoTimestamps(left.createdAt, right.createdAt));
};

/** The first collection wins ID conflicts and must contain the freshest records. */
export const mergeOrderedRecords = <RecordType extends { id: string; createdAt: string }>(
  freshest: readonly RecordType[],
  others: readonly RecordType[],
): RecordType[] => {
  const byId = new Map(others.map((record) => [record.id, record]));
  for (const record of freshest) byId.set(record.id, record);
  // Array.sort is stable: equal timestamps retain the DB page/insertion order.
  return [...byId.values()].sort((left, right) => compareIsoTimestamps(left.createdAt, right.createdAt));
};

/**
 * Merges a refreshed latest history page into previously loaded steps without resurrecting
 * turns discarded by a rewind or deletion.
 *
 * - When the refreshed page is complete (`hasMore !== true`), it is authoritative on its own.
 * - When the refreshed page is paginated (`hasMore === true`) and the client already holds
 *   expanded earlier steps strictly before the refreshed page's first step, keep only that
 *   validated prefix ahead of the authoritative refreshed tail.
 */
export const mergeRefreshedHistoryPage = <RecordType extends { id: string }>(
  previous: { steps: readonly RecordType[]; historyPage?: UserAnchoredHistoryPageInfo } | null | undefined,
  fresh: { steps: RecordType[]; historyPage?: UserAnchoredHistoryPageInfo },
): { steps: RecordType[]; historyPage?: UserAnchoredHistoryPageInfo } => {
  const previousPage = previous?.historyPage;
  const freshPage = fresh.historyPage;
  if (!previous || !previousPage || !freshPage?.hasMore || fresh.steps.length === 0) {
    return { steps: fresh.steps, historyPage: freshPage };
  }
  const historyWasExpanded = previousPage.hasMore === false || previousPage.beforeCursor !== freshPage.beforeCursor;
  if (!historyWasExpanded) {
    return { steps: fresh.steps, historyPage: freshPage };
  }
  const anchorIndex = previous.steps.findIndex((step) => step.id === fresh.steps[0]!.id);
  if (anchorIndex <= 0) {
    return { steps: fresh.steps, historyPage: freshPage };
  }
  return {
    steps: [...previous.steps.slice(0, anchorIndex), ...fresh.steps],
    historyPage: previousPage,
  };
};

export interface RecordedRunEvents {
  revision: number;
  activeLoads: number;
  events: Array<{ revision: number; event: RunEvent }>;
}

/** Starts capturing live run events while a `getRunDetail` request is in flight. */
export const beginLiveRunEventCapture = (store: Record<string, RecordedRunEvents>, runId: string): number => {
  const entry = store[runId] ?? { revision: 0, activeLoads: 0, events: [] };
  entry.activeLoads += 1;
  store[runId] = entry;
  return entry.revision;
};

/** Buffers a live run event only while at least one detail load is in flight for that run. */
export const recordLiveRunEvent = (store: Record<string, RecordedRunEvents>, event: RunEvent): void => {
  const entry = store[event.runId];
  if (!entry || entry.activeLoads <= 0) return;
  entry.revision += 1;
  entry.events.push({ revision: entry.revision, event });
};

const REMOTE_LIVE_TRUNCATION_SUFFIX = "\n\n… live preview truncated; full content is available after refresh.";

const safeParseStepMetadata = (metadataJson: string): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(metadataJson || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

const selectReplayedText = (existing: string, incoming: string): string => {
  if (!incoming.endsWith(REMOTE_LIVE_TRUNCATION_SUFFIX)) {
    // Non-truncated incoming replacements are authoritative (including shorter final replacements such as ACP tool end).
    return incoming;
  }
  const incomingPreviewLength = incoming.length - REMOTE_LIVE_TRUNCATION_SUFFIX.length;
  const existingTruncated = existing.endsWith(REMOTE_LIVE_TRUNCATION_SUFFIX);
  const existingBodyLength = existingTruncated
    ? existing.length - REMOTE_LIVE_TRUNCATION_SUFFIX.length
    : existing.length;
  // Preserve existing full output when it is at least as full as the preview; otherwise keep the richer newer preview.
  if (!existingTruncated && existingBodyLength >= incomingPreviewLength) {
    return existing;
  }
  return existingBodyLength > incomingPreviewLength ? existing : incoming;
};

/**
 * Combines a step already returned by `getRunDetail` with a live event replayed for the same ID so
 * remote live-stream projection (2 KB tool truncation, stripped attachments) never overwrites fuller
 * persisted data while still applying newer streaming previews and final replacements.
 */
const mergeReplayedRunStep = (existing: RunStepRecord, incoming: RunStepRecord): RunStepRecord => {
  const content = selectReplayedText(existing.content, incoming.content);
  const existingMeta = safeParseStepMetadata(existing.metadataJson);
  const incomingMeta = safeParseStepMetadata(incoming.metadataJson);
  if (!existingMeta || !incomingMeta) {
    return {
      ...incoming,
      content,
      metadataJson: existing.metadataJson.length >= incoming.metadataJson.length ? existing.metadataJson : incoming.metadataJson,
    };
  }
  // Use incoming metadata as the base so fields intentionally removed by the final step
  // (such as `shellStreaming: true` when a shell command completes) do not stick around.
  // Preserve only fields shortened or stripped by remote stream projection.
  const mergedMeta: Record<string, unknown> = { ...incomingMeta };
  for (const [key, value] of Object.entries(incomingMeta)) {
    const previous = existingMeta[key];
    if (typeof value === "string" && typeof previous === "string") {
      mergedMeta[key] = selectReplayedText(previous, value);
    }
  }
  if (Array.isArray(existingMeta.attachments) && !Array.isArray(incomingMeta.attachments)) {
    mergedMeta.attachments = existingMeta.attachments;
  }
  return {
    ...incoming,
    content,
    metadataJson: JSON.stringify(mergedMeta),
  };
};

/** Replays live run events observed after a detail request started onto its response. */
export const replayLiveRunEventsSince = (
  detail: RunDetail,
  store: Record<string, RecordedRunEvents>,
  runId: string,
  revisionAtStart: number,
): RunDetail => {
  const entry = store[runId];
  if (!entry || entry.events.length === 0) return detail;
  return entry.events
    .filter(({ revision }) => revision > revisionAtStart)
    .reduce((current, { event }) => {
      if (!event.step) return applyLiveRunEventToDetail(current, event);
      const existing = current.steps.find((candidate) => candidate.id === event.step!.id);
      if (!existing) return applyLiveRunEventToDetail(current, event);
      return applyLiveRunEventToDetail(current, {
        ...event,
        step: mergeReplayedRunStep(existing, event.step),
      });
    }, detail);
};

/** Releases one in-flight detail capture and drops buffered events once no loads remain. */
export const endLiveRunEventCapture = (store: Record<string, RecordedRunEvents>, runId: string): void => {
  const entry = store[runId];
  if (!entry) return;
  entry.activeLoads = Math.max(0, entry.activeLoads - 1);
  if (entry.activeLoads === 0) {
    entry.events = [];
  }
};

/** Clears buffered events (for example after a rewind) without disturbing active load counts. */
export const clearLiveRunEventCapture = (store: Record<string, RecordedRunEvents>, runId: string): void => {
  const entry = store[runId];
  if (!entry) return;
  entry.revision += 1;
  entry.events = [];
};

const activeOrchestrationStatuses = new Set(["active", "waiting", "paused", "attention"]);

const isActiveRun = (run: RunListItem): boolean =>
  ["queued", "preparing", "running"].includes(run.status) ||
  (typeof run.orchestrationStatus === "string" && activeOrchestrationStatuses.has(run.orchestrationStatus));

/** Applies one authoritative run row to every denormalized list in the app snapshot. */
export const applyLiveRunToSnapshot = (snapshot: AppSnapshot, run: RunListItem): AppSnapshot => ({
  ...snapshot,
  projects: snapshot.projects.map((entry) => {
    if (entry.project.id !== run.projectId) return entry;
    const standardRuns = [...entry.runs, ...entry.forLaterRuns];
    const existingStandardIndex = standardRuns.findIndex((candidate) => candidate.id === run.id);
    if (run.kind === "standard") {
      if (existingStandardIndex >= 0) standardRuns[existingStandardIndex] = run;
      else standardRuns.unshift(run);
    }
    const runs = standardRuns.filter((candidate) => candidate.listVisibility !== "for-later");
    const forLaterRuns = standardRuns.filter((candidate) => candidate.listVisibility === "for-later");
    const orchestratedRuns = entry.orchestratedRuns.map((candidate) => candidate.id === run.id ? run : candidate);
    // A Project Lab implementation is listed only with its thread.
    const labThreads = entry.labThreads.some((item) => item.thread.implementationRunId === run.id)
      ? entry.labThreads.map((item) => item.thread.implementationRunId === run.id ? { ...item, implementationRun: run } : item)
      : entry.labThreads;
    return {
      ...entry,
      runs,
      forLaterRuns,
      orchestratedRuns,
      labThreads,
      activeRuns: runs.filter(isActiveRun),
      recentRuns: runs.slice(0, 12),
    };
  }),
});

/** Applies one authoritative chat row to the lightweight chat list. */
export const applyLiveChatToSnapshot = (snapshot: AppSnapshot, chat: ChatRecord): AppSnapshot => {
  if (chat.runId !== null) return snapshot;
  const summary = {
    id: chat.id,
    prompt: chat.prompt,
    title: chat.title,
    titleGenerationEnabled: chat.titleGenerationEnabled,
    titleGenerationPending: chat.titleGenerationPending,
    status: chat.status,
    createdAt: chat.createdAt,
    runId: chat.runId,
  };
  const index = snapshot.chats.findIndex((candidate) => candidate.id === chat.id);
  if (index < 0) return { ...snapshot, chats: [summary, ...snapshot.chats] };
  const chats = [...snapshot.chats];
  chats[index] = summary;
  return { ...snapshot, chats };
};

export const isTerminalRunEvent = (event: Pick<RunEvent, "title">): boolean =>
  event.title === "Run completed" || event.title === "Run failed" || event.title === "Run cancelled";

export const isTerminalChatEvent = (event: Pick<ChatEvent, "type" | "title">): boolean =>
  event.title === "Chat completed" || event.title === "Chat failed" || event.title === "Chat cancelled" || event.type === "error";

/** Most steps merge into the open detail, but validation rounds live outside the steps. */
export const runEventNeedsDetailRefresh = (event: Pick<RunEvent, "type" | "title" | "step" | "metadata">): boolean =>
  !event.metadata?.sessionTitle && (!event.step || event.type === "diff-updated" || isTerminalRunEvent(event) || Boolean(event.metadata?.councilRoundId));

/** Terminal chat events carry a step too; older hosts omit `event.chat`, so refresh on them as well. */
export const chatEventNeedsDetailRefresh = (event: Pick<ChatEvent, "type" | "title" | "step" | "chat" | "metadata">): boolean =>
  !event.metadata?.sessionTitle && !readQueuedFollowUpsFromEvent(event) && (!event.step || (!event.chat && isTerminalChatEvent(event)));

export const applyLiveRunEventToDetail = (detail: RunDetail, event: RunEvent): RunDetail => ({
  ...(detail.workspaceSetup ? { workspaceSetup: detail.workspaceSetup } : {}),
  ...detail,
  run: event.run ?? detail.run,
  ...(detail.workspaceSetup && event.metadata?.workspaceSetup === true && ["running", "completed", "failed"].includes(String(event.metadata.setupStatus)) ? { workspaceSetup: { ...detail.workspaceSetup, status: event.metadata.setupStatus as "running" | "completed" | "failed" } } : {}),
  steps: event.step ? upsertOrderedRecord(detail.steps, event.step) : detail.steps,
  queuedFollowUps: readQueuedFollowUpsFromEvent(event) ?? detail.queuedFollowUps,
});

export const applyLiveChatEventToDetail = (detail: ChatDetail, event: ChatEvent): ChatDetail => ({
  ...detail,
  chat: event.chat ?? detail.chat,
  steps: event.step ? upsertOrderedRecord(detail.steps, event.step) : detail.steps,
  queuedFollowUps: readQueuedFollowUpsFromEvent(event) ?? detail.queuedFollowUps,
});
