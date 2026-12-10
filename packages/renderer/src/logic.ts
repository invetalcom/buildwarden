/**
 * Presentation-free logic shared between the desktop renderer UI and the mobile web UI
 * (`apps/web/src/mobile`). Everything re-exported here must stay free of JSX and of any
 * dependency on desktop components, so a second UI can reuse run/diff/status semantics
 * without reusing desktop templates.
 *
 * Consumed as `@buildwarden/renderer/logic`. Additive only — this file adds a second
 * entry point and never changes what `./index.ts` exposes to the desktop app.
 */
export { scopedId, parseScopedId, mapEntityIds } from "./lib/instance-identity";

export {
  EMPTY_SNAPSHOT,
  buildModelExecutionProfile,
  buildRunReasoningInput,
  findProjectRun,
  harnessTypeForProvider,
  isRunContinuable,
  latestRunTokenUsage,
  pickProjectBranch,
  readRunTokenUsage,
  resolveRunModelConfiguration,
  resolveProviderComposerPrompt,
  snapshotContainsRunId,
  type RunReasoningInput,
} from "./components/app/app-model";

export {
  USAGE_BREAKDOWN_OPTIONS,
  USAGE_RANGE_OPTIONS,
  buildUsageAnalytics,
  buildUsageTimeSeries,
  cacheHitRate,
  costPerMillionTokens,
  formatDelta,
  formatPercent,
  formatRate,
  formatTokenCount,
  formatUsageBucket,
  formatUsd,
  formatUsdAxis,
  providerTypeLabel,
  usageDelta,
  type UsageAnalytics,
  type UsageBreakdown,
  type UsageBreakdownRow,
  type UsageFilters,
  type UsageModelEntry,
  type UsageProjectEntry,
  type UsageTimeSeries,
} from "./components/app/usage-analytics";

export {
  RUN_DISPLAY_STATUS_LABELS,
  isRunDisplayStatusActive,
  resolveRunDisplayStatus,
  runDisplayStatusTone,
  statusLabel,
  runThemeState,
  type RunDisplayStatus,
} from "./components/app/run-display-status";

export { toolLabel, withoutWorkspaceCd, workspaceRelativePath } from "./lib/tool-labels";

export {
  buildActivityEntries,
  buildTimelineRenderItems,
  deriveRunSubagents,
  describeActivityDetail,
  describeToolTarget,
  getActivityEntryKey,
  getLatestPlanDecisionText,
  isRunCompletionStatus,
  readUserInputAnswers,
  readUserInputQuestions,
  shouldAutoCollapseReasoning,
  type ActivityEntry,
  type RunActivityRun,
  type RunActivityStep,
  type SingleActivityEntry,
  type SubagentActivityEntry,
  type TimelineRenderItem,
} from "./components/app/run-activity-model";

export { recentRunOrderTimestamp } from "./components/app/sidebar-run-ordering";

export {
  countChangedFilesInDiff,
  looksLikeGitDiff,
  normalizeDiffPathSegment,
  summarizeDiffStats,
  type GitDiffFileStat,
} from "./components/app/git-diff-detect";
export {
  diffFileMatchesPath,
  diffFileMatchesQuery,
  parseGitDiffFiles,
} from "./components/app/git-diff-utils";

export { PROVIDER_TYPE_LABELS } from "./components/app/provider-model-labels";
export type { ProjectPageTab } from "./components/app/project-page-tabs";
export {
  getStoredAttachmentDownloadMimeType,
  getStoredAttachmentMessageContent,
  getStoredAttachmentRenderMode,
  getStoredAttachmentTextPreview,
  groupStoredAttachments,
  inferStoredAttachmentKind,
  type StoredAttachmentDisplayItem,
  type StoredAttachmentKind,
  type StoredAttachmentRenderMode,
} from "./components/app/stored-chat-attachment-utils";

export { useStoredAttachmentPayloads, type DisplayAttachment } from "./lib/stored-attachment-data";

export { deriveLatestRunPlanProgress, type DerivedRunPlanProgress } from "./lib/run-plan-progress";
export { parseSearchTerms, runMatchesSearch, type RunSearchFields } from "./lib/run-search";
export { bookmarkModelDisplay } from "./lib/bookmark-model";
export { APP_VERSION, APP_VERSION_DATE } from "./lib/app-build-meta";
export {
  applyLiveChatEventToDetail,
  applyLiveChatToSnapshot,
  applyLiveRunEventToDetail,
  applyLiveRunToSnapshot,
  chatEventNeedsDetailRefresh,
  isTerminalChatEvent,
  mergeOrderedRecords,
  mergeRefreshedHistoryPage,
  readQueuedFollowUpsFromEvent,
} from "./lib/live-state";
export { replaceEqualDeep } from "./lib/structural-sharing";
export {
  buildRunForgeAgentPrompt,
  runForgeReadinessLabel,
  type RunForgeAgentAction,
} from "./components/app/run-forge-ui";
export { isVisibleChatStep } from "./lib/chat-transcript";
export { useLatestRef } from "./lib/use-latest-ref";
export { setVisibleInterval } from "./lib/visible-interval";
export { hasCouncilSurface, useCouncilRounds } from "./components/app/use-council";
