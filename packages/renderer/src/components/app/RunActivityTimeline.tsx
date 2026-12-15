import { APP_LOCALE } from "@buildwarden/shared";
import { useLatestRef } from "../../lib/use-latest-ref";
import { ResponseCitationContext } from "../../lib/response-citation-context";
import { revealRenderedResponse, type ResponseCitation } from "../../lib/response-citation";
import { memo, useCallback, useEffect, useLayoutEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type RunEventType,
  type RunTimelineDensity,
  type RunUserInputAnswers,
} from "@buildwarden/shared";
import { Spinner } from "../ui/motion";
import { AgentWorkingIndicator } from "../ui/agent-working-indicator";
import { cn } from "../../lib/cn";
import { toolLabel, workspaceRelativePath } from "../../lib/tool-labels";
import { AgentLogRow, AgentWorklog } from "./agent-worklog";
import { RunPlanDecisionCard } from "./RunPlanDecisionCard";
import { ActivitySubagentCard } from "./run-activity-subagent-card";
import { SingleActivityEntryView, SingleGroupActivityEntry, type ActivityRenderContext } from "./run-activity-entry-views";
import {
  ActivityDiffBatchRow,
  ActivityToolBatchGroup,
  type DiffBatchSummarizedRow,
} from "./run-activity-tool-rows";
import { canCancelToolBatchShell, summarizeToolBatchItems } from "./run-activity-tool-model";
import {
  buildActivityEntries,
  buildTimelineRenderItems,
  buildTurnDurationLabels,
  findFinalAnswerEntries,
  getLatestPlanDecisionText,
  getToolBatchStableId,
  isRunCancellationStep,
  readUserInputQuestions,
  shouldAutoCollapseReasoning,
  type ActivityEntry,
  type RunActivityRun,
  type RunActivityStep,
  type TimelineRenderItem,
} from "./run-activity-model";
import {
  captureVirtualPrependAnchor,
  restoreVirtualPrependAnchor,
  scrollVirtualTimelineToBoundary,
} from "./run-activity-scroll";
import { ScrollBoundaryControls } from "./ScrollBoundaryControls";
import { useRunToolCallCollapseThreshold } from "../../lib/run-tool-call-collapse-settings";
import { writeClipboardText } from "../../lib/clipboard";

const assignTimelineRef = (ref: Ref<HTMLDivElement> | undefined, node: HTMLDivElement | null) => {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(node);
    return;
  }
  (ref as { current: HTMLDivElement | null }).current = node;
};

const estimateTextContentSize = (content: string, density: RunTimelineDensity) => {
  const lineHeight = density === "detailed" ? 20 : 18;
  let lines = 0;
  for (const line of content.split("\n")) {
    lines += Math.max(1, Math.ceil(line.length / 90));
  }
  return Math.min(1200, 44 + lines * lineHeight);
};

const estimateGroupedEntrySize = (
  entry: Extract<ActivityEntry, { kind: "single-group" }>,
  density: RunTimelineDensity,
) => {
  if (entry.groupKey === "status") return 8 + entry.items.length * 18;
  if (entry.groupKey === "user") return 24 + entry.items.length * 44;
  const contentSize = entry.items.reduce(
    (total, groupItem) => total + estimateTextContentSize(groupItem.step.content, density),
    0,
  );
  return Math.min(1600, 24 + contentSize);
};

const estimateSingleEntrySize = (
  entry: Extract<ActivityEntry, { kind: "single" }>,
  density: RunTimelineDensity,
  expandedReasoningStepIds: Record<string, boolean>,
) => {
  const fixedSizes: Partial<Record<RunEventType, number>> = {
    status: 26,
    request: 190,
    "user-input-requested": 190,
    "approval-requested": 130,
    "approval-resolved": 130,
    "plan-progress": 150,
    plan: 260,
    "plan-updated": 260,
    "diff-updated": 260,
    error: 120,
  };
  if (isRunCancellationStep(entry.step)) return fixedSizes.status!;
  // A settled question is collapsed to its answers.
  if (entry.step.eventType === "user-input-requested" && entry.metadata.requestStatus !== "opened") {
    const questionCount = readUserInputQuestions(entry.metadata).length;
    if (questionCount > 0) return 40 + (questionCount > 1 ? questionCount * 18 : 0);
  }
  const fixedSize = fixedSizes[entry.step.eventType];
  if (fixedSize !== undefined) return fixedSize;

  const isCollapsedReasoning =
    entry.metadata.assistantKind === "reasoning" &&
    shouldAutoCollapseReasoning(entry.step.content) &&
    !expandedReasoningStepIds[entry.step.id];
  return isCollapsedReasoning ? 56 : estimateTextContentSize(entry.step.content, density);
};

const estimateActivityEntrySize = (
  entry: ActivityEntry,
  density: RunTimelineDensity,
  expandedReasoningStepIds: Record<string, boolean>,
  expandedToolBatchIds: Record<string, boolean>,
  toolCallCollapseThreshold: number,
  run: RunActivityRun,
  readOnly: boolean,
  onCancelRunShell: ((run: RunActivityRun, toolCallId: string) => void) | undefined,
) => {
  if (entry.kind === "tool-batch") {
    const mustRemainExpanded = summarizeToolBatchItems(entry.items, run.worktreePath).some((item) =>
      canCancelToolBatchShell(item, run, readOnly, onCancelRunShell),
    );
    const collapsed = entry.items.length > toolCallCollapseThreshold
      && !mustRemainExpanded
      && !expandedToolBatchIds[getToolBatchStableId(entry)];
    if (collapsed) return density === "detailed" ? 64 : 52;
    return Math.min(420, 42 + entry.items.length * (density === "detailed" ? 34 : 24));
  }
  if (entry.kind === "diff-batch") return Math.min(360, 42 + entry.items.length * 34);
  if (entry.kind === "tool") return 48;
  if (entry.kind === "subagent") return 96;
  if (entry.kind === "single-group") return estimateGroupedEntrySize(entry, density);
  return estimateSingleEntrySize(entry, density, expandedReasoningStepIds);
};

const estimateTimelineItemSize = (
  item: TimelineRenderItem | undefined,
  density: RunTimelineDensity,
  expandedReasoningStepIds: Record<string, boolean>,
  expandedToolBatchIds: Record<string, boolean>,
  toolCallCollapseThreshold: number,
  run: RunActivityRun,
  readOnly: boolean,
  onCancelRunShell: ((run: RunActivityRun, toolCallId: string) => void) | undefined,
) => {
  if (!item) return 80;
  if (item.kind === "end") return density === "compact" ? 8 : 18;
  if (item.kind === "loading") return 62;
  if (item.kind === "plan-decision") return 170;
  return estimateActivityEntrySize(
    item.entry,
    density,
    expandedReasoningStepIds,
    expandedToolBatchIds,
    toolCallCollapseThreshold,
    run,
    readOnly,
    onCancelRunShell,
  );
};

type TimelineRenderContext = ActivityRenderContext & {
  density: RunTimelineDensity;
  activeSubagentFocus: { subagentId: string; nonce: number } | null;
  onCancelRunShell?: (run: RunActivityRun, toolCallId: string) => void;
  onSubmitPlanFeedback?: (feedback: string) => Promise<void>;
  toolCallCollapseThreshold: number;
  expandedToolBatchIds: Record<string, boolean>;
  onToggleToolBatch: (batchId: string) => void;
  endRef?: Ref<HTMLDivElement>;
  endClassName?: string;
};

const ActivityEntryView = ({ entry, context }: Readonly<{ entry: ActivityEntry; context: TimelineRenderContext }>) => {
  const {
    run,
    density,
    busy,
    readOnly,
    rowTime,
    compactContent,
    activeSubagentFocus,
    onCancelRunShell,
    onOpenWorkspaceFile,
    toolCallCollapseThreshold,
    expandedToolBatchIds,
    onToggleToolBatch,
  } = context;

  if (entry.kind === "diff-batch") {
    const summarizedItems = entry.items.map<DiffBatchSummarizedRow>(({ step, metadata }) => {
      const toolName = typeof metadata.toolName === "string" ? toolLabel(metadata.toolName) : step.title.replace(/^Diff updated:\s*/i, "") || "Diff";
      const path = typeof metadata.path === "string" ? workspaceRelativePath(metadata.path, run.worktreePath) : null;
      const content = typeof metadata.writeFileUnifiedDiff === "string" ? metadata.writeFileUnifiedDiff : step.content;
      return {
        id: step.id,
        title: step.title,
        toolName,
        path,
        content,
        createdAt: step.createdAt,
      };
    });
    const latestTimestamp = summarizedItems[summarizedItems.length - 1]?.createdAt ?? entry.items[0]?.step.createdAt;

    return (
      <AgentLogRow
        tone="diff"
        label={`Diffs (${entry.items.length})`}
        time={rowTime(latestTimestamp ? new Date(latestTimestamp).toLocaleTimeString(APP_LOCALE) : null)}
      >
        <div className="agent-tool-stack agent-tool-stack--bare">
          {summarizedItems.map((item) => (
            <ActivityDiffBatchRow key={item.id} item={item} density={density} onOpenWorkspaceFile={onOpenWorkspaceFile} />
          ))}
        </div>
      </AgentLogRow>
    );
  }

  if (entry.kind === "tool-batch") {
    const summarizedItems = summarizeToolBatchItems(entry.items, run.worktreePath);
    const latestTimestamp = summarizedItems[summarizedItems.length - 1]?.createdAt ?? entry.items[0]?.callStep?.createdAt;
    const batchId = getToolBatchStableId(entry);
    const hasCancellableShell = summarizedItems.some((item) =>
      canCancelToolBatchShell(item, run, readOnly, onCancelRunShell),
    );
    const collapsible = entry.items.length > toolCallCollapseThreshold && !hasCancellableShell;
    const expanded = !collapsible || expandedToolBatchIds[batchId] === true;

    return (
      <AgentLogRow
        tone="tools"
        label={`Tools (${entry.items.length})`}
        time={rowTime(latestTimestamp ? new Date(latestTimestamp).toLocaleTimeString(APP_LOCALE) : null)}
      >
        <ActivityToolBatchGroup
          items={summarizedItems}
          totalCount={entry.items.length}
          batchId={batchId}
          collapsible={collapsible}
          expanded={expanded}
          run={run}
          density={density}
          busy={busy}
          readOnly={readOnly}
          onToggle={() => onToggleToolBatch(batchId)}
          onCancelRunShell={onCancelRunShell}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        />
      </AgentLogRow>
    );
  }

  if (entry.kind === "tool") {
    return <></>;
  }

  if (entry.kind === "subagent") {
    return (
      <ActivitySubagentCard
        key={`subagent-${entry.info.id}`}
        entry={entry}
        compactContent={compactContent}
        focusNonce={activeSubagentFocus?.subagentId === entry.info.id ? activeSubagentFocus.nonce : 0}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        renderEntry={(nested, index) => (
          <div key={`subagent-${entry.info.id}-nested-${String(index)}`}><ActivityEntryView entry={nested} context={context} /></div>
        )}
        rowTime={rowTime}
      />
    );
  }

  if (entry.kind === "single-group") {
    return <SingleGroupActivityEntry entry={entry} context={context} />;
  }

  return <SingleActivityEntryView entry={entry} context={context} />;
};

const TimelineItemView = ({ item, context }: Readonly<{ item: TimelineRenderItem; context: TimelineRenderContext }>) => {
  const { endRef, endClassName } = context;
  if (item.kind === "entry") {
    return <ActivityEntryView entry={item.entry} context={context} />;
  }

  if (item.kind === "plan-decision") {
    return (
      <AgentLogRow key={item.key} tone="answer" label="Plan decision" time={null} className="agent-log-row--final">
        <RunPlanDecisionCard
          disabled={context.busy || context.isRunActive}
          onImplement={() => context.onPreparePlanContinuation?.(item.planText)}
          onSubmitFeedback={context.onSubmitPlanFeedback!}
        />
      </AgentLogRow>
    );
  }

  if (item.kind === "loading") {
    return (
      <AgentWorkingIndicator key={item.key} />
    );
  }

  return <div key={item.key} ref={endRef} className={endClassName} aria-hidden="true" />;
};

const areStableRenderContextFieldsEqual = (prev: TimelineRenderContext, next: TimelineRenderContext): boolean =>
  prev.run.id === next.run.id
  && prev.run.status === next.run.status
  && prev.run.mode === next.run.mode
  && prev.run.worktreePath === next.run.worktreePath
  && prev.run.orchestrationStatus === next.run.orchestrationStatus
  && prev.turnDurationLabels === next.turnDurationLabels
  && prev.rowTime === next.rowTime
  && prev.readOnly === next.readOnly
  && prev.restorablePromptStepId === next.restorablePromptStepId
  && prev.onUndoRunToLastPrompt === next.onUndoRunToLastPrompt
  && prev.copyStepContent === next.copyStepContent
  && prev.busy === next.busy
  && prev.isRunActive === next.isRunActive
  && prev.compactContent === next.compactContent
  && prev.onOpenWorkspaceFile === next.onOpenWorkspaceFile
  && prev.onPreparePlanContinuation === next.onPreparePlanContinuation
  && prev.onCiteResponse === next.onCiteResponse
  && prev.onForkFromStep === next.onForkFromStep
  && prev.onSubmitUserInputAnswers === next.onSubmitUserInputAnswers
  && prev.toggleReasoningStep === next.toggleReasoningStep
  && prev.density === next.density
  && prev.onCancelRunShell === next.onCancelRunShell
  && prev.onSubmitPlanFeedback === next.onSubmitPlanFeedback
  && prev.toolCallCollapseThreshold === next.toolCallCollapseThreshold
  && prev.onToggleToolBatch === next.onToggleToolBatch
  && prev.endRef === next.endRef
  && prev.endClassName === next.endClassName;

const areSubagentInfoEqual = (
  prev: Extract<ActivityEntry, { kind: "subagent" }>["info"],
  next: Extract<ActivityEntry, { kind: "subagent" }>["info"],
): boolean =>
  prev === next
  || (prev.id === next.id
    && prev.status === next.status
    && prev.name === next.name
    && prev.description === next.description
    && prev.prompt === next.prompt
    && prev.summary === next.summary
    && prev.activity === next.activity
    && prev.lastToolName === next.lastToolName
    && prev.model === next.model
    && prev.isBackground === next.isBackground
    && prev.startedAtMs === next.startedAtMs
    && prev.endedAtMs === next.endedAtMs
    && prev.usage?.durationMs === next.usage?.durationMs
    && prev.usage?.totalTokens === next.usage?.totalTokens
    && prev.usage?.toolUses === next.usage?.toolUses);

const areActivityEntriesEqualForRender = (
  prev: ActivityEntry,
  next: ActivityEntry,
  prevContext: TimelineRenderContext,
  nextContext: TimelineRenderContext,
): boolean => {
  if (prev.kind !== next.kind) return false;
  if (prev.kind === "single" && next.kind === "single") {
    return prev.step === next.step
      && prevContext.finalAnswerEntries.has(prev) === nextContext.finalAnswerEntries.has(next)
      && (prevContext.activeCopiedStepId === prev.step.id) === (nextContext.activeCopiedStepId === next.step.id)
      && Boolean(prevContext.activeReasoningStepIds[prev.step.id]) === Boolean(nextContext.activeReasoningStepIds[next.step.id]);
  }
  if (prev.kind === "single-group" && next.kind === "single-group") {
    if (prev.groupKey !== next.groupKey || prev.items.length !== next.items.length) return false;
    if (prevContext.finalAnswerEntries.has(prev) !== nextContext.finalAnswerEntries.has(next)) return false;
    const prevCopyId = `sg-${prev.items[0]!.step.id}-${prev.groupKey}-${prev.items.length}`;
    const nextCopyId = `sg-${next.items[0]!.step.id}-${next.groupKey}-${next.items.length}`;
    if ((prevContext.activeCopiedStepId === prevCopyId) !== (nextContext.activeCopiedStepId === nextCopyId)) return false;
    return prev.items.every((item, index) => {
      const nextItem = next.items[index]!;
      return item.step === nextItem.step
        && (prevContext.activeCopiedStepId === item.step.id) === (nextContext.activeCopiedStepId === nextItem.step.id)
        && Boolean(prevContext.activeReasoningStepIds[item.step.id]) === Boolean(nextContext.activeReasoningStepIds[nextItem.step.id]);
    });
  }
  if (prev.kind === "tool-batch" && next.kind === "tool-batch") {
    if (prev.items.length !== next.items.length) return false;
    const prevBatchId = getToolBatchStableId(prev);
    const nextBatchId = getToolBatchStableId(next);
    if (prevBatchId !== nextBatchId) return false;
    if (Boolean(prevContext.expandedToolBatchIds[prevBatchId]) !== Boolean(nextContext.expandedToolBatchIds[nextBatchId])) return false;
    return prev.items.every((item, index) => {
      const nextItem = next.items[index]!;
      return item.callStep === nextItem.callStep && item.resultStep === nextItem.resultStep;
    });
  }
  if (prev.kind === "diff-batch" && next.kind === "diff-batch") {
    if (prev.items.length !== next.items.length) return false;
    return prev.items.every((item, index) => item.step === next.items[index]!.step);
  }
  if (prev.kind === "subagent" && next.kind === "subagent") {
    const prevNonce = prevContext.activeSubagentFocus?.subagentId === prev.info.id ? prevContext.activeSubagentFocus.nonce : 0;
    const nextNonce = nextContext.activeSubagentFocus?.subagentId === next.info.id ? nextContext.activeSubagentFocus.nonce : 0;
    return prev.step === next.step
      && areSubagentInfoEqual(prev.info, next.info)
      && prev.entries.length === next.entries.length
      && prevNonce === nextNonce
      && prev.entries.every((child, index) => areActivityEntriesEqualForRender(child, next.entries[index]!, prevContext, nextContext));
  }
  return false;
};

const areTimelineRowPropsEqual = (
  prev: Readonly<{ item: TimelineRenderItem; context: TimelineRenderContext }>,
  next: Readonly<{ item: TimelineRenderItem; context: TimelineRenderContext }>,
): boolean => {
  if (prev.item.kind !== next.item.kind || prev.item.key !== next.item.key) return false;
  if (!areStableRenderContextFieldsEqual(prev.context, next.context)) return false;
  if (prev.item.kind === "entry" && next.item.kind === "entry") {
    return areActivityEntriesEqualForRender(prev.item.entry, next.item.entry, prev.context, next.context);
  }
  if (prev.item.kind === "plan-decision" && next.item.kind === "plan-decision") {
    return prev.item.planText === next.item.planText;
  }
  return true;
};

const TimelineItemRow = memo(function TimelineItemRow({
  item,
  context,
}: Readonly<{
  item: TimelineRenderItem;
  context: TimelineRenderContext;
}>) {
  return <TimelineItemView item={item} context={context} />;
}, areTimelineRowPropsEqual);

type TimelineScrollOptions = {
  timelineItems: TimelineRenderItem[];
  density: RunTimelineDensity;
  activeReasoningStepIds: Record<string, boolean>;
  expandedToolBatchIds: Record<string, boolean>;
  toolCallCollapseThreshold: number;
  run: RunActivityRun;
  readOnly: boolean;
  onCancelRunShell?: (run: RunActivityRun, toolCallId: string) => void;
  virtualized: boolean;
  containerRef?: Ref<HTMLDivElement>;
  hasRenderableActivity: boolean;
  runId: string;
  runStatus: RunActivityRun["status"];
  isRunActive: boolean;
  stepMeasurementSignature: string;
  stepsLength: number;
  subagentFocus: { subagentId: string; nonce: number } | null;
  initialScrollPosition: "start" | "end";
};

const useTimelineScroll = ({
  timelineItems,
  density,
  activeReasoningStepIds,
  expandedToolBatchIds,
  toolCallCollapseThreshold,
  run,
  readOnly,
  onCancelRunShell,
  virtualized,
  containerRef,
  hasRenderableActivity,
  runId,
  runStatus,
  isRunActive,
  stepMeasurementSignature,
  stepsLength,
  subagentFocus,
  initialScrollPosition,
}: TimelineScrollOptions) => {const scrollElementRef = useRef<HTMLDivElement | null>(null);
const shouldStickToBottomRef = useRef(true);
const initiallyScrolledRunIdRef = useRef<string | null>(null);
const setWorklogRef = useCallback(
  (node: HTMLDivElement | null) => {
    scrollElementRef.current = node;
    assignTimelineRef(containerRef, node);
  },
  [containerRef],
);
const rowVirtualizer = useVirtualizer({
  enabled: virtualized,
  count: timelineItems.length,
  getScrollElement: () => scrollElementRef.current,
  estimateSize: (index) => estimateTimelineItemSize(
    timelineItems[index],
    density,
    activeReasoningStepIds,
    expandedToolBatchIds,
    toolCallCollapseThreshold,
    run,
    readOnly,
    onCancelRunShell,
  ),
  getItemKey: (index) => timelineItems[index]?.key ?? index,
  useAnimationFrameWithResizeObserver: true,
  // Use a real initial offset. A maximum-number "scroll to end" sentinel can
  // remain cached when a new run is shorter than its viewport because writing
  // scrollTop = 0 is a DOM no-op and emits no correcting scroll event.
  initialOffset: virtualized ? 0 : undefined,
  anchorTo: "end",
  scrollEndThreshold: 140,
  overscan: 4,
});
const scrollTimelineToEnd = useCallback(() => {
  const container = scrollElementRef.current;
  if (!container || !hasRenderableActivity) {
    return false;
  }

  if (virtualized) {
    scrollVirtualTimelineToBoundary(rowVirtualizer, "bottom");
  } else {
    container.scrollTop = container.scrollHeight;
  }
  shouldStickToBottomRef.current = true;
  return true;
}, [hasRenderableActivity, rowVirtualizer, virtualized]);

const scrollTimelineToStart = useCallback((behavior: ScrollBehavior = "smooth") => {
  const container = scrollElementRef.current;
  if (!container || !hasRenderableActivity) {
    return false;
  }

  shouldStickToBottomRef.current = false;
  if (virtualized) {
    scrollVirtualTimelineToBoundary(rowVirtualizer, "top");
  } else {
    container.scrollTo({ top: 0, behavior });
  }
  return true;
}, [hasRenderableActivity, rowVirtualizer, virtualized]);

useEffect(() => {
  shouldStickToBottomRef.current = initialScrollPosition === "end";
}, [initialScrollPosition, runId]);

const timelineItemsRef = useRef(timelineItems);
timelineItemsRef.current = timelineItems;
// A focus request outlives this component in App state, so a remount (e.g.
// reopening the same run) would otherwise replay the last jump. Seed the
// handled nonce from the mount-time prop and only act on nonces that arrive
// after mounting; cards likewise only see the focus while it is active.
const handledSubagentFocusNonceRef = useRef(subagentFocus?.nonce ?? 0);
const [activeSubagentFocus, setActiveSubagentFocus] = useState<{ subagentId: string; nonce: number } | null>(null);
useEffect(() => {
  if (!subagentFocus || subagentFocus.nonce === handledSubagentFocusNonceRef.current) {
    return;
  }
  handledSubagentFocusNonceRef.current = subagentFocus.nonce;
  setActiveSubagentFocus(subagentFocus);
  const index = timelineItemsRef.current.findIndex(
    (item) => item.kind === "entry" && item.entry.kind === "subagent" && item.entry.info.id === subagentFocus.subagentId,
  );
  if (index === -1) {
    return;
  }
  // Jumping to a card means the user left the live tail on purpose.
  shouldStickToBottomRef.current = false;
  if (virtualized) {
    rowVirtualizer.scrollToIndex(index, { align: "start", behavior: "auto" });
  }
  const frame = window.requestAnimationFrame(() => {
    scrollElementRef.current
      ?.querySelector(`[data-subagent-id="${CSS.escape(subagentFocus.subagentId)}"]`)
      ?.scrollIntoView({ block: "start", behavior: "smooth" });
  });
  return () => window.cancelAnimationFrame(frame);
}, [rowVirtualizer, subagentFocus, virtualized]);

useEffect(() => {
  if (!virtualized) {
    return;
  }
  const container = scrollElementRef.current;
  if (!container) {
    return;
  }
  const updateStickiness = () => {
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    shouldStickToBottomRef.current = distanceFromBottom < 140;
  };
  updateStickiness();
  container.addEventListener("scroll", updateStickiness, { passive: true });
  return () => container.removeEventListener("scroll", updateStickiness);
}, [virtualized]);

useLayoutEffect(() => {
  if (initiallyScrolledRunIdRef.current === runId || !hasRenderableActivity || !scrollElementRef.current) {
    return;
  }

  const scrollToInitialPosition = () =>
    initialScrollPosition === "start" ? scrollTimelineToStart("auto") : scrollTimelineToEnd();

  scrollToInitialPosition();
  // Repeat after the virtualizer has observed the committed viewport and the
  // estimated spacer has received its actual dimensions. The immediate call
  // prevents a visible jump in the common case; this frame handles first mount.
  const frame = window.requestAnimationFrame(() => {
    if (scrollToInitialPosition()) {
      initiallyScrolledRunIdRef.current = runId;
    }
  });

  return () => {
    window.cancelAnimationFrame(frame);
  };
}, [hasRenderableActivity, initialScrollPosition, runId, scrollTimelineToEnd, scrollTimelineToStart]);

useEffect(() => {
  if (!virtualized || !isRunActive || !shouldStickToBottomRef.current || !hasRenderableActivity) {
    return;
  }
  const frame = window.requestAnimationFrame(() => {
    scrollTimelineToEnd();
  });
  return () => window.cancelAnimationFrame(frame);
}, [hasRenderableActivity, isRunActive, runStatus, runId, scrollTimelineToEnd, stepMeasurementSignature, stepsLength, virtualized]);



  return {
    activeSubagentFocus,
    rowVirtualizer,
    scrollElementRef,
    scrollTimelineToEnd,
    scrollTimelineToStart,
    setWorklogRef,
  };
};

type RunActivityTimelineProps = Readonly<{
  steps: RunActivityStep[];
  run: RunActivityRun;
  className?: string;
  endClassName?: string;
  emptyMessage?: string;
  readOnly?: boolean;
  density?: RunTimelineDensity;
  busy?: boolean;
  showLoading?: boolean;
  /** When the run's first turn started; later turns start at their prompts. */
  runStartedAt?: string | null;
  restorablePromptStepId?: string | null;
  copiedStepId?: string | null;
  expandedReasoningStepIds?: Record<string, boolean>;
  containerRef?: Ref<HTMLDivElement>;
  endRef?: Ref<HTMLDivElement>;
  virtualized?: boolean;
  showBoundaryControls?: boolean;
  hasEarlierSteps?: boolean;
  onLoadEarlierSteps?: () => void | Promise<void>;
  initialScrollPosition?: "start" | "end";
  subagentFocus?: { subagentId: string; nonce: number } | null;
  onCopyStepContent?: (text: string, stepId: string) => void | Promise<void>;
  onUndoRunToLastPrompt?: (run: RunActivityRun) => void;
  onCancelRunShell?: (run: RunActivityRun, toolCallId: string) => void;
  onPreparePlanContinuation?: (plan: string) => void;
  onCiteResponse?: (citation: ResponseCitation) => void;
  onForkFromStep?: (stepId: string) => void;
  responseNavigationRef?: Ref<(stepId: string) => boolean>;
  onSubmitPlanFeedback?: (feedback: string) => Promise<void>;
  onSubmitUserInputAnswers?: (run: RunActivityRun, requestId: string, answers: RunUserInputAnswers) => Promise<void> | void;
  onOpenWorkspaceFile?: (path: string) => void;
  onToggleReasoningStep?: (stepId: string) => void;
}>;

export const RunActivityTimeline = memo(function RunActivityTimeline({
  steps,
  run,
  className,
  endClassName,
  emptyMessage = "No activity recorded.",
  readOnly = false,
  density = "comfortable",
  busy = false,
  showLoading = false,
  runStartedAt = null,
  restorablePromptStepId = null,
  copiedStepId,
  expandedReasoningStepIds,
  containerRef,
  endRef,
  virtualized = false,
  showBoundaryControls = false,
  hasEarlierSteps = false,
  onLoadEarlierSteps,
  initialScrollPosition = "end",
  subagentFocus = null,
  onCopyStepContent,
  onUndoRunToLastPrompt,
  onCancelRunShell,
  onPreparePlanContinuation,
  onCiteResponse,
  onForkFromStep,
  responseNavigationRef,
  onSubmitPlanFeedback,
  onSubmitUserInputAnswers,
  onOpenWorkspaceFile,
  onToggleReasoningStep,
}: RunActivityTimelineProps) {
  const [internalCopiedStepId, setInternalCopiedStepId] = useState<string | null>(null);
  const [internalExpandedReasoningStepIds, setInternalExpandedReasoningStepIds] = useState<Record<string, boolean>>({});
  // Keep expansion above virtual rows so overscan unmounts do not reset a user's choice.
  const [expandedToolBatchIds, setExpandedToolBatchIds] = useState<Record<string, boolean>>({});
  const [loadingEarlierSteps, setLoadingEarlierSteps] = useState(false);
  const toolCallCollapseThreshold = useRunToolCallCollapseThreshold();
  const isRunActive = ["queued", "preparing", "running"].includes(run.status);
  const activityEntries = useMemo(() => buildActivityEntries(steps, { runActive: isRunActive }), [isRunActive, steps]);
  const finalAnswerEntries = useMemo(() => findFinalAnswerEntries(activityEntries, isRunActive), [activityEntries, isRunActive]);
  // Steps stream in during a live turn without ending one; keep the same map while no duration
  // changes, so rows compared by it do not all re-render on every step.
  const turnDurationKey = useMemo(
    () => JSON.stringify([...buildTurnDurationLabels(steps, runStartedAt, hasEarlierSteps)]),
    [hasEarlierSteps, runStartedAt, steps],
  );
  const turnDurationLabels = useMemo(
    () => new Map(JSON.parse(turnDurationKey) as Array<[string, string]>) as ReadonlyMap<string, string>,
    [turnDurationKey],
  );
  const activeCopiedStepId = copiedStepId ?? internalCopiedStepId;
  const activeReasoningStepIds = expandedReasoningStepIds ?? internalExpandedReasoningStepIds;
  const latestPlanDecisionText = useMemo(
    () => getLatestPlanDecisionText(activityEntries, run.mode),
    [activityEntries, run.mode],
  );
  const canShowPlanDecision =
    !readOnly &&
    !isRunActive &&
    Boolean(onPreparePlanContinuation && onSubmitPlanFeedback && latestPlanDecisionText?.trim());
  const compactContent = density !== "detailed";
  const rowTime = useCallback((time: string | null | undefined) => (density === "compact" ? null : time), [density]);
  const stepMeasurementSignature = useMemo(
    () => steps.map((step) => `${step.id}:${step.eventType}:${step.title.length}:${step.content.length}:${step.metadataJson.length}`).join("|"),
    [steps],
  );

  const copyStepContent = useCallback(
    async (text: string, stepId: string) => {
      if (onCopyStepContent) {
        await onCopyStepContent(text, stepId);
        return;
      }
      if (!(await writeClipboardText(text))) return;
      setInternalCopiedStepId(stepId);
      window.setTimeout(() => {
        setInternalCopiedStepId((current) => (current === stepId ? null : current));
      }, 1500);
    },
    [onCopyStepContent],
  );

  const toggleReasoningStep = useCallback(
    (stepId: string) => {
      if (onToggleReasoningStep) {
        onToggleReasoningStep(stepId);
        return;
      }
      setInternalExpandedReasoningStepIds((current) => ({
        ...current,
        [stepId]: !current[stepId],
      }));
    },
    [onToggleReasoningStep],
  );

  const toggleToolBatch = useCallback((batchId: string) => {
    setExpandedToolBatchIds((current) => {
      const next = { ...current };
      if (next[batchId]) delete next[batchId];
      else next[batchId] = true;
      return next;
    });
  }, []);

  const timelineItems = useMemo(
    () =>
      buildTimelineRenderItems({
        entries: activityEntries,
        density,
        canShowPlanDecision,
        latestPlanDecisionText,
        showLoading,
      }),
    [activityEntries, canShowPlanDecision, density, latestPlanDecisionText, showLoading],
  );
  const hasRenderableActivity = activityEntries.length > 0 || showLoading;
  const {
    activeSubagentFocus,
    rowVirtualizer,
    scrollElementRef,
    scrollTimelineToEnd,
    scrollTimelineToStart,
    setWorklogRef,
  } = useTimelineScroll({
    timelineItems,
    density,
    activeReasoningStepIds,
    expandedToolBatchIds,
    toolCallCollapseThreshold,
    run,
    readOnly,
    onCancelRunShell,
    virtualized,
    containerRef,
    hasRenderableActivity,
    runId: run.id,
    runStatus: run.status,
    isRunActive,
    stepMeasurementSignature,
    stepsLength: steps.length,
    subagentFocus,
    initialScrollPosition,
  });
  const timelineRenderContext: TimelineRenderContext = useMemo(
    () => ({
      run,
      turnDurationLabels,
      rowTime,
      readOnly,
      restorablePromptStepId,
      onUndoRunToLastPrompt,
      activeCopiedStepId,
      copyStepContent,
      busy,
      isRunActive,
      compactContent,
      onOpenWorkspaceFile,
      onPreparePlanContinuation,
      onCiteResponse,
      onForkFromStep,
      onSubmitUserInputAnswers,
      activeReasoningStepIds,
      toggleReasoningStep,
      finalAnswerEntries,
      density,
      activeSubagentFocus,
      onCancelRunShell,
      onSubmitPlanFeedback,
      toolCallCollapseThreshold,
      expandedToolBatchIds,
      onToggleToolBatch: toggleToolBatch,
      endRef,
      endClassName,
    }),
    [
      run,
      turnDurationLabels,
      rowTime,
      readOnly,
      restorablePromptStepId,
      onUndoRunToLastPrompt,
      activeCopiedStepId,
      copyStepContent,
      busy,
      isRunActive,
      compactContent,
      onOpenWorkspaceFile,
      onPreparePlanContinuation,
      onCiteResponse,
      onForkFromStep,
      onSubmitUserInputAnswers,
      activeReasoningStepIds,
      toggleReasoningStep,
      finalAnswerEntries,
      density,
      activeSubagentFocus,
      onCancelRunShell,
      onSubmitPlanFeedback,
      toolCallCollapseThreshold,
      expandedToolBatchIds,
      toggleToolBatch,
      endRef,
      endClassName,
    ],
  );

  const latestTimelineItemsRef = useLatestRef(timelineItems);
  const handleLoadEarlierSteps = useCallback(async () => {
    if (!onLoadEarlierSteps || loadingEarlierSteps) return;
    const container = scrollElementRef.current;
    const fallback = container ? { scrollHeight: container.scrollHeight, scrollTop: container.scrollTop } : null;
    const anchor = virtualized && container
      ? captureVirtualPrependAnchor(
          timelineItems.map((item) => item.key),
          rowVirtualizer.getVirtualItems(),
          container.scrollTop,
        )
      : null;
    setLoadingEarlierSteps(true);
    try {
      await onLoadEarlierSteps();
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      const currentContainer = scrollElementRef.current;
      if (!currentContainer) return;
      if (anchor && restoreVirtualPrependAnchor(
        rowVirtualizer,
        latestTimelineItemsRef.current.map((item) => item.key),
        anchor,
        (offset) => { currentContainer.scrollTop += offset; },
      )) {
        return;
      }
      if (fallback) {
        currentContainer.scrollTop = fallback.scrollTop + (currentContainer.scrollHeight - fallback.scrollHeight);
      }
    } finally {
      setLoadingEarlierSteps(false);
    }
  }, [latestTimelineItemsRef, loadingEarlierSteps, onLoadEarlierSteps, rowVirtualizer, scrollElementRef, timelineItems, virtualized]);

  const worklogClassName = cn(className, `agent-worklog-density--${density}`, virtualized ? "agent-worklog--virtualized" : null);
  const revealResponse = useCallback((stepId: string) => {
    if (revealRenderedResponse(scrollElementRef.current, stepId)) return true;
    if (!virtualized) return false;
    const index = timelineItems.findIndex((item) => item.kind === "entry" && (
      (item.entry.kind === "single" && item.entry.step.id === stepId) ||
      (item.entry.kind === "single-group" && item.entry.items.some(({ step }) => step.id === stepId))
    ));
    if (index < 0) return false;
    rowVirtualizer.scrollToIndex(index, { align: "center" });
    return true;
  }, [rowVirtualizer, scrollElementRef, timelineItems, virtualized]);
  useImperativeHandle(responseNavigationRef, () => revealResponse, [revealResponse]);
  const isEmpty = activityEntries.length === 0 && !showLoading;

  if (virtualized) {
    return (
      <ResponseCitationContext.Provider value={revealResponse}>
        {hasEarlierSteps && onLoadEarlierSteps ? (
          <div className="flex shrink-0 justify-center border-b border-[var(--ec-border)] py-1">
            <button
              type="button"
              className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-[var(--ec-muted)] hover:bg-[var(--ec-control-hover)] hover:text-[var(--ec-text)] disabled:opacity-60"
              onClick={() => void handleLoadEarlierSteps()}
              disabled={loadingEarlierSteps}
            >
              {loadingEarlierSteps ? <Spinner className="h-3 w-3" aria-hidden /> : null}
              {loadingEarlierSteps ? "Loading earlier turns..." : "Load earlier turns"}
            </button>
          </div>
        ) : null}
        {showBoundaryControls ? (
          <ScrollBoundaryControls
            scrollElementRef={scrollElementRef}
            onScrollToTop={() => void scrollTimelineToStart()}
            onScrollToBottom={() => void scrollTimelineToEnd()}
          />
        ) : null}
        <AgentWorklog ref={setWorklogRef} className={worklogClassName}>
          {isEmpty ? <div className="agent-worklog-empty">{emptyMessage}</div> : null}
          <div className="agent-virtual-spacer" style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const item = timelineItems[virtualRow.index];
              if (!item) {
                return null;
              }
              return (
                <div
                  key={virtualRow.key}
                  ref={rowVirtualizer.measureElement}
                  data-index={virtualRow.index}
                  className="agent-virtual-row"
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  <TimelineItemRow item={item} context={timelineRenderContext} />
                </div>
              );
            })}
          </div>
        </AgentWorklog>
      </ResponseCitationContext.Provider>
    );
  }

  return (
    <ResponseCitationContext.Provider value={revealResponse}>
    <AgentWorklog ref={setWorklogRef} className={worklogClassName}>
      {isEmpty ? <div className="agent-worklog-empty">{emptyMessage}</div> : null}
      {timelineItems.map((item) => (
        <TimelineItemRow key={item.key} item={item} context={timelineRenderContext} />
      ))}
    </AgentWorklog>
    </ResponseCitationContext.Provider>
  );
});
