import { notifyError } from "../../lib/app-dialogs";
import { RunRewindControls } from "./RunRewindControls";
import type { RunRewindInput, RunRewindResult } from "@buildwarden/shared";
import { useLatestRef } from "../../lib/use-latest-ref";
import { CouncilDockButton } from "./CouncilDockButton";
import { attachCouncilFindings, councilFindingsAttachmentInfo } from "../../lib/council-findings-attachment";
import { hasCouncilSurface, useCouncilPanelRequest } from "./use-council";
import { RunWorkspaceSetupCard } from "./RunWorkspaceSetupCard";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { useComposerDraft } from "../../lib/use-composer-draft";
import { ComposerDraftStatus } from "./ComposerDraftStatus";
import {
  appendChatAttachmentFiles,
  CHAT_ATTACHMENT_LIMITS,
  dedupeFinalSummarySteps,
  parseRunWorkspaceFileReference,
  resolveHarnessDelivery,
  resolveFollowUpDelivery,
  validateChatAttachmentPayloads,
  type ChatAttachmentPayload,
  type FollowUpDelivery,
  type FollowUpQueueAction,
  type FollowUpQueueResult,
  type KeyboardShortcutId,
  type ModelExecutionProfile,
  type ProviderExecutionOptions,
  type RunDetail,
  type RunBrowserElementCapture,
  type RunNoteRecord,
  type RunNoteStatus,
  type RunListItem,
  type RunForgeRequestSummary,
  type RunTimelineDensity,
  type RunTokenUsage,
  type RunUserInputAnswers,
  type RunWorktreeDiffSummary,
  type RunWorkspaceFileReference,
  type RunWorkspacePanelId,
  type RunWorkspaceTileSize,
} from "@buildwarden/shared";
import {
  Check,
  Copy,
  Quote,
  ExternalLink,
  FileText,
  GitBranch,
  GitPullRequest,
  Globe,
  ListTodo,
  MessageSquareText,
  MessagesSquare,
  PanelBottom,
  PanelRight,
  Pencil,
  Plus,
  RotateCcw,
  ShieldCheck,
  SquareTerminal,
  StickyNote,
  Cpu,
  Target,
  UsersRound,
  X,
} from "lucide-react";
import { Spinner } from "../ui/motion";
import { readFilesAsChatPayloads } from "../../lib/read-chat-attachments";
import { buildVisibleConversationHistory, CONTEXT_HISTORY_INTERVAL_MS, hasReportedContextUsage } from "../../lib/context-window-estimate";
import { useThrottledValue } from "../../lib/use-throttled-value";
import { ChatAttachmentPicker } from "./ChatAttachmentPicker";
import { RunComposer } from "./RunComposer";
import { useResponseCitation } from "../../lib/use-response-citation";
import { useStableCallback } from "../../lib/use-stable-callback";
import { selectedResponseCitation, type ResponseCitation } from "../../lib/response-citation";
import { FollowUpQueuePanel } from "./FollowUpQueuePanel";
import { describeFollowUpQueueNotice } from "./follow-up-queue-notice";
import { useFollowUpDeliveryPreference } from "../../lib/follow-up-delivery-settings";
import { RunBrowserPreviewTile } from "./RunBrowserPreviewTile";
import { BrowserElementAttachmentPreview } from "./BrowserElementAttachmentPreview";
import { RunActivityTimeline } from "./RunActivityTimeline";
import { withRunFailureStep } from "./run-failure-step";
import { loadedDiffHasChanges } from "./run-change-actions";
import { RunNotesPanel } from "./RunNoteCard";
import { type DiffReviewPanelState } from "./diff-review-panel";
import { summarizeDiffStats } from "./git-diff-detect";
import { cn } from "../../lib/cn";
import { RUN_CLOSE_FILE_PANEL_EVENT } from "../../lib/run-panel-events";
import {
  browserElementPayloadsForProvider,
  browserElementReservedFileSlots,
  validateBrowserElementCaptureAddition,
} from "../../lib/browser-element-attachments";
import { RunVerificationPanel } from "./RunVerificationPanel";
import { RunDiffPanel } from "./RunDiffPanel";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { AnchorDropdownPortal } from "../ui/dropdown-portal";
import { useEscapeToClose } from "../../lib/use-escape-to-close";
import { Card } from "../ui/card";
import { nextTabForKey } from "../ui/tab-keys";
import { shouldAutoOpenAgentsPanel } from "./run-workspace-layout";
import { buildRunReasoningInput } from "./app-model";
import { RunPrWatchControl } from "./RunPrWatchControl";
import { writeClipboardText } from "../../lib/clipboard";
import { LazyPanelErrorBoundary } from "./lazy-panel-error-boundary";
import type { FilePanelView } from "./RunFilePanel";
import { parseStepMetadataJson as safeParseMetadata } from "../../lib/parse-step-metadata";

const CouncilPanel = lazy(() => import("./CouncilPanel").then((module) => ({ default: module.CouncilPanel })));
const OrchestrationAgentsPanel = lazy(() =>
  import("./OrchestrationAgentsPanel").then((module) => ({ default: module.OrchestrationAgentsPanel })),
);
const RunChatPanel = lazy(() => import("./RunChatPanel").then((module) => ({ default: module.RunChatPanel })));
const RunEmbeddedBrowser = lazy(() =>
  import("./RunEmbeddedBrowser").then((module) => ({ default: module.RunEmbeddedBrowser })),
);
const RunFilePanel = lazy(() => import("./RunFilePanel").then((module) => ({ default: module.RunFilePanel })));
const RunForgeRequestPanel = lazy(() =>
  import("./RunForgeRequestPanel").then((module) => ({ default: module.RunForgeRequestPanel })),
);
const RunProcessesPanel = lazy(() =>
  import("./RunProcessesPanel").then((module) => ({ default: module.RunProcessesPanel })),
);
const RunTerminalWorkspace = lazy(() =>
  import("./RunTerminalWorkspace").then((module) => ({ default: module.RunTerminalWorkspace })),
);

const LazyPanelFallback = ({ label }: { label: string }) => (
  <div className="flex h-full min-h-24 items-center justify-center gap-2 text-xs text-[var(--ec-muted)]">
    <Spinner className="h-4 w-4 text-[var(--ec-accent)]" aria-hidden />
    {label}
  </div>
);

type ReviewPanelState = DiffReviewPanelState;

type TilePanelId = RunWorkspacePanelId;

// Kept for interface compatibility with the shared type.
type TileLayoutState = Record<TilePanelId, RunWorkspaceTileSize>;

type SecondaryPanelId = "agents" | "validation" | "diff" | "terminal" | "browser" | "processes" | "notes" | "chat" | "pull-request" | "file";
type SecondaryPanelPosition = "right" | "bottom";

const pickVisibleSecondaryTab = (
  previous: SecondaryPanelId | null,
  visibility: Record<SecondaryPanelId, boolean>,
): SecondaryPanelId | null => {
  if (previous && visibility[previous]) return previous;
  const order: SecondaryPanelId[] = ["file", "pull-request", "validation", "agents", "diff", "terminal", "browser", "processes", "notes", "chat"];
  return order.find((tab) => visibility[tab]) ?? null;
};

type RunDetailModelOption = {
  id: string;
  label: string;
  modelId: string;
  providerType: import("@buildwarden/shared").ProviderType;
  providerFamily: import("@buildwarden/shared").UnifiedProviderFamily | null;
  executionProfile?: ModelExecutionProfile;
};

const formatRunDuration = (startedAt: string | null, finishedAt: string | null) => {
  if (!startedAt || !finishedAt) return null;
  const startedMs = Date.parse(startedAt);
  const finishedMs = Date.parse(finishedAt);
  if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs) || finishedMs < startedMs) return null;
  const totalSeconds = Math.max(0, Math.round((finishedMs - startedMs) / 1000));
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
};

const getLatestUserCommandOptions = (steps: RunDetail["steps"]) => {
  const latestUserStep = [...steps].reverse().find((step) => safeParseMetadata(step.metadataJson).source === "user");
  const metadata = latestUserStep ? safeParseMetadata(latestUserStep.metadataJson) : {};
  const executionOptions = metadata.executionOptions && typeof metadata.executionOptions === "object" && !Array.isArray(metadata.executionOptions)
    ? metadata.executionOptions as ProviderExecutionOptions
    : undefined;
  return {
    reasoningEffort: typeof metadata.reasoningEffort === "string" ? metadata.reasoningEffort : executionOptions?.reasoningEffort ?? "auto",
    anthropicEffort: typeof metadata.anthropicEffort === "string" ? metadata.anthropicEffort : executionOptions?.anthropicEffort ?? "auto",
    executionMode: executionOptions?.serviceTier ?? executionOptions?.speed ?? executionOptions?.contextMode ?? executionOptions?.workflowMode ?? "auto",
    yoloMode: metadata.yoloMode === true,
  };
};


export interface RunBrowserSessionState {
  draftUrl: string;
  currentUrl: string;
  history: string[];
  historyIndex: number;
  reloadKey: number;
}

export interface RunDetailPageProps {
  /** When used inside a flex main column, pass `min-h-0 min-w-0 flex-1` so the scroll region can shrink. */
  className?: string;
  runDetail: RunDetail;
  busy: boolean;
  modelOptions: RunDetailModelOption[];
  keyboardShortcuts: Record<KeyboardShortcutId, string>;
  timelineDensity: RunTimelineDensity;
  tokenUsage?: Partial<RunTokenUsage> | null;
  /** Request to scroll to and expand a subagent card in the activity timeline. */
  subagentFocus?: { subagentId: string; nonce: number } | null;
  /** Workspace panel visibility. */
  showActivity: boolean;
  showAgents: boolean;
  showValidation: boolean;
  showDiff: boolean;
  showTerminal: boolean;
  showBrowser: boolean;
  showProcesses?: boolean;
  showNotes: boolean;
  showChat: boolean;
  showPullRequest?: boolean;
  /** Requests the complete unified patch when a visible consumer needs it. */
  onRequestDiff: (runId: string) => void;
  onLoadEarlierHistory?: (runId: string) => void | Promise<void>;
  /** Tells the app shell whether the file viewer, a side panel the shell cannot see, is open. */
  onFilePanelOpenChange?: (open: boolean) => void;
  /** Called when a panel should be toggled on or off from within the layout. */
  onTogglePanel: (panelId: TilePanelId) => void;
  /** Whether the secondary panel column is docked to the right or bottom. */
  secondaryPanelPosition: SecondaryPanelPosition;
  onSecondaryPanelPositionChange: (position: SecondaryPanelPosition) => void;
  /** Legacy tile order/layout - retained for interface compatibility, not actively used in layout. */
  tileOrder: TilePanelId[];
  tileLayout: TileLayoutState;
  onTileOrderChange: (next: TilePanelId[]) => void;
  onTileLayoutChange: (next: TileLayoutState) => void;
  browserSession: RunBrowserSessionState;
  terminalOpenLinksInApp: boolean;
  onTerminalOpenLinksInAppChange: (enabled: boolean) => void;
  onBrowserSessionChange: (session: RunBrowserSessionState) => void;
  onOpenBrowserUrl: (url: string) => void;
  onCancelRunShell: (run: RunListItem, toolCallId: string) => void;
  onCancelRun: (run: RunListItem) => void;
  onUndoRunToLastPrompt: (run: RunListItem) => void;
  onRewindRun?: (input: RunRewindInput) => Promise<RunRewindResult>;
  /** Starts a new run with the conversation through the turn that holds the step. */
  onForkRun?: (run: RunListItem, stepId: string) => void;
  onRecoverInterruptedRun: (run: RunListItem) => void;
  onCreateProjectTask: (projectId: string, input: { title: string; prompt: string }) => void | Promise<void>;
  onOpenChildRun: (runId: string) => void;
  onReviewChildRun: (runId: string) => void;
  onFollowUpRun: (
    run: RunListItem,
    prompt: string,
    options: {
      mode: RunListItem["mode"];
      modelId: string;
      attachments?: ChatAttachmentPayload[];
      reasoningEffort?: string;
      anthropicEffort?: string;
      executionOptions?: ProviderExecutionOptions;
      yoloMode?: boolean;
      goalText?: string | null;
    },
  ) => Promise<void>;
  /** Queues a follow-up while the agent works (or steers it into the running turn). */
  onQueueRunFollowUp?: (
    run: RunListItem,
    prompt: string,
    options: Parameters<RunDetailPageProps["onFollowUpRun"]>[2],
    delivery: FollowUpDelivery,
  ) => Promise<FollowUpQueueResult>;
  onUpdateRunFollowUpQueue?: (run: RunListItem, action: FollowUpQueueAction) => Promise<FollowUpQueueResult>;
}

export const RunDetailPage = ({
  className,
  runDetail,
  busy,
  modelOptions,
  keyboardShortcuts,
  timelineDensity,
  tokenUsage,
  subagentFocus = null,
  showActivity,
  showAgents,
  showValidation,
  showDiff,
  showTerminal,
  showBrowser,
  showProcesses = false,
  showNotes,
  showChat,
  showPullRequest = false,
  onRequestDiff,
  onLoadEarlierHistory,
  onFilePanelOpenChange,
  onTogglePanel,
  secondaryPanelPosition,
  onSecondaryPanelPositionChange,
  tileLayout,
  browserSession,
  terminalOpenLinksInApp,
  onTerminalOpenLinksInAppChange,
  onBrowserSessionChange,
  onOpenBrowserUrl,
  onCancelRunShell,
  onCancelRun,
  onUndoRunToLastPrompt,
  onRewindRun,
  onForkRun,
  onRecoverInterruptedRun,
  onCreateProjectTask,
  onOpenChildRun,
  onReviewChildRun,
  onFollowUpRun,
  onQueueRunFollowUp,
  onUpdateRunFollowUpQueue,
}: RunDetailPageProps) => {
  const buildwarden = useBuildWardenClient();
  const readOnly = !buildwarden.capabilities.runMutations;
  const draft = useComposerDraft("run", runDetail.run.id);
  const { prompt: followUpPrompt, setPrompt: setFollowUpPrompt, files: followUpFiles, setFiles: setFollowUpFiles,
    captures: browserElementCaptures, setCaptures: setBrowserElementCaptures } = draft;
  const browserElementCapturesRef = useLatestRef(browserElementCaptures);
  const followUpInputRef = useRef<HTMLTextAreaElement | null>(null);
  const hasAttachedFindings = followUpFiles.some((file) => councilFindingsAttachmentInfo(file) !== null);
  const [goalDraft, setGoalDraft] = useState(runDetail.run.goalText ?? "");
  const [goalEditing, setGoalEditing] = useState(false);
  const [goalSaving, setGoalSaving] = useState(false);
  const [selectedMode, setSelectedMode] = useState<RunListItem["mode"]>(runDetail.run.mode);
  const [selectedModelId, setSelectedModelId] = useState(runDetail.run.modelId);
  const [selectedReasoningEffort, setSelectedReasoningEffort] = useState("auto");
  const [selectedAnthropicEffort, setSelectedAnthropicEffort] = useState("auto");
  const [selectedExecutionMode, setSelectedExecutionMode] = useState("auto");
  const [selectedYoloMode, setSelectedYoloMode] = useState(false);
  const [expandedReasoningStepIds, setExpandedReasoningStepIds] = useState<Record<string, boolean>>({});
  const [copiedStepId, setCopiedStepId] = useState<string | null>(null);
  const [recoveryConfirmOpen, setRecoveryConfirmOpen] = useState(false);
  const [runNotes, setRunNotes] = useState<RunNoteRecord[]>(runDetail.notes ?? []);
  const [noteDraft, setNoteDraft] = useState("");
  const [rewinding, setRewinding] = useState(false);
  const citeResponse = useResponseCitation(draft, followUpInputRef, readOnly || busy || rewinding || Boolean(runDetail.pendingRewind));
  const [noteBusyId, setNoteBusyId] = useState<string | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteEditDraft, setNoteEditDraft] = useState("");
  const [selectionMenu, setSelectionMenu] = useState<{ x: number; y: number; text: string; citation: ResponseCitation | null } | null>(null);
  const [forgeSummary, setForgeSummary] = useState<RunForgeRequestSummary | null>(runDetail.run.forgeRequest ?? null);
  const hasOrchestrationSurface = runDetail.run.kind !== "orchestration-task" &&
    (Boolean(runDetail.run.delegationEnabled) || Boolean(runDetail.orchestration));
  const agentsPanelVisible = showAgents && hasOrchestrationSurface;
  const councilAvailable = !readOnly && runDetail.councilAvailable === true;
  const councilSurface = hasCouncilSurface(runDetail, !readOnly);
  const validationPanelVisible = showValidation && councilSurface;
  const orchestrationTaskCount = runDetail.orchestration?.tasks.length ?? 0;
  const previousOrchestrationTasksRef = useRef({
    runId: runDetail.run.id,
    taskCount: orchestrationTaskCount,
  });

  // Split-pane state
  const [splitPct, setSplitPct] = useState(() => {
    const stored = tileLayout.activity.colSpan;
    return Math.min(75, Math.max(25, (stored / 12) * 100));
  });
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const activityPaneRef = useRef<HTMLDivElement>(null);
  const splitResizeStartRef = useRef<{ x: number; y: number; pct: number } | null>(null);

  // Which secondary panel tab is currently in view
  const [activeSecondaryTab, setActiveSecondaryTab] = useState<SecondaryPanelId | null>(() => pickVisibleSecondaryTab(null, {
    agents: agentsPanelVisible,
    validation: validationPanelVisible,
    file: false,
    diff: showDiff,
    terminal: showTerminal,
    browser: showBrowser,
    processes: showProcesses,
    notes: showNotes,
    chat: showChat,
    "pull-request": showPullRequest && Boolean(forgeSummary),
  }));
  const [filePanelTarget, setFilePanelTarget] = useState<RunWorkspaceFileReference | null>(null);
  const [filePanelView, setFilePanelView] = useState<FilePanelView>("file");
  // "Add panel" popover in the tab strip
  const [addPanelOpen, setAddPanelOpen] = useState(false);
  const addPanelRef = useRef<HTMLDivElement>(null);

  const responseNavigationRef = useRef<((stepId: string) => boolean) | null>(null);
  const revealResponse = useCallback((stepId: string) => responseNavigationRef.current?.(stepId) ?? false, []);
  const activityContainerRef = useRef<HTMLDivElement | null>(null);
  const activityEndRef = useRef<HTMLDivElement | null>(null);
  const workspacePath = runDetail.workspacePath ?? runDetail.run.worktreePath;
  const isRunActive = ["queued", "preparing", "running"].includes(runDetail.run.status);
  const queuedFollowUps = useMemo(() => runDetail.queuedFollowUps ?? [], [runDetail.queuedFollowUps]);
  const canQueueFollowUps = Boolean(onQueueRunFollowUp);
  // Follow-ups queue while a turn runs and behind any held entries, so ordering holds.
  const followUpsQueue = canQueueFollowUps && (isRunActive || queuedFollowUps.length > 0);
  const runProviderType = modelOptions.find((option) => option.id === runDetail.run.modelId)?.providerType;
  const steeringAvailable = canQueueFollowUps && Boolean(runProviderType && resolveHarnessDelivery(runProviderType, {
    running: isRunActive, resumable: Boolean(runDetail.run.lastProviderResponseId),
  }).liveSteering.available);
  const followUpDeliveryPreference = useFollowUpDeliveryPreference();
  const primaryFollowUpDelivery = resolveFollowUpDelivery(followUpDeliveryPreference, steeringAvailable);
  const alternateFollowUpDelivery = resolveFollowUpDelivery(followUpDeliveryPreference, steeringAvailable, true);
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const worktreeUnavailable = runDetail.worktreeUnavailable === true;
  const diffLoaded = runDetail.diffLoaded === true;
  const diffPending = runDetail.diffPending === true;
  const canReviewDiff = !isRunActive && diffLoaded && !diffPending && !runDetail.diffLoadError && loadedDiffHasChanges(runDetail);
  const orderedSteps = useMemo(() => dedupeFinalSummarySteps(runDetail.steps), [runDetail.steps]);
  const timelineSteps = useMemo(() => withRunFailureStep(runDetail.run, orderedSteps), [orderedSteps, runDetail.run]);
  // Only an estimate reads the history text: skip it when the provider reports the context use.
  const reportsContextUsage = hasReportedContextUsage(tokenUsage);
  const historySteps = useThrottledValue(runDetail.steps, CONTEXT_HISTORY_INTERVAL_MS);
  const contextHistoryText = useMemo(() => reportsContextUsage ? "" : buildVisibleConversationHistory(historySteps), [historySteps, reportsContextUsage]);

  useEffect(() => {
    setForgeSummary(runDetail.run.forgeRequest ?? null);
    return buildwarden.onRunForgeRequestChanged((payload) => {
      if (payload.runId === runDetail.run.id) setForgeSummary(payload.forgeRequest);
    });
  }, [buildwarden, runDetail.run.forgeRequest, runDetail.run.id]);
  const [modifiedFilesExpanded, setModifiedFilesExpanded] = useState(false);
  const modifiedFilesRef = useRef<HTMLDivElement>(null);
  const modifiedFilesToggleRef = useRef<HTMLButtonElement>(null);
  const diffStats = useMemo<RunWorktreeDiffSummary>(() => {
    if (runDetail.diffSummary) return runDetail.diffSummary;
    return diffLoaded
      ? summarizeDiffStats(runDetail.diff)
      : { totalFiles: 0, totalAdditions: 0, totalDeletions: 0, files: [] };
  }, [diffLoaded, runDetail.diff, runDetail.diffSummary]);
  const openNotes = useMemo(() => runNotes.filter((note) => note.status === "open"), [runNotes]);
  const closedNotes = useMemo(() => runNotes.filter((note) => note.status === "closed"), [runNotes]);
  const [selectedReviewModelId, setSelectedReviewModelId] = useState(runDetail.run.modelId);
  const [reviewPanel, setReviewPanel] = useState<ReviewPanelState>({ result: null, busy: false, error: null });
  const diffReviewRequestRef = useRef(0);
  const restorablePromptStepId = useMemo(() => {
    if (runDetail.promptRestorePoints?.length) return null;
    const restorePoint = runDetail.latestPromptRestorePoint;
    if (!restorePoint) {
      return null;
    }
    const matchingUserSteps = [...orderedSteps]
      .filter((step) => {
        const metadata = safeParseMetadata(step.metadataJson);
        return metadata.source === "user" && metadata.commandType === restorePoint.commandType;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return matchingUserSteps[0]?.id ?? null;
  }, [orderedSteps, runDetail.latestPromptRestorePoint, runDetail.promptRestorePoints]);

  useEffect(() => {
    diffReviewRequestRef.current += 1;
    setReviewPanel({ result: null, busy: false, error: null });
  }, [runDetail.run.id, runDetail.diff]);

  useEffect(() => {
    const defaultModelId = modelOptions.some((option) => option.id === runDetail.run.modelId)
      ? runDetail.run.modelId
      : (modelOptions[0]?.id ?? "");
    setSelectedReviewModelId(defaultModelId);
  }, [modelOptions, runDetail.run.id, runDetail.run.modelId]);

  useEffect(() => {
    setRecoveryConfirmOpen(false);
  }, [runDetail.run.id, runDetail.run.status]);

  useEffect(() => {
    if (modelOptions.some((option) => option.id === selectedReviewModelId)) {
      return;
    }
    setSelectedReviewModelId(modelOptions[0]?.id ?? "");
  }, [modelOptions, selectedReviewModelId]);

  const runDiffReview = async () => {
    if (!canReviewDiff) return;
    const requestId = diffReviewRequestRef.current + 1;
    diffReviewRequestRef.current = requestId;
    const targetRunId = runDetail.run.id;
    setReviewPanel((current) => ({
      ...current,
      busy: true,
      error: null,
    }));
    try {
      const result = await buildwarden.analyzeRunDiff(targetRunId, {
        modelId: selectedReviewModelId,
      });
      if (diffReviewRequestRef.current !== requestId) return;
      setReviewPanel({
        result,
        busy: false,
        error: null,
      });
    } catch (error) {
      if (diffReviewRequestRef.current !== requestId) return;
      setReviewPanel((current) => ({
        ...current,
        busy: false,
        error: error instanceof Error ? error.message : "Could not analyze the diff.",
      }));
    }
  };
  const branchPromotedToProject = runDetail.branchPromotedToProject === true;
  const recovery = runDetail.interruptedRecovery;
  const latestUserCommandOptions = useMemo(() => getLatestUserCommandOptions(runDetail.steps), [runDetail.steps]);
  const composerRunIdRef = useRef<string | null>(null);

  useEffect(() => {
    // These are defaults for a newly selected run, not instructions to discard local edits
    // whenever streaming or a background refresh updates the run record.
    if (composerRunIdRef.current === runDetail.run.id) return;
    composerRunIdRef.current = runDetail.run.id;
    setGoalDraft(runDetail.run.goalText ?? "");
    setGoalEditing(false);
    setGoalSaving(false);
    setSelectedMode(runDetail.run.mode);
    setSelectedModelId(runDetail.run.modelId);
    setSelectedReasoningEffort(latestUserCommandOptions.reasoningEffort);
    setSelectedAnthropicEffort(latestUserCommandOptions.anthropicEffort);
    setSelectedExecutionMode(latestUserCommandOptions.executionMode);
    setSelectedYoloMode(latestUserCommandOptions.yoloMode);
  }, [
    latestUserCommandOptions.anthropicEffort,
    latestUserCommandOptions.executionMode,
    latestUserCommandOptions.reasoningEffort,
    latestUserCommandOptions.yoloMode,
    runDetail.run.id,
    runDetail.run.goalText,
    runDetail.run.updatedAt,
    runDetail.run.mode,
    runDetail.run.modelId,
  ]);

  useEffect(() => {
    setFilePanelTarget(null);
  }, [runDetail.run.id]);

  useEffect(() => {
    setRunNotes(runDetail.notes ?? []);
  }, [runDetail.run.id, runDetail.notes]);

  useEffect(() => {
    setNoteDraft("");
    setNoteBusyId(null);
    setEditingNoteId(null);
    setNoteEditDraft("");
    setSelectionMenu(null);
  }, [runDetail.run.id]);

  useEffect(() => {
    if (editingNoteId && !runNotes.some((note) => note.id === editingNoteId)) {
      setEditingNoteId(null);
      setNoteEditDraft("");
    }
  }, [editingNoteId, runNotes]);

  useEffect(() => {
    const current = {
      runId: runDetail.run.id,
      taskCount: orchestrationTaskCount,
      visible: agentsPanelVisible,
    };
    const shouldOpen = shouldAutoOpenAgentsPanel(previousOrchestrationTasksRef.current, current);
    previousOrchestrationTasksRef.current = {
      runId: current.runId,
      taskCount: current.taskCount,
    };
    if (shouldOpen) {
      onTogglePanel("agents");
    }
  }, [agentsPanelVisible, onTogglePanel, orchestrationTaskCount, runDetail.run.id]);

  useEffect(() => {
    if (!modelOptions.some((option) => option.id === selectedModelId)) {
      setSelectedModelId(modelOptions[0]?.id ?? "");
    }
  }, [modelOptions, selectedModelId]);

  useEffect(() => {
    setModifiedFilesExpanded(false);
  }, [runDetail.run.id]);

  // Keep the active secondary tab in sync with panel visibility changes
  useEffect(() => {
    setActiveSecondaryTab((previous) => pickVisibleSecondaryTab(previous, {
      agents: agentsPanelVisible,
      validation: validationPanelVisible,
      file: Boolean(filePanelTarget),
      diff: showDiff,
      terminal: showTerminal,
      browser: showBrowser,
      processes: showProcesses,
      notes: showNotes,
      chat: showChat,
      "pull-request": showPullRequest && Boolean(forgeSummary),
    }));
  }, [agentsPanelVisible, filePanelTarget, forgeSummary, showDiff, showTerminal, showBrowser, showProcesses, showNotes, showChat, showPullRequest, validationPanelVisible]);

  // Split-pane resize (works for both right and bottom positions)
  useEffect(() => {
    if (!isResizingSplit) return;

    let frameId = 0;
    let latestPct: number | null = null;
    const applySplitStyle = (pct: number) => {
      const pane = activityPaneRef.current;
      if (!pane) return;
      if (secondaryPanelPosition === "right") {
        pane.style.width = `${pct}%`;
      } else {
        pane.style.flexBasis = `${pct}%`;
      }
    };

    const handleMouseMove = (e: MouseEvent) => {
      const start = splitResizeStartRef.current;
      const container = splitContainerRef.current;
      if (!start || !container) return;
      const rect = container.getBoundingClientRect();
      let pct: number;
      if (secondaryPanelPosition === "right") {
        if (!rect.width) return;
        pct = Math.min(75, Math.max(25, start.pct + ((e.clientX - start.x) / rect.width) * 100));
      } else {
        if (!rect.height) return;
        pct = Math.min(80, Math.max(20, start.pct + ((e.clientY - start.y) / rect.height) * 100));
      }
      latestPct = pct;
      if (!frameId) {
        frameId = requestAnimationFrame(() => {
          frameId = 0;
          if (latestPct !== null) applySplitStyle(latestPct);
        });
      }
    };

    const stopResize = () => {
      if (frameId) {
        cancelAnimationFrame(frameId);
        frameId = 0;
      }
      if (latestPct !== null) {
        applySplitStyle(latestPct);
        setSplitPct(latestPct);
      }
      setIsResizingSplit(false);
      splitResizeStartRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.body.style.cursor = secondaryPanelPosition === "right" ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", stopResize);

    return () => {
      if (frameId) cancelAnimationFrame(frameId);
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", stopResize);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [isResizingSplit, secondaryPanelPosition]);

  const startSplitResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    splitResizeStartRef.current = { x: e.clientX, y: e.clientY, pct: splitPct };
    setIsResizingSplit(true);
  };

  const toggleSecondaryPosition = () => {
    const next = secondaryPanelPosition === "right" ? "bottom" : "right";
    setSplitPct(next === "right" ? 60 : 55);
    onSecondaryPanelPositionChange(next);
  };

  const closeFilePanel = useCallback(() => {
    setFilePanelTarget(null);
    setActiveSecondaryTab((current) => (current === "file" ? null : current));
    if (!showActivity && !agentsPanelVisible && !validationPanelVisible && !showDiff && !showTerminal && !showBrowser && !showProcesses && !showNotes && !showChat && !showPullRequest) {
      onTogglePanel("activity");
    }
  }, [agentsPanelVisible, onTogglePanel, showActivity, showBrowser, showChat, showDiff, showNotes, showProcesses, showPullRequest, showTerminal, validationPanelVisible]);

  const openRunFileReference = useCallback((value: string | RunWorkspaceFileReference): boolean => {
    const reference = typeof value === "string" ? parseRunWorkspaceFileReference(value) : value;
    if (!reference) {
      return false;
    }
    setFilePanelTarget(reference);
    setFilePanelView("file");
    setActiveSecondaryTab("file");
    setAddPanelOpen(false);
    return true;
  }, []);

  const collapseModifiedFiles = useCallback(() => {
    // Focus on a row of the list would fall to the page when the list goes.
    if (modifiedFilesRef.current?.contains(document.activeElement)) modifiedFilesToggleRef.current?.focus();
    setModifiedFilesExpanded(false);
  }, []);

  const openModifiedFile = (path: string) => {
    setFilePanelTarget({ path, line: null, column: null });
    setFilePanelView("diff");
    setActiveSecondaryTab("file");
    setAddPanelOpen(false);
    collapseModifiedFiles();
  };

  useEscapeToClose(modifiedFilesExpanded, collapseModifiedFiles);
  useEffect(() => {
    if (!modifiedFilesExpanded) return;
    const closeOutside = (event: MouseEvent) => {
      if (!modifiedFilesRef.current?.contains(event.target as Node)) setModifiedFilesExpanded(false);
    };
    document.addEventListener("mousedown", closeOutside);
    return () => document.removeEventListener("mousedown", closeOutside);
  }, [modifiedFilesExpanded]);

  useEffect(() => {
    onFilePanelOpenChange?.(Boolean(filePanelTarget));
  }, [filePanelTarget, onFilePanelOpenChange]);

  // "Hide side panels" in the app shell also closes the file viewer of this run.
  useEffect(() => {
    const close = (event: Event) => {
      if ((event as CustomEvent<{ runId: string }>).detail?.runId === runDetail.run.id) closeFilePanel();
    };
    window.addEventListener(RUN_CLOSE_FILE_PANEL_EVENT, close);
    return () => window.removeEventListener(RUN_CLOSE_FILE_PANEL_EVENT, close);
  }, [closeFilePanel, runDetail.run.id]);

  const closeSecondaryPanel = useCallback(
    (panelId: SecondaryPanelId) => {
      if (panelId === "file") {
        closeFilePanel();
        return;
      }
      onTogglePanel(panelId);
    },
    [closeFilePanel, onTogglePanel],
  );

  const removeBrowserElementCapture = useCallback((captureId: string) => {
    // Captures can be selected while a turn runs, so they stay removable while follow-ups queue.
    if (busy || (isRunActive && !followUpsQueue) || draft.loading || draft.readOnly || draft.submitting) return;
    const next = browserElementCapturesRef.current.filter((capture) => capture.id !== captureId);
    browserElementCapturesRef.current = next;
    setBrowserElementCaptures(next);
    void buildwarden.runBrowserAction({
      runId: runDetail.run.id,
      action: "remove-annotation",
      captureId,
    }).catch(() => undefined);
  }, [browserElementCapturesRef, buildwarden, busy, isRunActive, followUpsQueue, draft.loading, draft.readOnly, draft.submitting, runDetail.run.id, setBrowserElementCaptures]);

  const handleBrowserElementSelected = useCallback((capture: RunBrowserElementCapture) => {
    if (draft.loading || draft.readOnly || draft.submitting) {
      notifyError(draft.readOnly ? "This draft is read-only. Open it in the window that owns it before selecting an element." : draft.submitting ? "Wait for the current submission to finish." : "Wait for draft attachments to finish restoring.");
      void buildwarden.runBrowserAction({
        runId: runDetail.run.id,
        action: "remove-annotation",
        captureId: capture.id,
      }).catch(() => undefined);
      return;
    }
    const current = browserElementCapturesRef.current;
    if (current.some((item) => item.id === capture.id)) return;
    const captureError = validateBrowserElementCaptureAddition(followUpFiles, current, capture);
    if (captureError) {
      notifyError(captureError);
      void buildwarden.runBrowserAction({
        runId: runDetail.run.id,
        action: "remove-annotation",
        captureId: capture.id,
      }).catch(() => undefined);
      return;
    }
    const next = [...current, capture];
    browserElementCapturesRef.current = next;
    setBrowserElementCaptures(next);
  }, [browserElementCapturesRef, buildwarden, draft.loading, draft.readOnly, draft.submitting, followUpFiles, runDetail.run.id, setBrowserElementCaptures]);

  const handleFollowUpSubmit = async (delivery: FollowUpDelivery = primaryFollowUpDelivery) => {
    const trimmed = followUpPrompt.trim();
    if (hasAttachedFindings && !trimmed) return;
    if ((!trimmed && followUpFiles.length === 0 && browserElementCaptures.length === 0) || busy || rewinding || draft.blocked || draft.submitting || runDetail.pendingRewind) {
      return;
    }
    if (isRunActive && !followUpsQueue) {
      return;
    }
    const releaseSubmission = draft.beginSubmission();
    if (!releaseSubmission) return;
    let attachments: ChatAttachmentPayload[] | undefined;
    try {
      const fileAttachments = followUpFiles.length > 0 ? await readFilesAsChatPayloads(followUpFiles) : [];
      const selectedProvider = modelOptions.find((option) => option.id === selectedModelId)?.providerType;
      const browserAttachments = browserElementPayloadsForProvider(browserElementCaptures, selectedProvider);
      attachments = [...fileAttachments, ...browserAttachments];
      validateChatAttachmentPayloads(attachments);
    } catch (e) {
      notifyError(e instanceof Error ? e.message : "Could not read attachments.");
      releaseSubmission();
      return;
    }
    try {
      const selectedModel = modelOptions.find((option) => option.id === selectedModelId);
      if (!selectedModel) {
        notifyError("Select a configured model.");
        return;
      }
      const followUpOptions = {
        mode: selectedMode,
        modelId: selectedModelId,
        attachments,
        ...buildRunReasoningInput(
          selectedModel.providerType,
          selectedModel.providerFamily,
          selectedReasoningEffort,
          selectedAnthropicEffort,
          selectedModel.executionProfile,
          selectedExecutionMode,
        ),
        yoloMode: selectedYoloMode,
      };
      if (followUpsQueue && onQueueRunFollowUp) {
        const result = await onQueueRunFollowUp(runDetail.run, trimmed, followUpOptions, delivery);
        setQueueNotice(describeFollowUpQueueNotice(result));
      } else {
        await onFollowUpRun(runDetail.run, trimmed, followUpOptions);
      }
      draft.clearSubmitted(draft);
      if (browserElementCaptures.length > 0) {
        await buildwarden.runBrowserAction({ runId: runDetail.run.id, action: "clear-annotations" })
          .then(() => buildwarden.runBrowserAction({ runId: runDetail.run.id, action: "cancel-inspect" }))
          .then(() => buildwarden.runBrowserAction({ runId: runDetail.run.id, action: "release-control" }))
          .catch(() => undefined);
      }
    } catch {
      /* App surfaces errors */
    } finally {
      releaseSubmission();
    }
  };

  const submitForgeAgentPrompt = async (prompt: string) => {
    const selectedModel = modelOptions.find((option) => option.id === selectedModelId);
    if (!selectedModel) throw new Error("Select a configured model.");
    await onFollowUpRun(runDetail.run, prompt, {
      mode: "code",
      modelId: selectedModelId,
      ...buildRunReasoningInput(
        selectedModel.providerType,
        selectedModel.providerFamily,
        selectedReasoningEffort,
        selectedAnthropicEffort,
        selectedModel.executionProfile,
        selectedExecutionMode,
      ),
      yoloMode: selectedYoloMode,
    });
  };

  const saveGoalText = async (nextGoal: string | null) => {
    if (busy || isRunActive || goalSaving) {
      return;
    }
    if ((runDetail.run.goalText ?? null) === nextGoal) {
      setGoalEditing(false);
      return;
    }
    setGoalSaving(true);
    try {
      const selectedModel = modelOptions.find((option) => option.id === (selectedModelId || runDetail.run.modelId));
      await onFollowUpRun(runDetail.run, "", {
        mode: selectedMode,
        modelId: selectedModelId || runDetail.run.modelId,
        ...(selectedModel
          ? buildRunReasoningInput(
              selectedModel.providerType,
              selectedModel.providerFamily,
              selectedReasoningEffort,
              selectedAnthropicEffort,
              selectedModel.executionProfile,
              selectedExecutionMode,
            )
          : {}),
        yoloMode: selectedYoloMode,
        goalText: nextGoal,
      });
      setGoalEditing(false);
    } catch {
      /* App surfaces errors */
    } finally {
      setGoalSaving(false);
    }
  };

  const saveGoalDraft = async () => saveGoalText(goalDraft.trim() || null);

  const preparePlanContinuation = (plan: string) => {
    setSelectedMode("code");
    setFollowUpPrompt(`Implement this plan:\n\n${plan.trim()}`);
    setFollowUpFiles([]);
    setBrowserElementCaptures([]);
  };

  const submitPlanFeedback = async (feedback: string) => {
    const trimmed = feedback.trim();
    if (!trimmed || busy || isRunActive) {
      return;
    }
    const selectedModel = modelOptions.find((option) => option.id === (selectedModelId || runDetail.run.modelId));
    await onFollowUpRun(runDetail.run, `Please revise the plan with this feedback:\n\n${trimmed}`, {
      mode: "plan",
      modelId: selectedModelId || runDetail.run.modelId,
      ...(selectedModel
        ? buildRunReasoningInput(
            selectedModel.providerType,
            selectedModel.providerFamily,
            selectedReasoningEffort,
            selectedAnthropicEffort,
            selectedModel.executionProfile,
            selectedExecutionMode,
          )
        : {}),
      yoloMode: selectedYoloMode,
    });
  };

  const copyStepContent = async (text: string, stepId: string) => {
    if (!(await writeClipboardText(text))) return;
    setCopiedStepId(stepId);
    window.setTimeout(() => {
      setCopiedStepId((current) => (current === stepId ? null : current));
    }, 1500);
  };

  const addRunNote = useCallback(
    async (content: string) => {
      const trimmed = content.trim();
      if (!trimmed) {
        return;
      }
      try {
        const note = await buildwarden.addRunNote(runDetail.run.id, { content: trimmed });
        setRunNotes((current) => [note, ...current.filter((entry) => entry.id !== note.id)]);
        setNoteDraft("");
        setSelectionMenu(null);
        if (!showNotes) {
          onTogglePanel("notes");
        }
        setActiveSecondaryTab("notes");
      } catch (error) {
        notifyError(error instanceof Error ? error.message : "Could not add the note.");
      }
    },
    [buildwarden, onTogglePanel, runDetail.run.id, showNotes],
  );

  const addSelectionToTask = useCallback(
    async (content: string) => {
      const trimmed = content.trim();
      if (!trimmed) {
        return;
      }
      try {
        setSelectionMenu(null);
        await onCreateProjectTask(runDetail.run.projectId, { title: trimmed, prompt: "Created from run" });
      } catch (error) {
        notifyError(error instanceof Error ? error.message : "Could not add the task.");
      }
    },
    [onCreateProjectTask, runDetail.run.projectId],
  );

  const updateRunNoteStatus = async (note: RunNoteRecord, status: RunNoteStatus) => {
    setNoteBusyId(note.id);
    try {
      const updated = await buildwarden.updateRunNote(note.id, { status });
      setRunNotes((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
    } catch (error) {
      notifyError(error instanceof Error ? error.message : "Could not update the note.");
    } finally {
      setNoteBusyId(null);
    }
  };

  const startEditingRunNote = (note: RunNoteRecord) => {
    setEditingNoteId(note.id);
    setNoteEditDraft(note.content);
  };

  const cancelEditingRunNote = () => {
    setEditingNoteId(null);
    setNoteEditDraft("");
  };

  const saveRunNoteContent = async (note: RunNoteRecord) => {
    const trimmed = noteEditDraft.trim();
    if (!trimmed) {
      return;
    }
    if (trimmed === note.content) {
      cancelEditingRunNote();
      return;
    }
    setNoteBusyId(note.id);
    try {
      const updated = await buildwarden.updateRunNote(note.id, { content: trimmed });
      setRunNotes((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
      cancelEditingRunNote();
    } catch (error) {
      notifyError(error instanceof Error ? error.message : "Could not update the note.");
    } finally {
      setNoteBusyId(null);
    }
  };

  const deleteRunNote = async (noteId: string) => {
    setNoteBusyId(noteId);
    try {
      await buildwarden.deleteRunNote(noteId);
      setRunNotes((current) => current.filter((entry) => entry.id !== noteId));
      if (editingNoteId === noteId) {
        cancelEditingRunNote();
      }
    } catch (error) {
      notifyError(error instanceof Error ? error.message : "Could not delete the note.");
    } finally {
      setNoteBusyId(null);
    }
  };

  useEffect(() => {
    const container = activityContainerRef.current;
    if (!container) {
      return;
    }

    const handleContextMenu = (event: globalThis.MouseEvent) => {
      const selection = window.getSelection();
      const selectedText = selection?.toString().trim() ?? "";
      if (!selection || selection.rangeCount === 0 || !selectedText) {
        return;
      }
      const range = selection.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) {
        return;
      }
      event.preventDefault();
      setSelectionMenu({
        x: Math.min(event.clientX, window.innerWidth - 240),
        y: Math.min(event.clientY, window.innerHeight - 176),
        text: selectedText,
        citation: selectedResponseCitation(container, selection),
      });
    };

    container.addEventListener("contextmenu", handleContextMenu);
    return () => container.removeEventListener("contextmenu", handleContextMenu);
  }, [showActivity]);

  useEffect(() => {
    if (!selectionMenu) {
      return;
    }
    const closeMenu = () => setSelectionMenu(null);
    window.addEventListener("click", closeMenu);
    window.addEventListener("scroll", closeMenu, true);
    return () => {
      window.removeEventListener("click", closeMenu);
      window.removeEventListener("scroll", closeMenu, true);
    };
  }, [selectionMenu]);
  useEscapeToClose(selectionMenu !== null, () => setSelectionMenu(null));

  // Derived visibility
  const hasFilePanel = Boolean(filePanelTarget);
  const pullRequestPanelVisible = showPullRequest && Boolean(forgeSummary);
  const hasSecondaryPanels = agentsPanelVisible || validationPanelVisible || showDiff || showTerminal || showBrowser || showProcesses || showNotes || showChat || pullRequestPanelVisible || hasFilePanel;
  const visiblePanelCount = [showActivity, agentsPanelVisible, validationPanelVisible, showDiff, showTerminal, showBrowser, showProcesses, showNotes, showChat, pullRequestPanelVisible, hasFilePanel].filter(Boolean).length;

  const canHideAgents = agentsPanelVisible && visiblePanelCount > 1;
  const canHideValidation = validationPanelVisible && visiblePanelCount > 1;
  const canHideDiff = showDiff && visiblePanelCount > 1 && !worktreeUnavailable;
  const canHideTerminal = showTerminal && visiblePanelCount > 1 && !worktreeUnavailable;
  const canHideBrowser = showBrowser && visiblePanelCount > 1;
  const canHideProcesses = showProcesses && visiblePanelCount > 1;
  const canHideNotes = showNotes && visiblePanelCount > 1;
  const canHideChat = showChat && visiblePanelCount > 1;
  const canHidePullRequest = pullRequestPanelVisible && visiblePanelCount > 1;

  const secondaryPanelDefs = [
    {
      id: "agents" as const,
      label: "Agents",
      Icon: UsersRound,
      enabled: agentsPanelVisible,
      canToggle: hasOrchestrationSurface,
      canHide: canHideAgents,
    },
    {
      id: "validation" as const,
      label: "Validation",
      Icon: ShieldCheck,
      enabled: validationPanelVisible,
      canToggle: councilSurface,
      canHide: canHideValidation,
    },
    {
      id: "diff" as const,
      label: "Git Diff",
      Icon: GitBranch,
      enabled: showDiff,
      canToggle: !worktreeUnavailable,
      canHide: canHideDiff,
    },
    {
      id: "terminal" as const,
      label: "Terminal",
      Icon: SquareTerminal,
      enabled: showTerminal,
      canToggle: !worktreeUnavailable,
      canHide: canHideTerminal,
    },
    {
      id: "browser" as const,
      label: "Browser",
      Icon: Globe,
      enabled: showBrowser,
      canToggle: true,
      canHide: canHideBrowser,
    },
    {
      id: "processes" as const,
      label: "Processes",
      Icon: Cpu,
      enabled: showProcesses,
      canToggle: buildwarden.capabilities.processInspection,
      canHide: canHideProcesses,
    },
    {
      id: "notes" as const,
      label: "Notes",
      Icon: StickyNote,
      enabled: showNotes,
      canToggle: true,
      canHide: canHideNotes,
    },
    {
      id: "chat" as const,
      label: "Chat",
      Icon: MessagesSquare,
      enabled: showChat,
      canToggle: true,
      canHide: canHideChat,
    },
    {
      id: "pull-request" as const,
      label: forgeSummary?.provider === "gitlab" ? "Merge Request" : "Pull Request",
      Icon: GitPullRequest,
      enabled: pullRequestPanelVisible,
      canToggle: Boolean(forgeSummary),
      canHide: canHidePullRequest,
    },
    {
      id: "file" as const,
      label: filePanelTarget?.path.split(/[\\/]/).at(-1) || "File",
      Icon: FileText,
      enabled: hasFilePanel,
      canToggle: false,
      canHide: hasFilePanel,
    },
  ] as const;

  useCouncilPanelRequest(runDetail.run.id, () => {
    if (!validationPanelVisible) onTogglePanel("validation");
    setActiveSecondaryTab("validation");
  });

  const isGitDiffPanelVisible = showDiff && activeSecondaryTab === "diff";
  useEffect(() => {
    if (isGitDiffPanelVisible && !diffLoaded && !diffPending) onRequestDiff(runDetail.run.id);
  }, [diffLoaded, diffPending, isGitDiffPanelVisible, onRequestDiff, runDetail.run.id]);

  const showModifiedFilesSummary =
    !isRunActive && runDetail.diffSummaryPending !== true && diffStats.totalFiles > 0 && !isGitDiffPanelVisible;
  const fallbackFinishedAt = orderedSteps[orderedSteps.length - 1]?.createdAt ?? runDetail.run.updatedAt;
  const runDurationLabel = formatRunDuration(runDetail.run.startedAt ?? runDetail.run.createdAt, runDetail.run.finishedAt ?? fallbackFinishedAt);
  const modifiedFilesSummary = showModifiedFilesSummary ? (
      <div
        ref={modifiedFilesRef}
        data-ui="run-dock-item"
        className={cn(
          // Opaque floating surface: it sits over the transcript, and a see-through fill smears the text behind it.
          "pointer-events-auto overflow-hidden rounded-md bg-[var(--ec-dialog-bg)] shadow-[var(--ec-popover-shadow)]",
          modifiedFilesExpanded ? "w-fit min-w-[22rem] max-w-full" : "h-8 w-[min(18rem,100%)]",
        )}
      >
        <div
          className={cn(
            "grid grid-cols-[1.75rem_minmax(0,1fr)_auto] items-center gap-1 px-1.5",
            modifiedFilesExpanded ? "min-h-8 py-1" : "h-full",
          )}
        >
          <span aria-hidden />
          <button
            ref={modifiedFilesToggleRef}
            type="button"
            className="flex min-w-0 items-center justify-center gap-1.5 rounded px-1.5 py-1 text-[12px] font-medium text-[var(--ec-text)] transition hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
            onClick={() => setModifiedFilesExpanded((current) => !current)}
            aria-expanded={modifiedFilesExpanded}
            title={modifiedFilesExpanded ? "Collapse changed files" : "Expand changed files"}
            aria-label={modifiedFilesExpanded ? "Collapse changed files" : "Expand changed files"}
          >
            <span className="truncate">
              {diffStats.totalFiles} file{diffStats.totalFiles === 1 ? "" : "s"} changed
            </span>
            <span className="font-semibold text-[var(--ec-success)]">+{diffStats.totalAdditions}</span>
            <span className="font-semibold text-[var(--ec-danger)]">-{diffStats.totalDeletions}</span>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 w-6 shrink-0 p-0 text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
              onClick={() => {
                if (!showDiff) {
                  onTogglePanel("diff");
                }
                setActiveSecondaryTab("diff");
              }}
              title="Show Git Diff View"
              aria-label="Show Git Diff View"
            >
              <GitBranch className="h-3.5 w-3.5" />
            </Button>
            {!readOnly && restorablePromptStepId ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 w-6 shrink-0 p-0 text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-danger-strong)]"
                onClick={() => onUndoRunToLastPrompt(runDetail.run)}
                disabled={busy}
                title="Revert changes"
                aria-label="Revert changes"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </Button>
            ) : null}
          </div>
        </div>
        {modifiedFilesExpanded ? (
          <div className="app-scrollbar max-h-52 overflow-y-auto border-t border-[var(--ec-border)]">
                {diffStats.files.map((file) => (
                  <button
                    type="button"
                    key={`${file.path}-${file.additions}-${file.deletions}`}
                    className="flex w-max min-w-full items-center justify-between gap-6 border-b border-[var(--ec-border)] px-2.5 py-1.5 text-left text-[11px] transition last:border-b-0 hover:bg-[var(--ec-hover)]"
                    onClick={() => openModifiedFile(file.path)}
                    title={`Show the changes in ${file.path}`}
                  >
                    <span className="whitespace-nowrap text-[var(--ec-text)]">{file.path}</span>
                    <span className="shrink-0 text-[10px] font-medium">
                      {file.additions === null || file.deletions === null ? (
                        <span className="text-[var(--ec-muted)]">binary</span>
                      ) : (
                        <>
                          <span className="text-[var(--ec-success)]">+{file.additions}</span>
                          <span className="mx-1 text-[var(--ec-faint)]">/</span>
                          <span className="text-[var(--ec-danger)]">-{file.deletions}</span>
                        </>
                      )}
                    </span>
              </button>
            ))}
          </div>
        ) : null}
    </div>
  ) : null;

  const showForgeBadge = Boolean(forgeSummary) && activeSecondaryTab !== "pull-request";
  const prWatch = runDetail.run.prWatch ?? null;
  // The watch stays reachable while the request panel is open, unlike the badge it shares a pill with.
  const showForgeDock = Boolean(forgeSummary) &&
    (showForgeBadge || (!readOnly && forgeSummary?.state === "open") || Boolean(prWatch && prWatch.status !== "ended"));
  // Like the pull request badge, this steps aside while its own panel is showing.
  const showCouncilDock = councilSurface && !isRunActive && !(validationPanelVisible && activeSecondaryTab === "validation");
  const runResultDock = showModifiedFilesSummary || showForgeDock || showCouncilDock ? (
    <div data-ui="run-dock" className="pointer-events-none absolute bottom-[var(--bw-run-dock-bottom,0.5rem)] left-0 right-0 z-20 flex flex-wrap items-end justify-center gap-1.5 px-2">
      {modifiedFilesSummary}
      {showCouncilDock ? (
        <CouncilDockButton key={`council:${runDetail.run.id}`} run={runDetail.run} initialRounds={runDetail.councilRounds} available={councilAvailable} disabled={busy || readOnly} />
      ) : null}
      {forgeSummary && showForgeDock ? (
        <RunPrWatchControl
          // Siblings in the dock need distinct keys; a shared key makes React duplicate the Validate button.
          key={`pr-watch:${runDetail.run.id}`}
          runId={runDetail.run.id}
          summary={forgeSummary}
          watch={prWatch}
          showBadge={showForgeBadge}
          readOnly={readOnly}
          onOpenRequest={() => {
            if (!showPullRequest) onTogglePanel("pull-request");
            setActiveSecondaryTab("pull-request");
          }}
        />
      ) : null}
    </div>
  ) : null;

  let activityTimelineFloatingClass = "agent-worklog--flush-end";
  if (showModifiedFilesSummary || showForgeDock || showCouncilDock) {
    activityTimelineFloatingClass = modifiedFilesExpanded ? "agent-worklog--floating-diff-expanded" : "agent-worklog--floating-diff";
  }
  let recoveryBadge: ReactNode = null;
  if (recovery?.providerSessionAvailable) {
    recoveryBadge = <Badge className="border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)] text-[10px] text-[var(--ec-accent)]">provider session</Badge>;
  }
  if (recovery?.kind === "checkpoint" && recovery.checkpointRound) {
    recoveryBadge = <Badge className="border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)] text-[10px] text-[var(--ec-accent)]">checkpoint {recovery.checkpointRound}</Badge>;
  }
  let activityPaneStyle: CSSProperties = { flex: 1 };
  if (hasSecondaryPanels) {
    activityPaneStyle = secondaryPanelPosition === "right"
      ? { width: `${splitPct}%`, flexShrink: 0 }
      : { flexBasis: `${splitPct}%`, flexShrink: 0 };
  }

  const timelineRun = useMemo(
    () => ({
      ...runDetail.run,
      orchestrationStatus: runDetail.orchestration?.orchestration.status ?? null,
    }),
    [runDetail.run, runDetail.orchestration?.orchestration.status],
  );
  const canForkFromStep = Boolean(
    onForkRun && buildwarden.capabilities.gitMutations && runDetail.run.kind === "standard" && !runDetail.orchestration,
  );
  const handleForkFromStep = useStableCallback((stepId: string) => onForkRun?.(runDetail.run, stepId));
  const handleLoadEarlierSteps = useStableCallback(() => onLoadEarlierHistory?.(runDetail.run.id));
  const handleCopyStepContent = useStableCallback(copyStepContent);
  const handleUndoRunToLastPrompt = useStableCallback(() => onUndoRunToLastPrompt(runDetail.run));
  const handleCancelRunShell = useStableCallback((_run: unknown, toolCallId: string) =>
    onCancelRunShell(runDetail.run, toolCallId),
  );
  const handlePreparePlanContinuation = useStableCallback(preparePlanContinuation);
  const handleSubmitPlanFeedback = useStableCallback(submitPlanFeedback);
  const handleSubmitUserInputAnswers = useStableCallback(
    (_run: unknown, requestId: string, answers: RunUserInputAnswers) =>
      buildwarden.respondToRunUserInput(runDetail.run.id, requestId, answers),
  );
  const handleToggleReasoningStep = useCallback((stepId: string) => {
    setExpandedReasoningStepIds((current) => ({
      ...current,
      [stepId]: !current[stepId],
    }));
  }, []);

  const activityContent = (
    <>
    {!readOnly && onRewindRun && runDetail.run.kind === "standard" && !runDetail.orchestration && <RunRewindControls
      key={`rewind:${runDetail.run.id}`} detail={runDetail} disabled={busy || isRunActive || draft.blocked || rewinding} onRewind={async (input) => {
        setRewinding(true);
        try { return await onRewindRun(input); } finally { setRewinding(false); }
      }}
      onPrepared={(result) => {
        draft.setPrompt(result.prompt);
        draft.setFiles(result.attachments.map((attachment) => new File([Uint8Array.from(atob(attachment.dataBase64), (char) => char.charCodeAt(0))], attachment.fileName, { type: attachment.mimeType })));
        draft.setCaptures([]);
      }}
    />}
    <RunActivityTimeline
      responseNavigationRef={responseNavigationRef}
      onCiteResponse={citeResponse}
      onForkFromStep={canForkFromStep ? handleForkFromStep : undefined}
      key={`activity:${runDetail.run.id}`}
      steps={timelineSteps}
      run={timelineRun}
      busy={busy}
      className={cn(
        "app-scrollbar min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-1 pr-10",
        activityTimelineFloatingClass,
      )}
      containerRef={activityContainerRef}
      endRef={activityEndRef}
      virtualized
      showBoundaryControls
      hasEarlierSteps={runDetail.historyPage?.hasMore === true && Boolean(onLoadEarlierHistory)}
      onLoadEarlierSteps={onLoadEarlierHistory ? handleLoadEarlierSteps : undefined}
      endClassName={cn("shrink-0", showModifiedFilesSummary ? "h-2" : "h-px")}
      showLoading={isRunActive}
      readOnly={readOnly}
      density={timelineDensity}
      subagentFocus={subagentFocus}
      runDurationLabel={runDurationLabel}
      restorablePromptStepId={readOnly ? null : restorablePromptStepId}
      copiedStepId={copiedStepId}
      expandedReasoningStepIds={expandedReasoningStepIds}
      onCopyStepContent={handleCopyStepContent}
      onUndoRunToLastPrompt={handleUndoRunToLastPrompt}
      onCancelRunShell={handleCancelRunShell}
      onPreparePlanContinuation={handlePreparePlanContinuation}
      onSubmitPlanFeedback={handleSubmitPlanFeedback}
      onSubmitUserInputAnswers={handleSubmitUserInputAnswers}
      onOpenWorkspaceFile={openRunFileReference}
      onToggleReasoningStep={handleToggleReasoningStep}
    />
    </>
  );

  const notesPanelContent = (
    <RunNotesPanel
      notes={runNotes}
      openNotes={openNotes}
      closedNotes={closedNotes}
      draft={noteDraft}
      editDraft={noteEditDraft}
      busyNoteId={noteBusyId}
      editingNoteId={editingNoteId}
      onDraftChange={setNoteDraft}
      onEditDraftChange={setNoteEditDraft}
      onAdd={addRunNote}
      onStartEditing={startEditingRunNote}
      onCancelEditing={cancelEditingRunNote}
      onSave={saveRunNoteContent}
      onStatusChange={updateRunNoteStatus}
      onDelete={deleteRunNote}
    />
  );

  return (
    <div className={cn("flex min-h-0 flex-col gap-1.5", className)}>
      <RunWorkspaceSetupCard key={`setup:${runDetail.run.id}`} detail={runDetail} onOpenUrl={onOpenBrowserUrl} />
      {selectionMenu ? (
        <div
          className="fixed z-[80] min-w-[13rem] glass-popover overflow-hidden py-1"
          style={{
            left: Math.max(8, selectionMenu.x),
            top: Math.max(8, selectionMenu.y),
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[var(--ec-text)] transition hover:bg-[var(--ec-hover)]"
            onClick={() => {
              void writeClipboardText(selectionMenu.text);
              setSelectionMenu(null);
            }}
          >
            <Copy className="h-3.5 w-3.5 text-[var(--ec-muted)]" aria-hidden />
            Copy text
          </button>
          {selectionMenu.citation && citeResponse ? <button
            disabled={Boolean(citeResponse.disabledReason)} title={citeResponse.disabledReason}
            type="button"
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[var(--ec-text)] transition hover:bg-[var(--ec-hover)]"
            onClick={() => {
              citeResponse(selectionMenu.citation!);
              setSelectionMenu(null);
            }}
          >
            <Quote className="h-3.5 w-3.5 text-[var(--ec-muted)]" aria-hidden />
            Cite selected text
          </button> : null}
          {buildwarden.capabilities.runMutations ? <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[var(--ec-text)] transition hover:bg-[var(--ec-hover)]"
            onClick={() => void addRunNote(selectionMenu.text)}
          >
            <StickyNote className="h-3.5 w-3.5 text-[var(--ec-accent)]" aria-hidden />
            Add to notes
          </button> : null}
          {buildwarden.capabilities.platform === "electron" ? <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[var(--ec-text)] transition hover:bg-[var(--ec-hover)]"
            onClick={() => void addSelectionToTask(selectionMenu.text)}
          >
            <ListTodo className="h-3.5 w-3.5 text-[var(--ec-success)]" aria-hidden />
            Add to tasks
          </button> : null}
        </div>
      ) : null}
      <RunVerificationPanel key={`verification:${runDetail.run.id}`} client={buildwarden} run={runDetail.run} reviewedRevision={reviewPanel.result?.reviewedRevision} displayedRevision={runDetail.diffRevision} />
      {!readOnly && recovery ? (
        <Card
          className={cn(
            "shrink-0 overflow-hidden border p-0",
            recovery.available ? "border-[var(--ec-accent-ring)] bg-[var(--ec-panel)]" : "border-[var(--ec-warning-ring)] bg-[var(--ec-warning-soft)]",
          )}
        >
          <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2.5">
              <div className="relative mt-0.5 h-8 w-8 shrink-0 rounded-md border border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)]">
                <div className="absolute inset-x-1 top-1 h-1 rounded-full bg-[var(--ec-accent-soft)]" />
                <div className="absolute bottom-1 left-1 right-1 h-4 rounded-sm border border-[var(--ec-accent-ring)] bg-[var(--ec-panel)]" />
                <RotateCcw className="absolute bottom-1.5 left-2 h-4 w-4 text-[var(--ec-accent)]" aria-hidden />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs font-semibold text-[var(--ec-text)]">{recovery.title}</p>
                  {recoveryBadge}
                </div>
                <p className="mt-0.5 text-[11px] leading-5 text-[var(--ec-muted)]">{recovery.detail}</p>
              </div>
            </div>
            {recovery.available ? (
              <div className="flex shrink-0 items-center gap-2">
                {recoveryConfirmOpen ? (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="h-8 border-[var(--ec-border)] bg-[var(--ec-panel)] px-2 text-xs"
                      onClick={() => setRecoveryConfirmOpen(false)}
                      disabled={busy}
                    >
                      Not now
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 bg-[var(--ec-accent)] px-2 text-xs font-semibold text-[var(--ec-accent-foreground)] hover:bg-[var(--ec-accent-strong)]"
                      onClick={() => onRecoverInterruptedRun(runDetail.run)}
                      disabled={busy}
                    >
                      {busy ? <Spinner className="mr-1 h-3.5 w-3.5" aria-hidden /> : null}
                      Continue from here
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 bg-[var(--ec-accent)] px-2 text-xs font-semibold text-[var(--ec-accent-foreground)] hover:bg-[var(--ec-accent-strong)]"
                    onClick={() => setRecoveryConfirmOpen(true)}
                    disabled={busy}
                  >
                    Review recovery
                  </Button>
                )}
              </div>
            ) : null}
          </div>
          {recoveryConfirmOpen ? (
            <div className="border-t border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)] px-3 py-2 text-[11px] leading-5 text-[var(--ec-text)]">
              BuildWarden will start one new turn, reconnect the saved provider thread when possible, inspect the workspace before editing, and keep the
              existing activity log intact.
            </div>
          ) : null}
        </Card>
      ) : null}
      {/* Worktree unavailable banner */}
      {worktreeUnavailable ? (
        <Card className={cn("shrink-0 p-3", branchPromotedToProject ? "border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)]" : "border-[var(--ec-warning-ring)] bg-[var(--ec-warning-soft)]")}>
          <div className="flex items-start gap-3">
            <div
              className={cn(
                "rounded-full p-1.5",
                branchPromotedToProject
                  ? "border border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)] text-[var(--ec-accent)]"
                  : "border border-[var(--ec-warning-ring)] bg-[var(--ec-warning-soft)] text-[var(--ec-warning)]",
              )}
            >
              <GitBranch className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0 flex-1">
              {branchPromotedToProject ? (
                <>
                  <p className="text-xs font-medium text-[var(--ec-accent)]">Branch moved to the project repository</p>
                  <p className="mt-0.5 text-[11px] text-[var(--ec-muted)]">
                    The branch <span className="font-mono text-[var(--ec-accent)]">{runDetail.run.branchName}</span> still exists locally and should be checked out in
                    the main project repository. This run's temporary BuildWarden worktree was removed on purpose, so Git diffs are no longer available here.
                    The Activity Log is still available.
                  </p>
                </>
              ) : (
                <>
                  {runDetail.run.workspaceVcs === "folder" ? (
                    <>
                      <p className="text-xs font-medium text-[var(--ec-warning)]">Folder workspace no longer available</p>
                      <p className="mt-0.5 text-[11px] text-[var(--ec-muted)]">
                        The run workspace folder has been moved or removed. Diffs cannot be shown. Only the Activity Log is available.
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-xs font-medium text-[var(--ec-warning)]">Git worktree no longer available</p>
                      <p className="mt-0.5 text-[11px] text-[var(--ec-muted)]">
                        The branch <span className="font-mono text-[var(--ec-warning)]">{runDetail.run.branchName}</span> or its worktree has been removed.
                        Git diffs cannot be shown. Only the Activity Log is available.
                      </p>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </Card>
      ) : null}

      {/* Main split area */}
      <div
        ref={splitContainerRef}
        data-run-dock-host
        className={cn(
          "flex min-h-0 flex-1 overflow-hidden",
          secondaryPanelPosition === "right" ? "flex-row gap-1" : "flex-col gap-1",
        )}
      >
        {/* Left / Top pane – Activity Log */}
        {showActivity ? (
          <div
            ref={activityPaneRef}
            data-run-dock-host
            // The prompt box is only below the log when the side panels are not docked there.
            data-panels-below={hasSecondaryPanels && secondaryPanelPosition !== "right" ? "true" : undefined}
            className="relative flex min-h-0 min-w-0 flex-col overflow-hidden"
            style={activityPaneStyle}
          >
            {activityContent}
            <RunBrowserPreviewTile key={`browser-preview:${runDetail.run.id}`} runId={runDetail.run.id} active={runDetail.run.status === "running"} onOpen={() => {
              if (!showBrowser) onTogglePanel("browser");
              setActiveSecondaryTab("browser");
            }} />
            {runResultDock}
          </div>
        ) : null}

        {/* Drag-to-resize divider */}
        {showActivity && hasSecondaryPanels ? (
          <div
            role="separator"
            aria-label="Resize panels"
            className={cn(
              "shrink-0 rounded-full transition-colors",
              secondaryPanelPosition === "right"
                ? "w-1.5 cursor-col-resize"
                : "h-1.5 cursor-row-resize",
              isResizingSplit ? "bg-[var(--ec-accent-soft)]" : "bg-[var(--ec-control)] hover:bg-[var(--ec-accent-soft)]",
            )}
            onMouseDown={startSplitResize}
          />
        ) : null}

        {/* Right / Bottom pane – Secondary panels with tab strip */}
        {hasSecondaryPanels ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {/* Tab strip: the active tab is joined to the panel below it. */}
            <div className="flex shrink-0 items-end">
              {/* Only render enabled panels as tabs. The list may shrink and scroll, so the controls after it stay visible. */}
              <div
                role="tablist"
                aria-label="Run panels"
                data-ui="tab-list"
                style={{ flex: "0 1 auto" }}
                // Arrow keys move between the tabs; only the active tab is a stop in the Tab order.
                onKeyDown={(event) => {
                  const next = nextTabForKey(event.key, secondaryPanelDefs.filter((panel) => panel.enabled).map((panel) => panel.id), activeSecondaryTab);
                  if (next === undefined) return;
                  event.preventDefault();
                  setActiveSecondaryTab(next);
                  const list = event.currentTarget;
                  window.requestAnimationFrame(() => list.querySelector<HTMLElement>(`[data-tab-value="${next}"]`)?.focus());
                }}
              >
              {secondaryPanelDefs.filter((p) => p.enabled).map((panel) => {
                const Icon = panel.Icon;
                const isActive = activeSecondaryTab === panel.id;
                return (
                  <button
                    key={panel.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    data-ui="tab"
                    data-active={isActive}
                    data-tab-value={panel.id}
                    className="group"
                    onClick={() => setActiveSecondaryTab(panel.id)}
                    title={panel.id === "file" ? filePanelTarget?.path : panel.label}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className={cn("whitespace-nowrap", panel.id === "file" && "max-w-48 truncate")}>{panel.label}</span>
                    {panel.canHide ? (
                      <span
                        role="button"
                        tabIndex={0}
                        className="ml-0.5 flex h-4 w-4 items-center justify-center rounded opacity-0 transition group-hover:opacity-100 hover:bg-[var(--ec-hover)]"
                        onClick={(e) => {
                          e.stopPropagation();
                          closeSecondaryPanel(panel.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            closeSecondaryPanel(panel.id);
                          }
                        }}
                        title={`Hide ${panel.label}`}
                        aria-label={`Hide ${panel.label}`}
                      >
                        <X className="h-2.5 w-2.5" />
                      </span>
                    ) : null}
                  </button>
                );
              })}
              </div>

              {/* "Add panel" button - shown when there are hidden panels. Its menu is a portal, so neither the scrolling tab list nor the panel edge clips it. */}
              {secondaryPanelDefs.some((p) => !p.enabled && p.canToggle) ? (
                <div ref={addPanelRef} className="relative flex shrink-0 items-center pb-1">
                  <button
                    type="button"
                    className={cn(
                      "flex size-6 items-center justify-center rounded-md text-[var(--ec-faint)] transition hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]",
                      addPanelOpen && "bg-[var(--ec-control)] text-[var(--ec-text)]",
                    )}
                    onClick={() => setAddPanelOpen((o) => !o)}
                    title="Add panel"
                    aria-label="Add panel"
                    aria-expanded={addPanelOpen}
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                  <AnchorDropdownPortal open={addPanelOpen} anchorRef={addPanelRef} onClose={() => setAddPanelOpen(false)} widthPx={168} className="glass-popover overflow-hidden py-1">
                      {secondaryPanelDefs
                        .filter((p) => !p.enabled && p.canToggle)
                        .map((panel) => {
                          const Icon = panel.Icon;
                          return (
                            <button
                              key={panel.id}
                              type="button"
                              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[var(--ec-text)] transition hover:bg-[var(--ec-hover)]"
                              onClick={() => {
                                if (panel.id === "file") {
                                  return;
                                }
                                onTogglePanel(panel.id);
                                setActiveSecondaryTab(panel.id);
                                setAddPanelOpen(false);
                              }}
                            >
                              <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--ec-muted)]" />
                              {panel.label}
                            </button>
                          );
                        })}
                  </AnchorDropdownPortal>
                </div>
              ) : null}

              {/* Spacer: keeps its controls at full size; a crowded tab list scrolls instead. */}
              <div className="flex flex-1 shrink-0 items-center justify-end gap-0.5 px-1.5 pb-1">
                {/* Activity restore when hidden */}
                {!showActivity ? (
                  <button
                    type="button"
                    className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[var(--ec-faint)] transition hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                    onClick={() => onTogglePanel("activity")}
                    title="Show Activity Log"
                    aria-label="Show Activity Log"
                  >
                    <MessageSquareText className="h-3 w-3" />
                    <Plus className="h-2.5 w-2.5" />
                  </button>
                ) : null}

                {/* Position toggle: dock right ↔ dock bottom */}
                <button
                  type="button"
                  className="flex h-6 w-6 items-center justify-center rounded text-[var(--ec-faint)] transition hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                  onClick={toggleSecondaryPosition}
                  title={secondaryPanelPosition === "right" ? "Move panel to bottom" : "Move panel to right"}
                  aria-label={secondaryPanelPosition === "right" ? "Move panel to bottom" : "Move panel to right"}
                >
                  {secondaryPanelPosition === "right" ? (
                    <PanelBottom className="h-3.5 w-3.5" />
                  ) : (
                    <PanelRight className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Active panel content */}
            <div role="tabpanel" data-ui="tab-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">

              {/* File panel */}
              {filePanelTarget && activeSecondaryTab === "file" ? (
                <LazyPanelErrorBoundary label="file viewer">
                  <Suspense fallback={<LazyPanelFallback label="Loading file viewer..." />}>
                    <RunFilePanel
                      runId={runDetail.run.id}
                      target={filePanelTarget}
                      initialView={filePanelView}
                      diffText={runDetail.diff}
                      diffPending={diffPending}
                      diffLoaded={diffLoaded}
                      diffLoadError={runDetail.diffLoadError}
                      diffSummary={runDetail.diffSummary}
                      onRequestDiff={onRequestDiff}
                    />
                  </Suspense>
                </LazyPanelErrorBoundary>
              ) : null}

              {validationPanelVisible && activeSecondaryTab === "validation" ? (
                <LazyPanelErrorBoundary label="validation">
                  <Suspense fallback={<LazyPanelFallback label="Loading validation..." />}>
                    <CouncilPanel
                      key={runDetail.run.id}
                      run={runDetail.run}
                      initialRounds={runDetail.councilRounds}
                      available={councilAvailable}
                      readOnly={readOnly}
                      onOpenFile={openRunFileReference}
                      askDisabled={busy || rewinding || Boolean(runDetail.pendingRewind) || draft.blocked || draft.submitting || (isRunActive && !followUpsQueue)}
                      onAskFindings={(round, selectedIds) => {
                        if (busy || rewinding || runDetail.pendingRewind || draft.blocked || draft.submitting || (isRunActive && !followUpsQueue)) return;
                        setFollowUpFiles(attachCouncilFindings(followUpFiles, round, selectedIds, browserElementReservedFileSlots(browserElementCaptures)));
                        followUpInputRef.current?.focus();
                      }}
                    />
                  </Suspense>
                </LazyPanelErrorBoundary>
              ) : null}

              {/* Durable cross-provider agents panel */}
              {agentsPanelVisible && activeSecondaryTab === "agents" ? (
                <LazyPanelErrorBoundary label="agents">
                  <Suspense fallback={<LazyPanelFallback label="Loading agents..." />}>
                    <OrchestrationAgentsPanel
                      coordinatorRunId={runDetail.run.id}
                      initialDetail={runDetail.orchestration}
                      modelLabels={new Map(modelOptions.map((option) => [option.id, option.label]))}
                      onOpenChildRun={onOpenChildRun}
                      onReviewChildRun={onReviewChildRun}
                    />
                  </Suspense>
                </LazyPanelErrorBoundary>
              ) : null}

              {/* Git Diff panel */}
              {showDiff && activeSecondaryTab === "diff" ? (
                <RunDiffPanel
                  key={runDetail.run.id}
                  runId={runDetail.run.id}
                  diffText={runDetail.diff}
                  diffStats={diffStats}
                  diffLoaded={diffLoaded}
                  diffPending={diffPending}
                  diffLoadError={runDetail.diffLoadError}
                  omittedFiles={runDetail.diffOmittedFiles}
                  onRequestDiff={onRequestDiff}
                  onOpenFile={openRunFileReference}
                  review={buildwarden.capabilities.platform === "electron" ? {
                    state: reviewPanel,
                    canRun: canReviewDiff,
                    modelId: selectedReviewModelId,
                    modelOptions: modelOptions.map((option) => ({
                      value: option.id,
                      label: option.label,
                      contextModelId: option.modelId,
                      providerType: option.providerType,
                      providerFamily: option.providerFamily,
                    })),
                    onModelChange: setSelectedReviewModelId,
                    onRun: () => void runDiffReview(),
                  } : null}
                />
              ) : null}

              {/* Terminal panel; stays mounted while enabled so switching secondary tabs avoids xterm re-init. */}
              {showTerminal ? (
                <div className={cn("h-full min-h-0 min-w-0 flex-col overflow-hidden", activeSecondaryTab === "terminal" ? "flex" : "hidden")}>
                  <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--ec-border)] px-3 py-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-[10px] text-[var(--ec-muted)]" title={workspacePath}>
                          {workspacePath}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <label className="flex shrink-0 items-center gap-2 text-[10px] text-[var(--ec-muted)]">
                        <input
                          type="checkbox"
                          className="h-3.5 w-3.5 rounded border border-[var(--ec-border)] bg-[var(--ec-panel)] accent-[var(--ec-accent)]"
                          checked={terminalOpenLinksInApp}
                          onChange={(event) => onTerminalOpenLinksInAppChange(event.target.checked)}
                        />
                        Open links in app
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 shrink-0 p-0 text-[var(--ec-muted)] hover:text-[var(--ec-text)]"
                        title="Open external"
                        aria-label="Open external"
                        onClick={() => void buildwarden.openSystemTerminalAtPath(workspacePath)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-2">
                    <LazyPanelErrorBoundary label="terminal">
                      <Suspense fallback={<LazyPanelFallback label="Loading terminal..." />}>
                        <RunTerminalWorkspace
                          className="min-h-0 flex-1"
                          runId={runDetail.run.id}
                          cwd={workspacePath}
                          disabled={false}
                          uiActive={showTerminal && activeSecondaryTab === "terminal"}
                          openLinksInApp={terminalOpenLinksInApp}
                          onOpenUrlInApp={onOpenBrowserUrl}
                        />
                      </Suspense>
                    </LazyPanelErrorBoundary>
                  </div>
                </div>
              ) : null}

              {/* Browser panel */}
              {showBrowser && activeSecondaryTab === "browser" ? (
                <LazyPanelErrorBoundary label="browser">
                  <Suspense fallback={<LazyPanelFallback label="Loading browser..." />}>
                    <RunEmbeddedBrowser
                      className="h-full min-h-0"
                      runId={runDetail.run.id}
                      uiActive={showBrowser && activeSecondaryTab === "browser"}
                      session={browserSession}
                      nextAnnotationNumber={browserElementCaptures.reduce((maximum, capture) => Math.max(maximum, capture.annotationNumber), 0) + 1}
                      onSessionChange={onBrowserSessionChange}
                      onElementSelected={handleBrowserElementSelected}
                    />
                  </Suspense>
                </LazyPanelErrorBoundary>
              ) : null}

              {/* Run-linked pull request / merge request inspector. */}
              {pullRequestPanelVisible && forgeSummary && activeSecondaryTab === "pull-request" ? (
                <LazyPanelErrorBoundary label="pull request">
                  <Suspense fallback={<LazyPanelFallback label="Loading pull request..." />}>
                    <RunForgeRequestPanel
                      run={runDetail.run}
                      initialSummary={forgeSummary}
                      onSummaryChange={setForgeSummary}
                      onAgentPrompt={submitForgeAgentPrompt}
                    />
                  </Suspense>
                </LazyPanelErrorBoundary>
              ) : null}

              {/* Notes panel */}
              {showProcesses && activeSecondaryTab === "processes" ? (
                <LazyPanelErrorBoundary label="processes">
                  <Suspense fallback={<LazyPanelFallback label="Loading processes..." />}>
                    <RunProcessesPanel
                      runId={runDetail.run.id}
                      // Ports open in the run browser when this client may drive it; otherwise they stay labels.
                      onOpenUrl={buildwarden.capabilities.browserControl ? onOpenBrowserUrl : undefined}
                    />
                  </Suspense>
                </LazyPanelErrorBoundary>
              ) : null}

              {showNotes && activeSecondaryTab === "notes" ? notesPanelContent : null}

              {/* Run chat panel; stays mounted while enabled so the transcript survives tab switches. */}
              {showChat ? (
                <div className={cn("h-full min-h-0 flex-col overflow-hidden", activeSecondaryTab === "chat" ? "flex" : "hidden")}>
                  <LazyPanelErrorBoundary label="chat">
                    <Suspense fallback={<LazyPanelFallback label="Loading chat..." />}>
                      <RunChatPanel
                        projectId={runDetail.run.projectId}
                        runId={runDetail.run.id}
                        defaultModelId={selectedModelId || runDetail.run.modelId}
                        modelOptions={modelOptions}
                        keyboardShortcuts={keyboardShortcuts}
                      />
                    </Suspense>
                  </LazyPanelErrorBoundary>
                </div>
              ) : null}

            </div>
          </div>
        ) : null}
      </div>

      {/* Bottom: follow-up composer */}
      <div className="shrink-0 space-y-1 pt-0.5">
        {/* The prompt area takes 75% of the page (a theme may change that), but never less than 40rem unless the page itself is narrower.
            On a wide screen it stops at the width of the log above it. */}
        <div className="mx-auto w-full max-w-[max(min(var(--bw-composer-width,75%),var(--bw-composer-cap,var(--bw-run-column-width))),40rem)]">
          {runDetail.run.goalText || goalEditing ? (
            <div className="mb-1 flex min-w-0 items-center gap-1.5 rounded-xl border border-[var(--ec-border)] bg-[var(--ec-panel)] px-2 py-1 text-xs">
              <Target className="h-3.5 w-3.5 shrink-0 text-[var(--ec-accent)]" />
              <span className="shrink-0 font-medium text-[var(--ec-muted)]">Goal</span>
              {goalEditing ? (
                <>
                  <input
                    className="min-w-0 flex-1 rounded-md border border-[var(--ec-border)] bg-[var(--ec-input)] px-2 py-1 text-xs text-[var(--ec-text)] outline-none transition focus:border-[var(--ec-accent-ring)] focus:ring-2 focus:ring-[var(--ec-ring)]"
                    value={goalDraft}
                    onChange={(event) => setGoalDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void saveGoalDraft();
                      }
                      if (event.key === "Escape") {
                        setGoalDraft(runDetail.run.goalText ?? "");
                        setGoalEditing(false);
                      }
                    }}
                    disabled={busy || isRunActive || goalSaving}
                    placeholder="Run goal"
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => void saveGoalDraft()}
                    disabled={busy || isRunActive || goalSaving}
                  >
                    {goalSaving ? <Spinner className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0"
                    onClick={() => {
                      setGoalDraft(runDetail.run.goalText ?? "");
                      setGoalEditing(false);
                    }}
                    disabled={goalSaving}
                    aria-label="Cancel goal edit"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-[var(--ec-text)]">{runDetail.run.goalText}</span>
                  {!readOnly ? <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0"
                    onClick={() => {
                      setGoalDraft(runDetail.run.goalText ?? "");
                      setGoalEditing(true);
                    }}
                    disabled={busy || isRunActive}
                    aria-label="Edit run goal"
                    title="Edit run goal"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button> : null}
                  {!readOnly ? <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0 text-[var(--ec-muted)]"
                    onClick={() => void saveGoalText(null)}
                    disabled={busy || isRunActive || goalSaving}
                    aria-label="Clear run goal"
                    title="Clear run goal"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button> : null}
                </>
              )}
            </div>
          ) : null}
          {runDetail.pendingRewind && !showActivity && <p className="px-2 text-xs text-[var(--ec-muted)]">
            Rewind is interrupted. <button className="underline" onClick={() => onTogglePanel("activity")}>Open activity to finish it</button> before sending another prompt.
          </p>}
          {queuedFollowUps.length > 0 || queueNotice ? (
            <FollowUpQueuePanel
              queue={queuedFollowUps}
              active={isRunActive}
              steeringAvailable={steeringAvailable}
              readOnly={readOnly || !onUpdateRunFollowUpQueue}
              busy={busy}
              notice={queueNotice}
              onDismissNotice={() => setQueueNotice(null)}
              modelLabel={(modelId) => modelId === runDetail.run.modelId ? null : modelOptions.find((option) => option.id === modelId)?.label ?? null}
              onAction={async (action) => {
                if (!onUpdateRunFollowUpQueue) return;
                const result = await onUpdateRunFollowUpQueue(runDetail.run, action);
                setQueueNotice(describeFollowUpQueueNotice(result));
              }}
            />
          ) : null}
          {!readOnly ? <RunComposer
            commandContext="follow-up"
            skillSession={{ kind: "run", id: runDetail.run.id }}
            projectId={runDetail.run.projectId}
            notice={<ComposerDraftStatus draft={draft} />}
            attachments={
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <ChatAttachmentPicker
                  onRevealResponse={revealResponse}
                  variant="footer"
                  files={followUpFiles}
                  onChange={setFollowUpFiles}
                  disabled={busy || draft.submitting || (isRunActive && !followUpsQueue) || draft.loading || draft.readOnly}
                  reservedFileSlots={browserElementReservedFileSlots(browserElementCaptures)}
                />
                {browserElementCaptures.map((capture) => (
                  <BrowserElementAttachmentPreview
                    key={capture.id}
                    capture={capture}
                    disabled={busy || (isRunActive && !followUpsQueue) || draft.loading || draft.readOnly || draft.submitting}
                    onRemove={() => removeBrowserElementCapture(capture.id)}
                  />
                ))}
              </div>
            }
            prompt={followUpPrompt}
            promptInputRef={followUpInputRef}
            onPromptChange={setFollowUpPrompt}
            selectedMode={selectedMode}
            onModeChange={setSelectedMode}
            selectedModelId={selectedModelId}
            onModelChange={setSelectedModelId}
            modelOptions={modelOptions.map((option) => ({
              value: option.id,
              label: option.label,
              contextModelId: option.modelId,
              providerType: option.providerType,
              providerFamily: option.providerFamily,
              executionProfile: option.executionProfile,
            }))}
            busy={busy || draft.submitting || rewinding}
            readOnly={draft.readOnly}
            isRunActive={isRunActive}
            allowInputWhileActive={canQueueFollowUps}
            activeDelivery={primaryFollowUpDelivery}
            onAlternateSubmit={steeringAvailable ? () => void handleFollowUpSubmit(alternateFollowUpDelivery) : undefined}
            alternateShortcut={keyboardShortcuts.alternateFollowUpDelivery}
            dropdownSide="top"
            sticky={false}
            dense
            submitShortcut={keyboardShortcuts.submitComposer}
            attachmentInputDisabled={draft.loading}
            onAddAttachmentFiles={(incoming) => setFollowUpFiles((prev) =>
              appendChatAttachmentFiles(prev, incoming).slice(
                0,
                Math.max(0, CHAT_ATTACHMENT_LIMITS.maxFileCount - browserElementReservedFileSlots(browserElementCaptures)),
              ))}
            placeholder={hasAttachedFindings ? "Ask about the attached findings… e.g. Which ones are worth fixing, and why?" : "Follow up on this run… (optional if you attach files)"}
            submitDisabled={
              (hasAttachedFindings && !followUpPrompt.trim()) ||
              rewinding || Boolean(runDetail.pendingRewind) ||
              busy || draft.submitting || (isRunActive && !followUpsQueue) || draft.blocked || !selectedModelId || (!followUpPrompt.trim() && followUpFiles.length === 0 && browserElementCaptures.length === 0)
            }
            onCancel={() => onCancelRun(runDetail.run)}
            onSubmit={() => void handleFollowUpSubmit()}
            contextHistoryText={contextHistoryText}
            tokenUsage={tokenUsage}
            contextAttachmentFiles={followUpFiles}
            reasoningEffort={selectedReasoningEffort}
            anthropicEffort={selectedAnthropicEffort}
            onReasoningEffortChange={setSelectedReasoningEffort}
            onAnthropicEffortChange={setSelectedAnthropicEffort}
            executionMode={selectedExecutionMode}
            onExecutionModeChange={setSelectedExecutionMode}
            yoloMode={selectedYoloMode}
            onYoloModeChange={setSelectedYoloMode}
          /> : null}
        </div>
      </div>
    </div>
  );
};
