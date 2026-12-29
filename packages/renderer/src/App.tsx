import { useDetectedIdePaths } from "./lib/use-detected-ide-paths";
import { useLatestRef } from "./lib/use-latest-ref";
import { setVisibleInterval } from "./lib/visible-interval";
import { createResponseOrderGate } from "./lib/response-order-gate";
import { recordForgeEvent, replayForgeEventsSince, type RecordedForgeEvents } from "./lib/forge-event-replay";
import { startRunBatch, type RunBatchProgress, type RunComposerSubmission } from "./lib/run-batch";
import { ForgeIssueLinksProvider, type ForgeIssueLinksContextValue, type ForgeIssueLinkTarget } from "./lib/forge-issue-links-context";
import {
  EMPTY_PROJECT_FORGE_ISSUE_PREFERENCES,
  forgeIssueWorkLinkTargetId,
  parseProjectForgeIssueLinksSetting,
  parseProjectForgeIssuePreferencesSetting,
  serializeProjectForgeIssuePreferencesSetting,
  type ForgeIssueReference,
  type ProjectForgeIssuePreferences,
} from "@buildwarden/shared";
import type { ForgeIssueRunRequest } from "./components/app/project-issues-model";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent as ReactDragEvent, type ReactNode } from "react";
import {
  APP_SETTING_KEYS,
  getDefaultDesignScheme,
  parseDesignSchemeJson,
  sessionTitle,
  DEFAULT_NETWORK_PROXY_SETTINGS,
  buildDefaultProjectLabSettings,
  isDetachedHeadProjectErrorMessage,
  getAiSdkProviderFamilyFromConfigJson,
  DEFAULT_ADD_MODEL_DRAFT,
  DEFAULT_SHELL_ALLOWLIST_PATTERN_SOURCES,
  parseConsecutiveToolCallCollapseThresholdSetting,
  parseDataRetentionCleanupDaysSetting,
  parseFollowUpDeliverySetting,
  parsePastedTextAttachmentThresholdSetting,
  parseRecentRunDaysSetting,
  parseRemoteAccessEnabledSetting,
  isUsageCostTrackingEnabled,
  parseRunTimelineDensitySetting,
  parseSidebarContrastStrengthSetting,
  parseAttentionInboxSettings,
  parseSidebarGroupRunsByProjectSetting,
  parseSidebarHideActiveRunsSetting,
  parseSidebarUncategorizedFirstSetting,
  parseSidebarUncategorizedSectionSetting,
  parseSidebarRunEntrySizeSetting,
  parseDesignScheme,
  parseHomeLayout,
  serializeDesignScheme,
  serializeHomeLayout,
  SUPPORTED_IDE_KINDS,
  parseIdePathConfig,
  parseOrchestrationTeamSettings,
  parseShellAllowlistExtraSetting,
  type AppMenuSection,
  type AppSnapshot,
  type AppWarning,
  type DeepLinkTarget,
  type AutomationStartedNotificationPayload,
  type ChatAttachmentPayload,
  type ChatRecord,
  type DesignScheme,
  type HomeLayout,
  type KeyboardShortcutId,
  type ModelDeletionImpact,
  type NetworkProxySettingsSnapshot,
  type ProjectFolderGitStatus,
  type ProjectForgeRequestOpenPayload,
  type ProjectLoopAvailability,
  type ProjectMcpServerConfig,
  type ProjectSnapshot,
  type ProjectTaskInput,
  type UpdateProjectTaskInput,
  type ProjectInsightKind,
  type ProviderExecutionOptions,
  type FollowUpChatOptions,
  type FollowUpDelivery,
  type FollowUpQueueAction,
  type FollowUpQueueResult,
  type RunFollowUpOptions,
  type RunRewindInput,
  type ProviderType,
  type RunDetail,
  type RunDeletionImpact,
  type RunMode,
  type RunModelConfiguration,
  type RunListItem,
  type RunTokenUsage,
  type RunTimelineDensity,
  type SidebarRunEntrySize,
  type RunWorkspacePanelId,
  type RunWorkspaceType,
  type ShellApprovalDecision,
  type SupportedIdeKind,
  type UnifiedProviderFamily,
  uiThemeToLegacyDarkMode,
} from "@buildwarden/shared";
import { applyDesignBackgroundImage, applyDesignSchemeToDocument } from "./lib/design-scheme";
import { hasCouncilSurface } from "./components/app/use-council";
import { gateRunValidationPanel } from "./components/app/run-workspace-layout";
import { LazyPanelErrorBoundary } from "./components/app/lazy-panel-error-boundary";
import { loadRunDiff } from "./lib/run-diff-loading";
import { resolveBookmarkOriginal } from "./lib/bookmark-original";
import {
  Globe,
  GitBranch,
  GitPullRequest,
  MessageSquareText,
  MessagesSquare,
  ShieldCheck,
  SquareTerminal,
  StickyNote,
  Cpu,
  UsersRound,
  PanelRight,
} from "lucide-react";
import { Spinner } from "./components/ui/motion";
import { RunLoadPlaceholder } from "./components/app/RunLoadPlaceholder";
import { formatAppErrorMessage } from "./lib/app-error-message";
import { registerAppDialogHost } from "./lib/app-dialogs";
/** Composer follow-up input before slash commands are resolved. */
type RunFollowUpRequestOptions = RunFollowUpOptions & { mode: RunListItem["mode"]; modelId: string };

const AllRunsPage = lazyWithPreload(() => import("./components/app/AllRunsPage").then((m) => m.AllRunsPage));
const BookmarkDetailPage = lazyWithPreload(() => import("./components/app/BookmarkDetailPage").then((m) => m.BookmarkDetailPage));
import { AppTitleBar, TitleBarButton } from "./components/app/AppTitleBar";
import { promptTitle } from "./components/app/run-summary-format";
import { AppStatusBar } from "./components/app/AppStatusBar";
import { StatusBarSlotsProvider } from "./lib/status-bar";
import { StatusBarSlotsContext } from "./lib/status-bar-slots";
import { requestRunFilePanelClose } from "./lib/run-panel-events";
import { TitleBarSlotContext } from "./lib/title-bar-slot";
import { AttentionInbox } from "./components/app/AttentionInbox";
import { TitleBarLimits } from "./components/app/TitleBarLimits";
import { subscriptionProviderConfigKey } from "@buildwarden/shared";
import { useSubscriptionLimitsStartup } from "./lib/use-subscription-limits";
const UsagePage = lazyWithPreload(() => import("./components/app/UsagePage").then((m) => m.UsagePage));
const LimitsPage = lazyWithPreload(() => import("./components/app/LimitsPage").then((m) => m.LimitsPage));
const BookmarksPage = lazyWithPreload(() => import("./components/app/BookmarksPage").then((m) => m.BookmarksPage));
import { type BookmarkItem } from "./components/app/BookmarksPage";
const ChatBookmarkDetailPage = lazyWithPreload(() => import("./components/app/ChatBookmarkDetailPage").then((m) => m.ChatBookmarkDetailPage));
// Heavy detail surfaces are code-split so the startup chunk stays small; they
// load on first navigation and stay cached afterwards.
const ChatDetailPage = lazyWithPreload(() => import("./components/app/ChatDetailPage").then((m) => m.ChatDetailPage));
const ChatPage = lazyWithPreload(() => import("./components/app/ChatPage").then((m) => m.ChatPage));
import { type CommandPaletteItem } from "./components/app/CommandPalette";
const CommandPalette = lazyWithPreload(() => import("./components/app/CommandPalette").then((m) => m.CommandPalette));
import { LandingPage, type HomeTab } from "./components/app/LandingPage";
import { RecentRunDetailCache } from "./components/app/recent-run-details";
import { pickRandomLandingJoke } from "./components/app/landing-page-jokes";
const ProjectPage = lazyWithPreload(() => import("./components/app/ProjectPage").then((m) => m.ProjectPage));
import { type ProjectPageTab } from "./components/app/project-page-tabs";
import { PRELOADED_PROJECT_TABS } from "./components/app/project-tab-components";
import {
  DEFAULT_RUN_BROWSER_SESSION,
  EMPTY_APP_LOG_DIRECTORY_SIZE,
  EMPTY_SNAPSHOT,
  RUN_DRAG_MIME_TYPE,
  RUN_PANE_IDS,
  buildModelExecutionProfile,
  buildRunReasoningInput,
  cloneDefaultRunWorkspaceLayoutPreference,
  findProjectRun,
  firstOpenRunId,
  getOpenRunPaneEntries,
  harnessTypeForProvider,
  isRunContinuable,
  latestRunTokenUsage,
  paneForOpenRunId,
  parseKeyboardShortcuts,
  parseRunDragPayload,
  readRunTokenUsage,
  removeRunIdsFromOpenPanes,
  resolveRunModelConfiguration,
  resolveProviderComposerPrompt,
  runIdIsOpenInPanes,
  snapshotContainsRunId,
  type ConfirmDialogState,
  type OpenRunPanes,
  type RunBrowserSessionState,
  type RunDragPayload,
  type RunPaneId,
} from "./components/app/app-model";
import { buildRunDeletionPlan } from "./components/app/run-deletion-plan";
import { StartupDataRetentionDialog, type StartupDataRetentionState } from "./components/app/StartupDataRetentionDialog";
import { StartupAutomationDialog, type StartupAutomationState } from "./components/app/StartupAutomationDialog";
import {
  AppNotifications,
  type ProjectForgeRequestToast,
  type ShellApprovalRequestState,
} from "./components/app/AppNotifications";
import { createAppKeyboardShortcutHandler } from "./components/app/app-keyboard-shortcuts";
import {
  computeMainViewFlags,
  normalizeProjectFeatureTab,
  reconcileSettingsPreviousPageAfterModelDeletion,
  type SettingsPreviousPageState,
} from "./components/app/app-navigation";
import { buildCommandPaletteItems } from "./components/app/command-palette-items";
import { useRunActionDialogs } from "./components/app/use-run-action-dialogs";
import { useProjectBranches } from "./components/app/use-project-branches";
import { useRunWorkspaceLayouts } from "./components/app/use-run-workspace-layouts";
import { useProviderCliUpdateToasts } from "./components/app/use-provider-cli-update-toasts";
import {
  isRunWorkspacePanelAvailable,
  resolveRunWorkspacePanelVisibility,
} from "./components/app/run-workspace-layout";
import { useShellApprovalQueue } from "./components/app/use-shell-approval-queue";
import { useSkillsSettings } from "./components/app/use-skills-settings";
import {
  applyLiveChatToSnapshot,
  applyLiveRunEventToDetail,
  beginLiveRunEventCapture,
  clearLiveRunEventCapture,
  endLiveRunEventCapture,
  isTerminalChatEvent,
  isTerminalRunEvent,
  readQueuedFollowUpsFromEvent,
  recordLiveRunEvent,
  replayLiveRunEventsSince,
  applyLiveRunToSnapshot,
  mergeOrderedRecords,
  mergeRefreshedHistoryPage,
  runEventNeedsDetailRefresh,
  type RecordedRunEvents,
} from "./lib/live-state";
import { replaceEqualDeep } from "./lib/structural-sharing";
import { useWelcomeFlow } from "./components/app/use-welcome-flow";
import { buildProviderAccountConfig } from "./lib/provider-account-config";
// Dialogs that are closed at launch load with their first use, outside the startup bundle.
const RunActionDialogs = lazyWithPreload(() => import("./components/app/RunActionDialogs").then((m) => m.RunActionDialogs));
import type { RunPanelToggleItem } from "./components/app/RunDetailHeader";
const RunDetailHeader = lazyWithPreload(() => import("./components/app/RunDetailHeader").then((m) => m.RunDetailHeader));
const RunPaneDropPreviewOverlay = lazyWithPreload(() => import("./components/app/RunDetailHeader").then((m) => m.RunPaneDropPreviewOverlay));
const RunDetailPage = lazyWithPreload(() => import("./components/app/RunDetailPage").then((m) => m.RunDetailPage));
const SettingsPage = lazyWithPreload(() => import("./components/app/SettingsPage").then((m) => m.SettingsPage));
import { Sidebar } from "./components/app/Sidebar";
import { DEFAULT_SIDEBAR_WIDTH, clampSidebarWidth, parseSidebarWidthSetting } from "./components/app/sidebar-width";
const WelcomeDialog = lazyWithPreload(() => import("./components/app/WelcomeDialog").then((m) => m.WelcomeDialog));
/** Opened from the desktop's own disk, so loading them early costs no traffic; most used first. */
const PRELOADED_PAGES = [
  RunDetailPage, RunDetailHeader, RunPaneDropPreviewOverlay, ChatDetailPage, ProjectPage, CommandPalette, RunActionDialogs, AllRunsPage, ChatPage, SettingsPage,
  ...PRELOADED_PROJECT_TABS, BookmarksPage, BookmarkDetailPage, ChatBookmarkDetailPage, UsagePage, LimitsPage,
];
import { Button } from "./components/ui/button";
import { Card } from "./components/ui/card";
import { cn } from "./lib/cn";
import { lazyWithPreload, useIdlePreload } from "./lib/lazy-with-preload";
import {
  emptyModelPresetsByGroup,
  getModelPresetsByGroupForProvider,
  getModelPresetsForProvider,
} from "./lib/openai-model-presets";
import { useAvailableProviderModels } from "./lib/use-available-provider-models";
import { useProjectRunDefaults } from "./lib/use-project-run-defaults";
import { useRendererErrorReporting } from "./lib/use-renderer-error-reporting";
import { useStableCallback } from "./lib/use-stable-callback";
import { useChatDetail } from "./lib/use-chat-detail";
import { reportRendererError, reportRendererLog } from "./lib/report-renderer-error";
import { useBuildWardenClient } from "./lib/buildwarden-client";
import { InstanceScope, useInstanceContext } from "./lib/instance-context";
import { parseScopedId } from "./lib/instance-identity";
import { DeepLinkNavigationContext } from "./lib/deep-links";
import { useDeepLinkSources } from "./lib/use-deep-link-sources";
import { useResolveDeepLink } from "./lib/use-resolve-deep-link";
import { PastedTextAttachmentThresholdProvider } from "./lib/pasted-text-attachment-settings";
import { FollowUpDeliveryProvider } from "./lib/follow-up-delivery-settings";
import { RunToolCallCollapseThresholdProvider } from "./lib/run-tool-call-collapse-settings";

/**
 * A forced forge sync costs Git probes plus provider requests. The main process
 * already polls linked requests, so opening or focusing a run re-syncs at most
 * once per window.
 */
const RUN_FORGE_VIEW_REFRESH_TTL_MS = 60_000;

const isLocalProviderType = (type: ProviderType): boolean =>
  type === "codex-cli" || type === "claude-code" || type === "cursor-agent" || type === "acp";

const panelVisibilitySubtitle = (visible: boolean, hiddenSubtitle: string): string =>
  visible ? "Visible" : hiddenSubtitle;

const computeProjectFolderGitWarning = (status: ProjectFolderGitStatus | null): string | null => {
  if (status?.exists === true && status.isDirectory && !status.isGitRepo) {
    return "The selected folder is not a Git repository. It will be added as a plain folder project; Git-only features like branches, commits, worktrees, and PR/MR tools will be unavailable.";
  }
  return null;
};

interface RunPanelToggleDefinition {
  key: RunWorkspacePanelId;
  label: string;
  icon: RunPanelToggleItem["icon"];
  hiddenSubtitle: string;
  requiresWorktree: boolean;
}

const RUN_PANEL_TOGGLE_DEFINITIONS: readonly RunPanelToggleDefinition[] = [
  { key: "activity", label: "Activity Log", icon: MessageSquareText, hiddenSubtitle: "Show agent activity", requiresWorktree: false },
  { key: "agents", label: "Agents", icon: UsersRound, hiddenSubtitle: "Show orchestrated tasks", requiresWorktree: false },
  { key: "validation", label: "Validation", icon: ShieldCheck, hiddenSubtitle: "Show review results", requiresWorktree: false },
  { key: "diff", label: "Diff View", icon: GitBranch, hiddenSubtitle: "Show changes", requiresWorktree: true },
  { key: "terminal", label: "Terminal", icon: SquareTerminal, hiddenSubtitle: "Show terminal", requiresWorktree: true },
  { key: "browser", label: "Browser", icon: Globe, hiddenSubtitle: "Show in-app browser", requiresWorktree: false },
  { key: "processes", label: "Processes", icon: Cpu, hiddenSubtitle: "Show processes the agent started", requiresWorktree: false },
  { key: "notes", label: "Notes", icon: StickyNote, hiddenSubtitle: "Show run notes", requiresWorktree: false },
  { key: "chat", label: "Chat", icon: MessagesSquare, hiddenSubtitle: "Ask about this run", requiresWorktree: false },
  { key: "pull-request", label: "Pull Request", icon: GitPullRequest, hiddenSubtitle: "Show review status", requiresWorktree: false },
];

const SNAPSHOT_REFRESH_DELAY_MS = 300;
/** Token usage arrives with nearly every streamed step; aggregate totals can lag a few seconds. */
const USAGE_SNAPSHOT_REFRESH_DELAY_MS = 5_000;
/** For a remote host too old to announce Project Lab changes. */
const LAB_THREAD_FALLBACK_POLL_MS = 10_000;
/** Longer than a double-click, so its second click cannot reach the next confirmation. */
const QUEUED_CONFIRMATION_DELAY_MS = 400;

const addProjectForgeRequestToast = (
  current: ProjectForgeRequestToast[],
  toast: ProjectForgeRequestToast,
): ProjectForgeRequestToast[] => [toast, ...current.filter((existing) => existing.id !== toast.id)].slice(0, 4);

const addAutomationStartedToast = (
  current: AutomationStartedNotificationPayload[],
  toast: AutomationStartedNotificationPayload,
): AutomationStartedNotificationPayload[] => [toast, ...current.filter((existing) => existing.runId !== toast.runId)].slice(0, 4);

const PROJECT_TAB_TITLES: Record<ProjectPageTab, string> = {
  overview: "Agent Runs",
  lab: "Project Lab",
  loops: "Loops",
  branches: "Branches",
  tasks: "Task Board",
  automations: "Automations",
  reviews: "PRs & Issues",
  "ai-insights-history": "AI Insights",
  "for-later": "For Later",
  settings: "Project Settings",
};

export const App = () => {
  const buildwarden = useBuildWardenClient();
  const instanceContext = useInstanceContext();
  const activeInstanceId = instanceContext?.activeInstanceId;
  const latestClient = useLatestRef(buildwarden);
  const belongsToActiveInstance = useCallback((id: string) => !activeInstanceId || parseScopedId(id)?.instanceId === activeInstanceId, [activeInstanceId]);
  const readOnly = !buildwarden.capabilities.mutations;
  useRendererErrorReporting();
  const showCustomWindowsTitleBar = buildwarden.capabilities.nativeTitleBar
    && typeof navigator !== "undefined"
    && navigator.userAgent.includes("Windows");
  const [snapshot, setSnapshot] = useState<AppSnapshot>(EMPTY_SNAPSHOT);
  const activeModels = useMemo(() => snapshot.models.filter((entry) => belongsToActiveInstance(entry.id)), [snapshot.models, belongsToActiveInstance]);
  const activeProviders = useMemo(() => snapshot.providerAccounts.filter((entry) => belongsToActiveInstance(entry.id)), [snapshot.providerAccounts, belongsToActiveInstance]);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const [snapshotLoadedSuccessfully, setSnapshotLoadedSuccessfully] = useState(false);
  // Matches main's FIRST_CONTENT_SETTLE_MS so non-critical background probes do not compete with initial hydration.
  const [startupSettled, setStartupSettled] = useState(false);
  useEffect(() => {
    if (!snapshotLoadedSuccessfully) {
      setStartupSettled(false);
      return;
    }
    const timer = window.setTimeout(() => setStartupSettled(true), 350);
    return () => window.clearTimeout(timer);
  }, [snapshotLoadedSuccessfully]);
  useIdlePreload(PRELOADED_PAGES, startupSettled && buildwarden.capabilities.platform === "electron");
  const limitsAvailable = useSubscriptionLimitsStartup(buildwarden, subscriptionProviderConfigKey(activeProviders), startupSettled);
  const [runDetail, setRunDetail] = useState<RunDetail | null>(null);
  const [openRunPanes, setOpenRunPanes] = useState<OpenRunPanes>({});
  const [focusedRunPane, setFocusedRunPane] = useState<RunPaneId>("left");
  const [runDetailsById, setRunDetailsById] = useState<Record<string, RunDetail>>({});
  // Why the last load of a run's detail failed, so its page can say so instead of loading forever.
  const [runDetailLoadErrors, setRunDetailLoadErrors] = useState<Record<string, string>>({});
  const [runPaneDropPreview, setRunPaneDropPreview] = useState<RunPaneId | null>(null);
  const [runLiveUsageById, setRunLiveUsageById] = useState<Record<string, Partial<RunTokenUsage>>>({});
  const [busy, setBusy] = useState(false);
  /** Runs whose deletion IPC is in flight (does not block the rest of the UI). */
  const [pendingDeleteRunIds, setPendingDeleteRunIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [appWarning, setAppWarning] = useState<AppWarning | null>(null);
  const [automationStartedToasts, setAutomationStartedToasts] = useState<AutomationStartedNotificationPayload[]>([]);
  const [projectForgeRequestToasts, setProjectForgeRequestToasts] = useState<ProjectForgeRequestToast[]>([]);
  const providerCliUpdateToasts = useProviderCliUpdateToasts(buildwarden, setError, startupSettled);
  const [projectName, setProjectName] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [projectFolderGitStatus, setProjectFolderGitStatus] = useState<ProjectFolderGitStatus | null>(null);
  const [providerLabel, setProviderLabel] = useState("AI SDK");
  const [providerType, setProviderType] = useState<ProviderType>("ai-sdk");
  const [providerFamily, setProviderFamily] = useState<UnifiedProviderFamily>("openai");
  const [apiKey, setApiKey] = useState("");
  const [codexBinaryPath, setCodexBinaryPath] = useState("");
  const [codexHomePath, setCodexHomePath] = useState("");
  const [detectedCodexBinaryPath, setDetectedCodexBinaryPath] = useState<string | null>(null);
  const [claudeBinaryPath, setClaudeBinaryPath] = useState("");
  const [claudeLaunchArgs, setClaudeLaunchArgs] = useState("");
  const [claudeAutoCompactWindow, setClaudeAutoCompactWindow] = useState("");
  const [detectedClaudeBinaryPath, setDetectedClaudeBinaryPath] = useState<string | null>(null);
  const [cursorBinaryPath, setCursorBinaryPath] = useState("");
  const [cursorApiEndpoint, setCursorApiEndpoint] = useState("");
  const [acpCommand, setAcpCommand] = useState("");
  const [acpEnv, setAcpEnv] = useState("");
  const [detectedCursorBinaryPath, setDetectedCursorBinaryPath] = useState<string | null>(null);
  const [detectedCursorMessage, setDetectedCursorMessage] = useState<string | null>(null);
  const [providerBaseUrl, setProviderBaseUrl] = useState("");
  const [providerConfigJson, setProviderConfigJson] = useState("{}");
  const [providerAzureApiVersion, setProviderAzureApiVersion] = useState("2024-06-01");
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [modelId, setModelId] = useState(() => DEFAULT_ADD_MODEL_DRAFT.modelId);
  const [modelDisplayName, setModelDisplayName] = useState(() => DEFAULT_ADD_MODEL_DRAFT.displayName);
  const [modelBaseUrl, setModelBaseUrl] = useState("");
  const [welcomeOpenAiPresetUserChoseCustom, setWelcomeOpenAiPresetUserChoseCustom] = useState(false);
  const { availableModelsByProviderId, availableModelsByProviderIdRef, ensureAvailableModels } = useAvailableProviderModels({
    buildwarden,
  });
  const [runProjectId, setRunProjectId] = useState("");
  const [runModelId, setRunModelId] = useState("");
  const [runWorktreeModelIds, setRunWorktreeModelIds] = useState<string[]>([]);
  const [runModelConfigurations, setRunModelConfigurations] = useState<Record<string, RunModelConfiguration>>({});
  const [runMode, setRunMode] = useState<RunMode>("code");
  const [runWorkspaceType, setRunWorkspaceType] = useState<RunWorkspaceType>("worktree");
  const [runReasoningEffort, setRunReasoningEffort] = useState("auto");
  const [runAnthropicEffort, setRunAnthropicEffort] = useState("auto");
  const [runExecutionMode, setRunExecutionMode] = useState("auto");
  const [runYoloMode, setRunYoloMode] = useState(false);
  const [runVerificationCommands, setRunVerificationCommands] = useState<string[]>([]);
  const [runMaxMinutes, setRunMaxMinutes] = useState(0);
  const [runMaxTokens, setRunMaxTokens] = useState(0);
  const [runMcpServers, setRunMcpServers] = useState<ProjectMcpServerConfig[]>([]);
  const [runDelegationEnabled, setRunDelegationEnabled] = useState(false);
  const [chatReasoningEffort, setChatReasoningEffort] = useState("auto");
  const [chatAnthropicEffort, setChatAnthropicEffort] = useState("auto");
  const [chatExecutionMode, setChatExecutionMode] = useState("auto");
  const [selectedRunId, setSelectedRunId] = useState<string | null | undefined>(undefined);
  const selectedRunIdRef = useLatestRef<string | null | undefined>(selectedRunId);
  const openRunPanesRef = useLatestRef<OpenRunPanes>(openRunPanes);
  const runDetailsByIdRef = useLatestRef<Record<string, RunDetail>>(runDetailsById);
  const runDetailRef = useLatestRef<RunDetail | null>(runDetail);
  const recentRunDetailsRef = useRef(new RecentRunDetailCache());
  useEffect(() => {
    for (const [runId, detail] of Object.entries(runDetailsById)) {
      recentRunDetailsRef.current.set(runId, detail);
    }
  }, [runDetailsById]);
  const diffRefreshTimersRef = useRef<Partial<Record<string, ReturnType<typeof setTimeout>>>>({});
  const runDetailLoadTokenRef = useRef<Record<string, number>>({});
  const handledSelectedRunLoadRef = useRef<string | null>(null);
  const diffLoadPromisesRef = useRef<Partial<Record<string, Promise<void>>>>({});
  const getCachedRunDetail = useCallback((runId: string): RunDetail | null => {
    const live = runDetailsByIdRef.current[runId];
    if (live) return live;
    const recent = recentRunDetailsRef.current.get(runId);
    // Updates for closed runs are dropped, so a cached loading flag would never
    // clear if the reopen load fails. Keep diffPending only for a load in flight.
    return recent
      ? { ...recent, diffPending: Boolean(diffLoadPromisesRef.current[runId]), diffSummaryPending: false }
      : null;
  }, [runDetailsByIdRef]);
  const diffLoadGenerationRef = useRef<Record<string, number>>({});
  const diffSummaryLoadGenerationRef = useRef<Record<string, number>>({});
  const [landingSelected, setLandingSelected] = useState(true);
  const [allRunsSelected, setAllRunsSelected] = useState(false);
  // Remembered while away from Home, so Back from a run returns to the same Home tab.
  const [homeTab, setHomeTab] = useState<HomeTab>("overview");
  const [bookmarksSelected, setBookmarksSelected] = useState(false);
  const [chatsSelected, setChatsSelected] = useState(false);
  const [selectedBookmark, setSelectedBookmark] = useState<BookmarkItem | null>(null);
  const [selectedChat, setSelectedChat] = useState<Pick<ChatRecord, "id"> | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [projectPageTab, setProjectPageTab] = useState<ProjectPageTab>("overview");
  const [loopAvailabilityByProjectId, setLoopAvailabilityByProjectId] = useState<Record<string, ProjectLoopAvailability>>({});
  const dismissedGitConversionProjectIdsRef = useRef<Set<string>>(new Set());
  const gitConversionCheckInFlightRef = useRef<Set<string>>(new Set());
  const [reviewRequestTarget, setReviewRequestTarget] = useState<{
    projectId: string;
    url: string;
    requestId: number;
  } | null>(null);
  const [settingsPreviousPage, setSettingsPreviousPage] = useState<SettingsPreviousPageState | null>(null);
  const [statusBarWorkspaceSlot, setStatusBarWorkspaceSlot] = useState<HTMLElement | null>(null);
  const [statusBarSessionSlot, setStatusBarSessionSlot] = useState<HTMLElement | null>(null);
  const [titleBarActionsSlot, setTitleBarActionsSlot] = useState<HTMLElement | null>(null);
  const statusBarSlots = useMemo(() => ({ workspace: statusBarWorkspaceSlot, session: statusBarSessionSlot }), [statusBarWorkspaceSlot, statusBarSessionSlot]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => buildwarden.capabilities.platform === "web" && window.innerWidth < 900,
  );
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH);
  const [landingPageJoke] = useState(() => pickRandomLandingJoke());
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [startupDataRetentionState, setStartupDataRetentionState] = useState<StartupDataRetentionState>(
    () => buildwarden.capabilities.platform === "electron" ? { status: "checking" } : { status: "ready" },
  );
  const startupDataRetentionCheckStartedRef = useRef(false);
  const [startupAutomationState, setStartupAutomationState] = useState<StartupAutomationState>(
    () => buildwarden.capabilities.platform === "electron" ? { status: "checking" } : { status: "ready" },
  );
  const startupAutomationCheckStartedRef = useRef(false);
  const [publishMenuOpen, setPublishMenuOpen] = useState(false);
  const [runPanelsMenuOpen, setRunPanelsMenuOpen] = useState(false);
  const [subagentFocusRequest, setSubagentFocusRequest] = useState<{ runId: string; subagentId: string; nonce: number } | null>(null);
  const publishMenuAnchorRef = useRef<HTMLDivElement>(null);
  const runPanelsMenuAnchorRef = useRef<HTMLDivElement>(null);
  const confirmDialogResolverRef = useRef<((value: boolean) => void) | null>(null);
  const confirmDialogQueueRef = useRef<Array<{ input: ConfirmDialogState; resolve: (value: boolean) => void }>>([]);
  const [runBrowserSessions, setRunBrowserSessions] = useState<Record<string, RunBrowserSessionState>>({});
  const [runTerminalOpenLinksInApp, setRunTerminalOpenLinksInApp] = useState<Record<string, boolean>>({});
  const {
    removeRunWorkspaceLayoutsForRuns,
    runWorkspaceLayoutsByRunId,
    selectedRunWorkspaceLayout,
    runWorkspaceSecondaryPosition,
    runWorkspaceShowActivity,
    runWorkspaceShowAgents,
    runWorkspaceShowValidation,
    runWorkspaceShowBrowser,
    runWorkspaceShowChat,
    runWorkspaceShowDiff,
    runWorkspaceShowNotes,
    runWorkspaceShowProcesses,
    runWorkspaceShowTerminal,
    runWorkspaceShowPullRequest,
    setRunWorkspaceSecondaryPosition,
    setRunWorkspaceShowActivity,
    setRunWorkspaceShowAgents,
    setRunWorkspaceShowValidation,
    setRunWorkspaceShowBrowser,
    setRunWorkspaceShowChat,
    setRunWorkspaceShowDiff,
    setRunWorkspaceShowNotes,
    setRunWorkspaceShowProcesses,
    setRunWorkspaceShowTerminal,
    setRunWorkspaceShowPullRequest,
    updateRunWorkspaceLayout,
  } = useRunWorkspaceLayouts({
    buildwarden,
    selectedRunId,
    setError,
    enabled: Boolean(selectedRunId) || startupSettled,
  });
  const [appLogDirPath, setAppLogDirPath] = useState("");
  const [appLogDirectorySize, setAppLogDirectorySize] = useState(EMPTY_APP_LOG_DIRECTORY_SIZE);
  const [networkProxySettings, setNetworkProxySettings] = useState<NetworkProxySettingsSnapshot>({
    ...DEFAULT_NETWORK_PROXY_SETTINGS,
    hasPassword: false,
  });
  const projectFolderGitWarning = computeProjectFolderGitWarning(projectFolderGitStatus);
  const preferredRunModelId = snapshot.settings[APP_SETTING_KEYS.lastUsedRunModelId] ?? "";
  const persistedSidebarWidthSetting = snapshot.settings[APP_SETTING_KEYS.sidebarWidth];
  const orchestrationTeam = useMemo(
    () => parseOrchestrationTeamSettings(snapshot.settings[APP_SETTING_KEYS.orchestrationTeam]),
    [snapshot.settings],
  );
  // Without configured roles, delegation uses a default team over the enabled models. It is then
  // available but starts off, so runs only delegate where the user chose a team or switched it on.
  const delegationConfigured = orchestrationTeam.roles.length > 0;
  const delegationAvailable = delegationConfigured || snapshot.models.some((model) => Boolean(model.enabled));

  useEffect(() => {
    setRunDelegationEnabled(delegationConfigured);
  }, [delegationConfigured]);
  const {
    welcomeOpen,
    welcomeStepIndex,
    welcomeStepKey,
    welcomeStepKeys,
    welcomeKnownCompletedCheckIds,
    welcomeSkippedCheckIds,
    welcomeProviderModelsOpenPanel,
    setWelcomeProviderModelsOpenPanel,
    handleWelcomeNext,
    handleWelcomeBack,
    handleWelcomeSkipCheck,
    handleWelcomeFinish,
  } = useWelcomeFlow({ buildwarden, snapshot, snapshotLoaded, disabled: !buildwarden.capabilities.settings });
  const shouldCheckProjectFolderGitStatus = settingsOpen || (welcomeOpen && welcomeStepKey === "project");
  const selectedProviderAccount = snapshot.providerAccounts.find((provider) => provider.id === selectedProviderId) ?? null;
  const openAiPresetsGroupedForSelectedProvider = useMemo(() => {
    if (!selectedProviderAccount) {
      return emptyModelPresetsByGroup();
    }
    const family =
      selectedProviderAccount.providerType === "ai-sdk"
        ? getAiSdkProviderFamilyFromConfigJson(selectedProviderAccount.configJson)
        : undefined;
    return getModelPresetsByGroupForProvider(selectedProviderAccount.providerType, family);
  }, [selectedProviderAccount]);
  const [snapshotResponseOrder] = useState(createResponseOrderGate);
  const loadSnapshot = useCallback(async () => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable. Restart the app with `pnpm dev`.");
      setSnapshotLoaded(true);
      return;
    }

    const request = snapshotResponseOrder.start();
    const next = await buildwarden.refreshSnapshot();
    if (latestClient.current !== buildwarden) return;
    // A remote host can answer overlapping reloads out of order; a later request's answer is newer.
    if (!snapshotResponseOrder.accept(request)) return;
    const localModels = next.models.filter((entry) => belongsToActiveInstance(entry.id));
    const localProviders = next.providerAccounts.filter((entry) => belongsToActiveInstance(entry.id));
    // Keep unchanged projects, runs and lists, so a refresh re-renders only what changed;
    // skip the full tree walk on the initial load against EMPTY_SNAPSHOT.
    setSnapshot((current) => (current === EMPTY_SNAPSHOT ? next : replaceEqualDeep(current, next)));
    setSnapshotLoaded(true);
    setSnapshotLoadedSuccessfully(true);
    setRunProjectId((current) =>
      current && next.projects.some((entry) => entry.project.id === current)
        ? current
        : next.selectedProjectId || next.projects[0]?.project.id || "",
    );
    setSelectedProviderId((current) =>
      current && localProviders.some((entry) => entry.id === current)
        ? current
        : localProviders[0]?.id || "",
    );
    setRunModelId((current) => {
      if (current && localModels.some((entry) => entry.id === current)) {
        return current;
      }
      const preferred = next.settings[APP_SETTING_KEYS.lastUsedRunModelId];
      if (preferred && localModels.some((entry) => entry.id === preferred)) {
        return preferred;
      }
      return localModels[0]?.id || "";
    });
    setSelectedRunId((current) => {
      if (current === null) {
        return null;
      }
      if (current && snapshotContainsRunId(next.projects, current)) {
        return current;
      }
      return next.selectedRunId || next.projects[0]?.recentRuns[0]?.id || null;
    });
  }, [buildwarden, belongsToActiveInstance, latestClient, snapshotResponseOrder]);

  const checkStartupDataRetention = useCallback(async () => {
    if (buildwarden.capabilities.platform !== "electron" || snapshot.settings[APP_SETTING_KEYS.dataRetentionCleanupEnabled] !== "true") {
      setStartupDataRetentionState({ status: "ready" });
      return;
    }
    const dayCount = parseDataRetentionCleanupDaysSetting(snapshot.settings[APP_SETTING_KEYS.dataRetentionCleanupDays]);
    setStartupDataRetentionState({ status: "checking" });
    try {
      const impact = await buildwarden.getDataRetentionCleanupImpact(dayCount);
      const totalCount = impact.runCount + impact.chatCount + impact.projectLabThreadCount + impact.projectLoopCount;
      setStartupDataRetentionState(totalCount > 0 ? { status: "review", impact } : { status: "ready" });
    } catch (caught) {
      setStartupDataRetentionState({
        status: "error",
        phase: "checking",
        message: caught instanceof Error ? caught.message : "Could not inspect old saved data.",
      });
    }
  }, [buildwarden, snapshot.settings]);

  const checkStartupAutomations = useCallback(async () => {
    if (buildwarden.capabilities.platform !== "electron") {
      setStartupAutomationState({ status: "ready" });
      return;
    }
    setStartupAutomationState({ status: "checking" });
    try {
      const result = await buildwarden.getStartupAutomationCatchUp();
      const items = Array.isArray(result) ? result : [];
      if (items.length === 0) {
        setStartupAutomationState({ status: "ready" });
        // Release the automation scheduler in the background without holding up the UI.
        void buildwarden.resolveStartupAutomationCatchUp([]).catch((caught) => {
          setStartupAutomationState({ status: "error", message: caught instanceof Error ? caught.message : "Could not release startup automation scheduler." });
        });
      } else {
        setStartupAutomationState({ status: "review", items });
      }
    } catch (caught) {
      setStartupAutomationState({ status: "error", message: caught instanceof Error ? caught.message : "Could not inspect missed automations." });
    }
  }, [buildwarden]);

  const loadAppPaths = useCallback(async () => {
    if (!buildwarden) {
      return;
    }

    try {
      const paths = await buildwarden.getAppPaths();
      setAppLogDirPath(paths.logDirPath);
      setAppLogDirectorySize(paths.logDirectorySize);
    } catch {
      setAppLogDirPath("");
      setAppLogDirectorySize(EMPTY_APP_LOG_DIRECTORY_SIZE);
    }
  }, [buildwarden]);

  /**
   * Streaming runs emit bursts of events; refreshing the full snapshot for each
   * one wastes IPC and re-renders. Coalesce to at most one refresh per delay
   * (300ms by default); a shorter request moves a pending refresh earlier.
   */
  const snapshotRefreshTimerRef = useRef<number | null>(null);
  const snapshotRefreshDueAtRef = useRef(0);
  // A refresh scheduled before a client switch still fires afterwards and must reload from the new client.
  const loadSnapshotRef = useLatestRef(loadSnapshot);
  const scheduleSnapshotRefresh = useCallback((delayMs = SNAPSHOT_REFRESH_DELAY_MS) => {
    const dueAt = Date.now() + delayMs;
    if (snapshotRefreshTimerRef.current !== null) {
      if (snapshotRefreshDueAtRef.current <= dueAt) {
        return;
      }
      window.clearTimeout(snapshotRefreshTimerRef.current);
    }
    snapshotRefreshDueAtRef.current = dueAt;
    snapshotRefreshTimerRef.current = window.setTimeout(() => {
      snapshotRefreshTimerRef.current = null;
      loadSnapshotRef.current().catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : "Unexpected error");
      });
    }, delayMs);
  }, [loadSnapshotRef]);

  const {
    detail: chatDetail,
    error: chatDetailError,
    refresh: refreshChatDetail,
    seed: seedChatDetail,
    forget: forgetChatDetails,
    loadEarlier: loadEarlierChatHistory,
  } = useChatDetail(buildwarden, selectedChat?.id ?? null, (event) => {
    if (readRunTokenUsage(event.metadata?.usageTotals)) {
      scheduleSnapshotRefresh(USAGE_SNAPSHOT_REFRESH_DELAY_MS);
    }
    if (event.chat) {
      setSnapshot((current) => applyLiveChatToSnapshot(current, event.chat!));
    } else if (!event.step || isTerminalChatEvent(event)) {
      scheduleSnapshotRefresh();
    }
  });

  useEffect(
    () => () => {
      if (snapshotRefreshTimerRef.current !== null) {
        window.clearTimeout(snapshotRefreshTimerRef.current);
        snapshotRefreshTimerRef.current = null;
      }
    },
    [],
  );

  /**
   * Loop availability (Git remote + saved forge token + local-provider models) gates the
   * Loops entry in the sidebar. Keyed on project ids and the active tab so it refreshes
   * after e.g. saving a hosting token in PR Review, without re-running on every
   * streaming snapshot refresh.
   */
  const snapshotProjectsRef = useLatestRef(snapshot.projects);
  const loopAvailabilityGenRef = useRef<Record<string, number>>({});
  const refreshProjectLoopAvailability = useCallback(
    async (projectId: string, isDisposed?: () => boolean) => {
      if (!buildwarden) {
        return;
      }
      const generation = (loopAvailabilityGenRef.current[projectId] ?? 0) + 1;
      loopAvailabilityGenRef.current[projectId] = generation;
      try {
        const availability = await buildwarden.getProjectLoopAvailability(projectId);
        if (isDisposed?.() || loopAvailabilityGenRef.current[projectId] !== generation) {
          return;
        }
        setLoopAvailabilityByProjectId((current) => ({
          ...current,
          [projectId]: availability,
        }));
      } catch {
        /* project without resolvable remote: leave it unavailable */
      }
    },
    [buildwarden],
  );
  const activeLoopProject = useMemo(() => {
    const active = snapshot.projects.find((entry) => entry.project.id === runProjectId) ?? snapshot.projects[0];
    return active?.project.kind === "git" ? active.project.id : null;
  }, [runProjectId, snapshot.projects]);
  const gitProjectIdsKey = useMemo(
    () => snapshot.projects.filter((entry) => entry.project.kind === "git").map((entry) => entry.project.id).join("|"),
    [snapshot.projects],
  );
  useEffect(() => {
    const gitProjectIds = new Set(gitProjectIdsKey ? gitProjectIdsKey.split("|") : []);
    setLoopAvailabilityByProjectId((current) => {
      let pruned = false;
      const next: Record<string, ProjectLoopAvailability> = {};
      for (const [projectId, availability] of Object.entries(current)) {
        if (gitProjectIds.has(projectId)) {
          next[projectId] = availability;
        } else {
          pruned = true;
        }
      }
      return pruned ? next : current;
    });
  }, [gitProjectIdsKey]);
  useEffect(() => {
    const projectSurfaceActive = !landingSelected && !chatsSelected && !allRunsSelected && !bookmarksSelected && !settingsOpen;
    if (!buildwarden || !activeLoopProject || (!startupSettled && !projectSurfaceActive)) {
      return;
    }
    let disposed = false;
    void refreshProjectLoopAvailability(activeLoopProject, () => disposed);
    return () => {
      disposed = true;
    };
  }, [activeLoopProject, allRunsSelected, bookmarksSelected, buildwarden, chatsSelected, landingSelected, refreshProjectLoopAvailability, settingsOpen, startupSettled]);

  const previousProjectPageTabRef = useRef<ProjectPageTab>(projectPageTab);
  useEffect(() => {
    const previousTab = previousProjectPageTabRef.current;
    previousProjectPageTabRef.current = projectPageTab;
    if (!buildwarden || (projectPageTab !== "loops" && projectPageTab !== "reviews" && previousTab !== "settings")) {
      return;
    }
    const activeProject =
      snapshotProjectsRef.current.find((entry) => entry.project.id === runProjectId) ?? snapshotProjectsRef.current[0];
    if (!activeProject || activeProject.project.kind !== "git") {
      return;
    }
    let disposed = false;
    void refreshProjectLoopAvailability(activeProject.project.id, () => disposed);
    return () => {
      disposed = true;
    };
  }, [buildwarden, projectPageTab, refreshProjectLoopAvailability, runProjectId, snapshotProjectsRef]);

  const loopEnabledProjectIds = useMemo(
    () =>
      new Set(
        Object.entries(loopAvailabilityByProjectId)
          .filter(([, availability]) => availability.hasToken)
          .map(([projectId]) => projectId),
      ),
    [loopAvailabilityByProjectId],
  );

  useEffect(() => {
    const nextWidth = parseSidebarWidthSetting(persistedSidebarWidthSetting);
    if (nextWidth == null) {
      return;
    }
    setSidebarWidth((current) => (current === nextWidth ? current : nextWidth));
  }, [persistedSidebarWidthSetting]);

  useEffect(() => {
    setWelcomeOpenAiPresetUserChoseCustom(false);
  }, [selectedProviderId]);

  useEffect(() => {
    if (!selectedProviderAccount) return;
    const family =
      selectedProviderAccount.providerType === "ai-sdk"
        ? getAiSdkProviderFamilyFromConfigJson(selectedProviderAccount.configJson)
        : undefined;
    const list = getModelPresetsForProvider(selectedProviderAccount.providerType, family);
    if (list.length === 0) return;
    const stillValid = list.some(
      (preset) => preset.modelId === modelId.trim() && preset.displayName === modelDisplayName.trim(),
    );
    if (!stillValid) {
      const first = list[0]!;
      setModelId(first.modelId);
      setModelDisplayName(first.displayName);
    }
    // intentionally omit modelId / modelDisplayName: revalidate only when the selected connection changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProviderId, selectedProviderAccount?.id, selectedProviderAccount?.configJson, selectedProviderAccount?.providerType]);

  useEffect(() => {
    if (!activeInstanceId) return;
    setApiKey(""); setProjectPath(""); setProjectName("");
    setProviderBaseUrl(""); setProviderConfigJson("{}"); setProviderLabel("AI SDK");
    setCodexBinaryPath(""); setCodexHomePath(""); setClaudeBinaryPath(""); setClaudeLaunchArgs(""); setClaudeAutoCompactWindow("");
    setCursorBinaryPath(""); setCursorApiEndpoint(""); setAcpCommand(""); setAcpEnv("");
  }, [activeInstanceId]);

  const loadDetectedCodexInstallation = useCallback(async () => {
    if (!buildwarden) {
      return;
    }
    const detected = await buildwarden.getDetectedCodexInstallation();
    if (latestClient.current !== buildwarden) return;
    setDetectedCodexBinaryPath(detected.binaryPath);
  }, [buildwarden, latestClient]);

  const loadDetectedClaudeInstallation = useCallback(async () => {
    if (!buildwarden) {
      return;
    }
    const detected = await buildwarden.getDetectedClaudeInstallation();
    if (latestClient.current !== buildwarden) return;
    setDetectedClaudeBinaryPath(detected.binaryPath);
  }, [buildwarden, latestClient]);

  const loadDetectedCursorInstallation = useCallback(async () => {
    if (!buildwarden) {
      return;
    }
    const detected = await buildwarden.getDetectedCursorInstallation();
    if (latestClient.current !== buildwarden) return;
    setDetectedCursorBinaryPath(detected.binaryPath);
    setDetectedCursorMessage(detected.message ?? null);
  }, [buildwarden, latestClient]);

  const loadNetworkProxySettings = useCallback(async () => {
    if (!buildwarden) {
      return;
    }
    const next = await buildwarden.getNetworkProxySettings();
    if (latestClient.current !== buildwarden) return;
    setNetworkProxySettings((current) =>
      current.enabled === next.enabled
      && current.protocol === next.protocol
      && current.host === next.host
      && current.port === next.port
      && current.username === next.username
      && current.hasPassword === next.hasPassword
        ? current
        : next,
    );
  }, [buildwarden, latestClient]);

  useEffect(() => {
    const validSet = new Set(activeModels.map((m) => m.id));
    setRunWorktreeModelIds((prev) => {
      if (runWorkspaceType === "local") {
        if (runModelId && validSet.has(runModelId)) {
          return [runModelId];
        }
        const fb = activeModels[0]?.id;
        return fb ? [fb] : [];
      }
      const next = prev.filter((id) => validSet.has(id));
      if (next.length > 0) {
        return next;
      }
      let fallback = activeModels[0]?.id;
      if (runModelId && validSet.has(runModelId)) {
        fallback = runModelId;
      } else if (preferredRunModelId && validSet.has(preferredRunModelId)) {
        fallback = preferredRunModelId;
      }
      return fallback ? [fallback] : [];
    });
  }, [preferredRunModelId, activeModels, runModelId, runWorkspaceType]);

  const handleRunWorktreeModelIdsChange = useCallback((ids: string[]) => {
    setRunWorktreeModelIds(ids);
    setRunModelId(ids[0] ?? "");
  }, []);

  const persistLastUsedRunModelId = useCallback(
    async (modelId: string) => {
      if (!buildwarden || !modelId.trim()) {
        return;
      }
      await buildwarden.setAppSetting(APP_SETTING_KEYS.lastUsedRunModelId, modelId);
    },
    [buildwarden],
  );

  const handleRunModelChange = useCallback(
    (modelId: string) => {
      setRunModelId(modelId);
      void persistLastUsedRunModelId(modelId).catch((caught) => {
        setError(caught instanceof Error ? caught.message : "Could not save default run model.");
      });
    },
    [persistLastUsedRunModelId],
  );

  const handleRunWorktreeModelIdsChangeAndPersist = useCallback(
    (ids: string[]) => {
      handleRunWorktreeModelIdsChange(ids);
      if (ids[0]) {
        void persistLastUsedRunModelId(ids[0]).catch((caught) => {
          setError(caught instanceof Error ? caught.message : "Could not save default run model.");
        });
      }
    },
    [handleRunWorktreeModelIdsChange, persistLastUsedRunModelId],
  );

  const clearDiffRefreshTimer = useCallback((runId?: string) => {
    if (runId) {
      const timer = diffRefreshTimersRef.current[runId];
      if (timer != null) {
        clearTimeout(timer);
        delete diffRefreshTimersRef.current[runId];
      }
      return;
    }

    for (const timer of Object.values(diffRefreshTimersRef.current)) {
      if (timer != null) {
        clearTimeout(timer);
      }
    }
    diffRefreshTimersRef.current = {};
  }, []);

  const replaceRunDetailForRun = useCallback((runId: string, detail: RunDetail) => {
    setRunDetailsById((current) => {
      if (current[runId] === detail) {
        return current;
      }
      return { ...current, [runId]: detail };
    });
    if (selectedRunIdRef.current === runId) {
      setRunDetail(detail);
    }
  }, [selectedRunIdRef]);

  const mergeRunDetailForRun = useCallback((runId: string, merger: (detail: RunDetail) => RunDetail) => {
    // The selected detail is usually the same object in both slots. Merge it once, so both slots
    // keep sharing one object and the sync effect below does not cause a second render per event.
    const merged = new WeakMap<RunDetail, RunDetail>();
    const merge = (detail: RunDetail): RunDetail => {
      let next = merged.get(detail);
      if (!next) {
        next = merger(detail);
        merged.set(detail, next);
      }
      return next;
    };
    setRunDetailsById((current) => {
      const previous = current[runId];
      if (!previous) {
        return current;
      }
      return { ...current, [runId]: merge(previous) };
    });
    setRunDetail((current) => (current?.run.id === runId ? merge(current) : current));
  }, []);

  // Forge events patch the open detail without reloading it, so a detail load
  // in flight across an event may carry the older summary. Count events per run
  // and keep the latest summary for loads that started before it.
  const forgeRequestEventsRef = useRef<Record<string, RecordedForgeEvents>>({});
  const liveRunEventsRef = useRef<Record<string, RecordedRunEvents>>({});
  const keepForgeRequestEventsSince = useCallback((runId: string, countAtStart: number, detail: RunDetail): RunDetail =>
    replayForgeEventsSince(detail, forgeRequestEventsRef.current[runId], countAtStart), []);

  const loadRunDetailForRun = useCallback(
    async (runId: string, options?: { waitForDiffSummary?: boolean; skipDiffSummary?: boolean }) => {
      if (!buildwarden) {
        return;
      }

      clearDiffRefreshTimer(runId);
      const loadToken = (runDetailLoadTokenRef.current[runId] ?? 0) + 1;
      runDetailLoadTokenRef.current[runId] = loadToken;
      const summaryGeneration = (diffSummaryLoadGenerationRef.current[runId] ?? 0) + 1;
      diffSummaryLoadGenerationRef.current[runId] = summaryGeneration;
      mergeRunDetailForRun(runId, (previous) => ({ ...previous, diffSummaryPending: true }));
      setRunDetailLoadErrors((current) => {
        if (!(runId in current)) return current;
        const next = { ...current };
        delete next[runId];
        return next;
      });

      const forgeEventCount = forgeRequestEventsRef.current[runId]?.count ?? 0;
      const liveEventRevision = beginLiveRunEventCapture(liveRunEventsRef.current, runId);
      const isRunStillOpen = () => selectedRunIdRef.current === runId || runIdIsOpenInPanes(openRunPanesRef.current, runId);
      let fast: RunDetail;
      try {
        fast = keepForgeRequestEventsSince(
          runId,
          forgeEventCount,
          replayLiveRunEventsSince(
            await buildwarden.getRunDetail(runId),
            liveRunEventsRef.current,
            runId,
            liveEventRevision,
          ),
        );
      } catch (caught) {
        if (runDetailLoadTokenRef.current[runId] === loadToken && isRunStillOpen()) {
          setRunDetailLoadErrors((current) => ({ ...current, [runId]: formatAppErrorMessage(caught, "Could not load this run.") }));
          if (diffSummaryLoadGenerationRef.current[runId] === summaryGeneration) {
            mergeRunDetailForRun(runId, (previous) => ({
              ...previous,
              diffSummary: undefined,
              diffSummaryPending: false,
            }));
          }
        }
        throw caught;
      } finally {
        endLiveRunEventCapture(liveRunEventsRef.current, runId);
      }
      if (runDetailLoadTokenRef.current[runId] !== loadToken || !isRunStillOpen()) {
        return;
      }
      const summaryLoadIsCurrent = diffSummaryLoadGenerationRef.current[runId] === summaryGeneration;
      const previous = runDetailsByIdRef.current[runId];
      replaceRunDetailForRun(runId, {
        ...fast,
        // The host never sends which files a capped patch left out; they belong to the kept patch.
        diff: previous?.diff ?? "",
        diffOmittedFiles: previous?.diffOmittedFiles,
        diffRevision: previous?.diff ? null : undefined,
        diffLoaded: false,
        diffPending: false,
        diffSummary: previous?.diffSummary,
        diffSummaryPending: summaryLoadIsCurrent ? true : (previous?.diffSummaryPending ?? false),
        worktreeUnavailable: summaryLoadIsCurrent ? false : (previous?.worktreeUnavailable ?? false),
      });
      if (!summaryLoadIsCurrent || options?.skipDiffSummary) return;

      const refreshSummary = async () => {
        if (!isRunStillOpen()) return;
        try {
          const summaryResult = await buildwarden.getRunWorktreeDiffSummary(runId);
          if (diffSummaryLoadGenerationRef.current[runId] !== summaryGeneration) return;
          if (runDetailLoadTokenRef.current[runId] !== loadToken || !isRunStillOpen()) return;
          mergeRunDetailForRun(runId, (previous) => ({
            ...previous,
            diffSummary: summaryResult.summary,
            diffSummaryPending: false,
            worktreeUnavailable: summaryResult.worktreeUnavailable,
          }));
        } catch {
          if (diffSummaryLoadGenerationRef.current[runId] !== summaryGeneration) return;
          if (runDetailLoadTokenRef.current[runId] !== loadToken || !isRunStillOpen()) return;
          mergeRunDetailForRun(runId, (previous) => ({ ...previous, diffSummary: undefined, diffSummaryPending: false }));
        }
      };
      const summaryRefresh = refreshSummary();
      if (options?.waitForDiffSummary !== false) await summaryRefresh;
    },
    [buildwarden, clearDiffRefreshTimer, keepForgeRequestEventsSince, mergeRunDetailForRun, openRunPanesRef, replaceRunDetailForRun, runDetailsByIdRef, selectedRunIdRef],
  );

  const loadRunDetail = useCallback(
    async (runId: string | null | undefined, options?: { waitForDiffSummary?: boolean; skipDiffSummary?: boolean }) => {
      if (!runId) {
        setRunDetail(null);
        return;
      }
      await loadRunDetailForRun(runId, options);
    },
    [loadRunDetailForRun],
  );

  const loadEarlierRunHistory = useCallback(async (runId: string) => {
    if (!buildwarden) return;
    const detail = runDetailsByIdRef.current[runId];
    const page = detail?.historyPage;
    if (!page?.hasMore || !page.beforeCursor) return;
    const request = { beforeCursor: page.beforeCursor, snapshotRevision: page.snapshotRevision };
    const result = await buildwarden.getEarlierRunHistory(runId, request);
    const current = runDetailsByIdRef.current[runId];
    if (!current || current.historyPage?.beforeCursor !== request.beforeCursor ||
      current.historyPage.snapshotRevision !== request.snapshotRevision) return;
    if (result.stale) {
      await loadRunDetailForRun(runId);
      return;
    }
    mergeRunDetailForRun(runId, (previous) => ({
      ...previous,
      steps: mergeOrderedRecords(previous.steps, result.steps),
      historyPage: result.page,
    }));
  }, [buildwarden, loadRunDetailForRun, mergeRunDetailForRun, runDetailsByIdRef]);

  const loadDiffSummaryForOpenRun = useCallback(
    async (eventRunId: string) => {
      const shouldLoadDiff =
        selectedRunIdRef.current === eventRunId || runIdIsOpenInPanes(openRunPanesRef.current, eventRunId);
      if (!buildwarden || !shouldLoadDiff) {
        return;
      }
      const generation = (diffSummaryLoadGenerationRef.current[eventRunId] ?? 0) + 1;
      diffSummaryLoadGenerationRef.current[eventRunId] = generation;
      mergeRunDetailForRun(eventRunId, (previous) => ({ ...previous, diffSummaryPending: true }));
      let result;
      try {
        result = await buildwarden.getRunWorktreeDiffSummary(eventRunId);
      } catch {
        if (diffSummaryLoadGenerationRef.current[eventRunId] !== generation) return;
        mergeRunDetailForRun(eventRunId, (previous) => ({ ...previous, diffSummary: undefined, diffSummaryPending: false }));
        return;
      }
      if (diffSummaryLoadGenerationRef.current[eventRunId] !== generation) return;
      const stillShouldApply =
        selectedRunIdRef.current === eventRunId || runIdIsOpenInPanes(openRunPanesRef.current, eventRunId);
      if (!stillShouldApply) {
        return;
      }
      mergeRunDetailForRun(eventRunId, (prev) => ({
        ...prev,
        diffSummary: result.summary,
        diffSummaryPending: false,
        worktreeUnavailable: result.worktreeUnavailable,
      }));
    },
    [buildwarden, mergeRunDetailForRun, openRunPanesRef, selectedRunIdRef],
  );

  const loadDiffForOpenRun = useCallback(
    async (eventRunId: string) => {
      if (!buildwarden) return;
      const existing = diffLoadPromisesRef.current[eventRunId];
      if (existing) return existing;
      const generation = diffLoadGenerationRef.current[eventRunId] ?? 0;
      const request = loadRunDiff(buildwarden, eventRunId, (patch) => {
        if ((diffLoadGenerationRef.current[eventRunId] ?? 0) !== generation) return;
        mergeRunDetailForRun(eventRunId, (previous) => ({ ...previous, ...patch }));
      })
        .finally(() => {
          delete diffLoadPromisesRef.current[eventRunId];
          if ((diffLoadGenerationRef.current[eventRunId] ?? 0) !== generation) {
            mergeRunDetailForRun(eventRunId, (previous) => ({ ...previous, diffPending: false }));
          }
        });
      diffLoadPromisesRef.current[eventRunId] = request;
      return request;
    },
    [buildwarden, mergeRunDetailForRun],
  );

  const refreshOpenRunDetailForEvent = useCallback(
    async (eventRunId: string, options?: { refreshDiff?: boolean }) => {
      const shouldRefresh =
        selectedRunIdRef.current === eventRunId || runIdIsOpenInPanes(openRunPanesRef.current, eventRunId);
      if (!buildwarden || !shouldRefresh) {
        return;
      }

      const detailLoadToken = runDetailLoadTokenRef.current[eventRunId];
      const summaryGeneration = options?.refreshDiff
        ? (diffSummaryLoadGenerationRef.current[eventRunId] ?? 0) + 1
        : undefined;
      if (summaryGeneration !== undefined) {
        diffSummaryLoadGenerationRef.current[eventRunId] = summaryGeneration;
        mergeRunDetailForRun(eventRunId, (previous) => ({ ...previous, diffSummaryPending: true }));
      }

      const forgeEventCount = forgeRequestEventsRef.current[eventRunId]?.count ?? 0;
      const liveEventRevision = beginLiveRunEventCapture(liveRunEventsRef.current, eventRunId);
      let fast: RunDetail;
      try {
        fast = keepForgeRequestEventsSince(
          eventRunId,
          forgeEventCount,
          replayLiveRunEventsSince(
            await buildwarden.getRunDetail(eventRunId),
            liveRunEventsRef.current,
            eventRunId,
            liveEventRevision,
          ),
        );
      } catch (caught) {
        if (
          summaryGeneration !== undefined
          && diffSummaryLoadGenerationRef.current[eventRunId] === summaryGeneration
        ) {
          mergeRunDetailForRun(eventRunId, (previous) => ({
            ...previous,
            diffSummary: undefined,
            diffSummaryPending: false,
          }));
        }
        throw caught;
      } finally {
        endLiveRunEventCapture(liveRunEventsRef.current, eventRunId);
      }
      if (runDetailLoadTokenRef.current[eventRunId] !== detailLoadToken) return;
      const stillOpen =
        selectedRunIdRef.current === eventRunId || runIdIsOpenInPanes(openRunPanesRef.current, eventRunId);
      if (!stillOpen) {
        if (
          summaryGeneration !== undefined
          && diffSummaryLoadGenerationRef.current[eventRunId] === summaryGeneration
        ) {
          mergeRunDetailForRun(eventRunId, (previous) => ({
            ...previous,
            diffSummary: undefined,
            diffSummaryPending: false,
          }));
        }
        return;
      }

      const previous = runDetailsByIdRef.current[eventRunId];
      const mergedHistory = mergeRefreshedHistoryPage(previous, fast);
      const summaryRefreshIsCurrent = summaryGeneration !== undefined
        && diffSummaryLoadGenerationRef.current[eventRunId] === summaryGeneration;
      if (options?.refreshDiff) {
        diffLoadGenerationRef.current[eventRunId] = (diffLoadGenerationRef.current[eventRunId] ?? 0) + 1;
      }
      replaceRunDetailForRun(eventRunId, {
        ...fast,
        steps: mergedHistory.steps,
        historyPage: mergedHistory.historyPage,
        // Retain the visible patch while its replacement loads, including expansion state and the
        // files it left out, which only the client knows.
        diff: previous?.diff ?? "",
        diffOmittedFiles: previous?.diffOmittedFiles,
        diffRevision: options?.refreshDiff ? null : previous?.diffRevision,
        diffLoaded: options?.refreshDiff ? false : (previous?.diffLoaded ?? false),
        diffLoadError: previous?.diffLoadError,
        worktreeUnavailable: previous?.worktreeUnavailable ?? false,
        diffPending: options?.refreshDiff ? Boolean(diffLoadPromisesRef.current[eventRunId]) : (previous?.diffPending ?? false),
        diffSummary: previous?.diffSummary,
        diffSummaryPending: options?.refreshDiff && summaryRefreshIsCurrent
          ? true
          : (previous?.diffSummaryPending ?? false),
      });

      if (options?.refreshDiff && summaryRefreshIsCurrent) {
        clearDiffRefreshTimer(eventRunId);
        diffRefreshTimersRef.current[eventRunId] = setTimeout(() => {
          delete diffRefreshTimersRef.current[eventRunId];
          void loadDiffSummaryForOpenRun(eventRunId);
        }, 500);
      }
    },
    [buildwarden, clearDiffRefreshTimer, keepForgeRequestEventsSince, loadDiffSummaryForOpenRun, mergeRunDetailForRun, openRunPanesRef, replaceRunDetailForRun, runDetailsByIdRef, selectedRunIdRef],
  );

  /**
   * Refetching the full run detail (entire step history) for every streaming
   * event is O(n²) over a run's lifetime. Trail-throttle per run and flush
   * immediately on terminal events so the final state is never delayed.
   */
  const runDetailRefreshTimersRef = useRef<Partial<Record<string, number>>>({});
  const runDetailDiffRefreshRequestedRef = useRef<Partial<Record<string, boolean>>>({});
  const refreshRunDetailForActiveRunEvent = useCallback(
    async (eventRunId: string, options?: { immediate?: boolean; refreshDiff?: boolean }) => {
      if (options?.refreshDiff) runDetailDiffRefreshRequestedRef.current[eventRunId] = true;
      if (options?.immediate) {
        const pending = runDetailRefreshTimersRef.current[eventRunId];
        if (pending !== undefined) {
          window.clearTimeout(pending);
          delete runDetailRefreshTimersRef.current[eventRunId];
        }
        const refreshDiff = runDetailDiffRefreshRequestedRef.current[eventRunId] === true;
        delete runDetailDiffRefreshRequestedRef.current[eventRunId];
        await refreshOpenRunDetailForEvent(eventRunId, { refreshDiff });
        return;
      }
      if (runDetailRefreshTimersRef.current[eventRunId] !== undefined) {
        return;
      }
      runDetailRefreshTimersRef.current[eventRunId] = window.setTimeout(() => {
        delete runDetailRefreshTimersRef.current[eventRunId];
        const refreshDiff = runDetailDiffRefreshRequestedRef.current[eventRunId] === true;
        delete runDetailDiffRefreshRequestedRef.current[eventRunId];
        void refreshOpenRunDetailForEvent(eventRunId, { refreshDiff });
      }, 400);
    },
    [refreshOpenRunDetailForEvent],
  );
  const {
    enqueue: enqueueShellApproval,
    queuedCount: queuedShellApprovalCount,
    queue: shellApprovalQueue,
    removeByRequestId: removeShellApprovalByRequestId,
    removeByRunId: removeShellApprovalsByRunId,
    submitDecision: submitShellApprovalDecision,
    submittingIds: submittingShellApprovalIds,
    visible: visibleShellApprovals,
    visibleStartedAtById: visibleShellApprovalStartedAtById,
  } = useShellApprovalQueue({ buildwarden, loadRunDetailForRun, loadSnapshot, selectedRunId, setError });

  const purgeDeletedRunState = useCallback((runIds: readonly string[]) => {
    if (runIds.length === 0) return;
    const deletedIds = new Set(runIds);
    const omitDeleted = <T,>(current: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(current).filter(([runId]) => !deletedIds.has(runId)));

    for (const runId of deletedIds) {
      delete diffSummaryLoadGenerationRef.current[runId];
      delete diffLoadGenerationRef.current[runId];
      delete runDetailLoadTokenRef.current[runId];
      delete forgeRequestEventsRef.current[runId];
      delete liveRunEventsRef.current[runId];
      delete runForgeViewRefreshedAtRef.current[runId];
      runSidePanelMemoryRef.current.delete(runId);
      clearDiffRefreshTimer(runId);
      const refreshTimer = runDetailRefreshTimersRef.current[runId];
      if (refreshTimer !== undefined) {
        window.clearTimeout(refreshTimer);
        delete runDetailRefreshTimersRef.current[runId];
      }
      removeShellApprovalsByRunId(runId);
      recentRunDetailsRef.current.delete(runId);
    }
    setRunDetailsById(omitDeleted);
    setRunDetailLoadErrors(omitDeleted);
    setRunLiveUsageById(omitDeleted);
    setRunBrowserSessions(omitDeleted);
    setRunTerminalOpenLinksInApp(omitDeleted);
    setOpenRunPanes((current) => removeRunIdsFromOpenPanes(current, deletedIds));
    removeRunWorkspaceLayoutsForRuns(runIds.slice());
    if (typeof selectedRunIdRef.current === "string" && deletedIds.has(selectedRunIdRef.current)) {
      selectedRunIdRef.current = null;
      setSelectedRunId(null);
      setRunDetail(null);
    }
  }, [clearDiffRefreshTimer, removeRunWorkspaceLayoutsForRuns, removeShellApprovalsByRunId, selectedRunIdRef]);

  const confirmStartupDataRetentionCleanup = useCallback(async () => {
    if (startupDataRetentionState.status !== "review") return;
    const impact = startupDataRetentionState.impact;
    setStartupDataRetentionState({ status: "deleting", impact });
    try {
      const deleted = await buildwarden.deleteDataRetentionCandidates(impact.dayCount, impact.cutoffAt);
      purgeDeletedRunState(deleted.runIds);
      await loadSnapshot();
      setStartupDataRetentionState({ status: "ready" });
    } catch (caught) {
      await loadSnapshot().catch(() => undefined);
      setStartupDataRetentionState({
        status: "error",
        phase: "deleting",
        message: caught instanceof Error ? caught.message : "Could not delete all selected old data.",
      });
    }
  }, [buildwarden, loadSnapshot, purgeDeletedRunState, startupDataRetentionState]);

  const resolveStartupAutomations = useCallback(async (start: boolean) => {
    if (startupAutomationState.status !== "review" && startupAutomationState.status !== "error") return;
    const items = startupAutomationState.status === "review" ? startupAutomationState.items : [];
    setStartupAutomationState({ status: "starting", items });
    try {
      await buildwarden.resolveStartupAutomationCatchUp(start ? items.map((item) => item.automationId) : []);
      // A retry can consume due occurrences even when the first check returned no list.
      await loadSnapshot();
      setStartupAutomationState({ status: "ready" });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "Could not resolve missed automations.";
      // The scheduler releases its startup gate even when rereading missed work fails.
      if (startupAutomationState.status === "error" && !start) {
        setStartupAutomationState({ status: "ready" });
        setError(message);
      } else {
        setStartupAutomationState({ status: "error", message });
      }
    }
  }, [buildwarden, loadSnapshot, startupAutomationState]);

  useEffect(
    () => () => {
      for (const timer of Object.values(runDetailRefreshTimersRef.current)) {
        window.clearTimeout(timer);
      }
      runDetailRefreshTimersRef.current = {};
    },
    [],
  );

  useEffect(() => () => clearDiffRefreshTimer(), [clearDiffRefreshTimer]);

  useEffect(() => {
    if (!selectedRunId || typeof selectedRunId !== "string") {
      setRunDetail(null);
      return;
    }

    const cachedDetail = runDetailsById[selectedRunId];
    // Live events merge into both slots already; setting the same object again would still
    // render this component once more per streamed update.
    if (cachedDetail && cachedDetail !== runDetailRef.current) {
      setRunDetail(cachedDetail);
    }
  }, [runDetailRef, runDetailsById, selectedRunId]);

  useEffect(() => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable. Restart the app with `pnpm dev`.");
      return;
    }

    void loadSnapshot().catch((caught) => {
      setError(caught instanceof Error ? caught.message : "Could not load the app snapshot.");
      setSnapshotLoaded(true);
    });

    const unsubscribe = buildwarden.onRunEvent((event) => {
      if (event.metadata?.conversationRewound === true) {
        // A rewind removes records. Replace the history, including any expanded pages.
        const timer = runDetailRefreshTimersRef.current[event.runId];
        if (timer !== undefined) window.clearTimeout(timer);
        delete runDetailRefreshTimersRef.current[event.runId];
        delete runDetailDiffRefreshRequestedRef.current[event.runId];
        diffLoadGenerationRef.current[event.runId] = (diffLoadGenerationRef.current[event.runId] ?? 0) + 1;
        // Invalidate older requests even when a closed run will not be reloaded.
        runDetailLoadTokenRef.current[event.runId] = (runDetailLoadTokenRef.current[event.runId] ?? 0) + 1;
        clearLiveRunEventCapture(liveRunEventsRef.current, event.runId);
        recentRunDetailsRef.current.delete(event.runId);
        scheduleSnapshotRefresh();
        if (selectedRunIdRef.current === event.runId || runIdIsOpenInPanes(openRunPanesRef.current, event.runId)) {
          mergeRunDetailForRun(event.runId, (detail) => ({ ...detail, steps: [], historyPage: undefined }));
          void loadRunDetailForRun(event.runId).catch((caught: unknown) => setError(String(caught)));
        }
        return;
      }
      const approvalRequestId = typeof event.metadata?.approvalRequestId === "string" ? event.metadata.approvalRequestId : null;
      const approvalCommand = typeof event.metadata?.command === "string" ? event.metadata.command : null;
      const usageTotals = readRunTokenUsage(event.metadata?.usageTotals);

      if (usageTotals) {
        setRunLiveUsageById((current) => ({
          ...current,
          [event.runId]: {
            ...(current[event.runId] ?? {}),
            ...usageTotals,
          },
        }));
        // Live run usage is tracked above; only aggregate totals need the snapshot.
        scheduleSnapshotRefresh(USAGE_SNAPSHOT_REFRESH_DELAY_MS);
      }

      if (event.metadata?.shellApprovalRequest === true && approvalRequestId && approvalCommand) {
        const request: ShellApprovalRequestState = {
          runId: event.runId,
          requestId: approvalRequestId,
          command: approvalCommand,
          requestedAt: Date.now(),
          ...(typeof event.metadata.toolApprovalKey === "string" ? { toolApproval: true } : {}),
          ...(event.metadata.approvalOnceOnly === true ? { onceOnly: true } : {}),
        };
        enqueueShellApproval(request);
      }

      if (approvalRequestId && event.metadata?.shellApprovalDecision) {
        removeShellApprovalByRequestId(approvalRequestId);
      }

      if (event.title === "Run cancelled") {
        removeShellApprovalsByRunId(event.runId);
      }

      if (event.run) {
        setSnapshot((current) => applyLiveRunToSnapshot(current, event.run!));
      } else if (!event.step) {
        scheduleSnapshotRefresh();
      }
      if (event.step || event.run || readQueuedFollowUpsFromEvent(event)) {
        recordLiveRunEvent(liveRunEventsRef.current, event);
        mergeRunDetailForRun(event.runId, (detail) => applyLiveRunEventToDetail(detail, event));
      }
      // Queue events carry the whole queue; the merge above already applied it.
      if (readQueuedFollowUpsFromEvent(event)) return;
      if (runEventNeedsDetailRefresh(event)) {
        const terminal = isTerminalRunEvent(event);
        void refreshRunDetailForActiveRunEvent(event.runId, {
          immediate: terminal,
          refreshDiff: event.type === "diff-updated" || terminal,
        });
      }
    });

    const unsubscribeWarning = buildwarden.onAppWarning((warning) => {
      setAppWarning(warning);
    });

    const unsubscribeAutomationStarted = buildwarden.onAutomationStarted((payload) => {
      setAutomationStartedToasts((current) => addAutomationStartedToast(current, payload));
      scheduleSnapshotRefresh();
    });

    const unsubscribeLoopChanged = buildwarden.onProjectLoopChanged(() => {
      scheduleSnapshotRefresh();
    });
    const unsubscribeAutomationWorkflowChanged = buildwarden.onAutomationWorkflowChanged(() => {
      scheduleSnapshotRefresh();
    });
    const unsubscribeOrchestrationChanged = buildwarden.onOrchestrationChanged((payload) => {
      scheduleSnapshotRefresh();
      if (payload.deletedRunIds?.length) {
        purgeDeletedRunState(payload.deletedRunIds);
      } else {
        void refreshRunDetailForActiveRunEvent(payload.coordinatorRunId, { immediate: true });
      }
    });
    const unsubscribeForgeChanged = buildwarden.onRunForgeRequestChanged((payload) => {
      scheduleSnapshotRefresh();
      // Every sync republishes the summary. Patch it in place and reload the full
      // run detail (entire step history) only when the linked request changes.
      const previous = runDetailsByIdRef.current[payload.runId]?.run.forgeRequest ?? null;
      const next = payload.forgeRequest;
      forgeRequestEventsRef.current[payload.runId] = recordForgeEvent(forgeRequestEventsRef.current[payload.runId], payload);
      mergeRunDetailForRun(payload.runId, (detail) => ({
        ...detail,
        run: { ...detail.run, forgeRequest: next, ...(payload.prWatch !== undefined ? { prWatch: payload.prWatch } : {}) },
      }));
      if (previous?.url !== next?.url || previous?.state !== next?.state) {
        void refreshRunDetailForActiveRunEvent(payload.runId, { immediate: true });
      }
    });

    return () => {
      unsubscribe();
      unsubscribeWarning();
      unsubscribeAutomationStarted();
      unsubscribeLoopChanged();
      unsubscribeAutomationWorkflowChanged();
      unsubscribeOrchestrationChanged();
      unsubscribeForgeChanged();
    };
  }, [buildwarden, loadRunDetailForRun, loadSnapshot, mergeRunDetailForRun, enqueueShellApproval, refreshRunDetailForActiveRunEvent, removeShellApprovalByRequestId, removeShellApprovalsByRunId, purgeDeletedRunState, scheduleSnapshotRefresh, runDetailsByIdRef, openRunPanesRef, selectedRunIdRef]);

  useEffect(() => {
    const oldest = automationStartedToasts.at(-1);
    if (!oldest) return;
    const timeoutId = window.setTimeout(() => {
      setAutomationStartedToasts((current) => current.filter((toast) => toast.runId !== oldest.runId));
    }, 8_000);
    return () => window.clearTimeout(timeoutId);
  }, [automationStartedToasts]);

  useEffect(() => {
    if (!snapshotLoaded || startupDataRetentionCheckStartedRef.current) return;
    startupDataRetentionCheckStartedRef.current = true;
    void checkStartupDataRetention();
  }, [checkStartupDataRetention, snapshotLoaded]);

  useEffect(() => {
    if (!snapshotLoaded || startupAutomationCheckStartedRef.current) return;
    startupAutomationCheckStartedRef.current = true;
    void checkStartupAutomations();
  }, [checkStartupAutomations, snapshotLoaded]);

  useEffect(() => {
    if (buildwarden.capabilities.liveEvents) return;
    const refreshRemoteView = () => {
      void loadSnapshot();
      const activeRunId = selectedRunIdRef.current;
      if (typeof activeRunId === "string") {
        void refreshOpenRunDetailForEvent(activeRunId);
      }
    };
    return setVisibleInterval(refreshRemoteView, 3000);
  }, [buildwarden.capabilities.liveEvents, loadSnapshot, refreshOpenRunDetailForEvent, selectedRunIdRef]);

  // Forge changes arrive through onRunForgeRequestChanged, which patches the
  // open run detail, so these refreshes don't reload the run themselves.
  const runForgeViewRefreshedAtRef = useRef<Record<string, number>>({});
  const refreshRunForgeRequestForView = useCallback((runId: string, onOpen = false) => {
    if (document.visibilityState === "hidden") return;
    const now = Date.now();
    if (!onOpen && now - (runForgeViewRefreshedAtRef.current[runId] ?? 0) < RUN_FORGE_VIEW_REFRESH_TTL_MS) return;
    runForgeViewRefreshedAtRef.current[runId] = now;
    void buildwarden.refreshRunForgeRequest(runId, { automatic: true, onOpen }).catch(() => undefined);
  }, [buildwarden]);

  const runWorkspaceSelected = !landingSelected && !allRunsSelected && !bookmarksSelected && !chatsSelected && !settingsOpen;
  useEffect(() => {
    if (!runWorkspaceSelected || typeof selectedRunId !== "string") return;
    refreshRunForgeRequestForView(selectedRunId, true);
  }, [refreshRunForgeRequestForView, runWorkspaceSelected, selectedRunId]);

  useEffect(() => {
    if (!runWorkspaceSelected) return;
    const refreshVisibleForgeRequests = () => {
      const runIds = new Set<string>();
      if (typeof selectedRunIdRef.current === "string") runIds.add(selectedRunIdRef.current);
      for (const entry of getOpenRunPaneEntries(openRunPanesRef.current)) runIds.add(entry.runId);
      for (const runId of runIds) {
        const request = runDetailsByIdRef.current[runId]?.run.forgeRequest;
        if (request?.state === "closed" || request?.state === "merged") continue;
        refreshRunForgeRequestForView(runId);
      }
    };
    window.addEventListener("focus", refreshVisibleForgeRequests);
    document.addEventListener("visibilitychange", refreshVisibleForgeRequests);
    const interval = window.setInterval(refreshVisibleForgeRequests, 60_000);
    return () => {
      window.removeEventListener("focus", refreshVisibleForgeRequests);
      document.removeEventListener("visibilitychange", refreshVisibleForgeRequests);
      window.clearInterval(interval);
    };
  }, [openRunPanesRef, refreshRunForgeRequestForView, runWorkspaceSelected, selectedRunIdRef, runDetailsByIdRef]);

  useEffect(() => {
    if (settingsOpen) {
      void loadAppPaths();
      void loadNetworkProxySettings();
    }
  }, [loadAppPaths, loadNetworkProxySettings, settingsOpen]);

  // Finding the provider CLIs starts processes and searches the disk. Only the provider forms in
  // Settings and in the setup wizard show the result, so it runs when one of them opens, not at launch.
  const providerFormsOpen = settingsOpen || welcomeOpen;
  useEffect(() => {
    if (!providerFormsOpen) {
      return;
    }

    void loadDetectedCodexInstallation();
    void loadDetectedClaudeInstallation();
    void loadDetectedCursorInstallation();
  }, [
    loadDetectedClaudeInstallation,
    loadDetectedCodexInstallation,
    loadDetectedCursorInstallation,
    providerFormsOpen,
  ]);

  useEffect(() => {
    if (providerType === "cursor-agent") {
      void loadDetectedCursorInstallation();
    }
  }, [loadDetectedCursorInstallation, providerType]);

  useEffect(() => {
    if (!buildwarden || !shouldCheckProjectFolderGitStatus) {
      setProjectFolderGitStatus(null);
      return;
    }

    const repoPath = projectPath.trim();
    if (!repoPath) {
      setProjectFolderGitStatus(null);
      return;
    }

    let cancelled = false;
    const timeoutId = window.setTimeout(() => {
      void buildwarden
        .checkProjectFolderGitStatus(repoPath)
        .then((status) => {
          if (!cancelled && status.path === repoPath) {
            setProjectFolderGitStatus(status);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setProjectFolderGitStatus(null);
          }
        });
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [buildwarden, projectPath, shouldCheckProjectFolderGitStatus]);

  useEffect(() => {
    if (!selectedRunId || !runWorkspaceSelected) {
      handledSelectedRunLoadRef.current = null;
      return;
    }
    if (handledSelectedRunLoadRef.current === selectedRunId) {
      handledSelectedRunLoadRef.current = null;
      return;
    }
    void loadRunDetail(selectedRunId).catch(() => undefined);
  }, [loadRunDetail, runWorkspaceSelected, selectedRunId]);

  useEffect(() => {
    if (!selectedRunId || typeof selectedRunId !== "string") {
      return;
    }
    if (runIdIsOpenInPanes(openRunPanes, selectedRunId)) {
      return;
    }
    if (getOpenRunPaneEntries(openRunPanes).length > 0) {
      return;
    }

    setOpenRunPanes({ left: selectedRunId });
    setFocusedRunPane("left");
  }, [openRunPanes, selectedRunId]);

  const selectedProject = useMemo<ProjectSnapshot | null>(() => {
    return snapshot.projects.find((entry) => entry.project.id === runProjectId) ?? snapshot.projects[0] ?? null;
  }, [runProjectId, snapshot.projects]);
  const selectedProjectId = selectedProject?.project.id ?? "";
  const selectedProjectIdRef = useLatestRef(selectedProjectId);
  // Bumped when the window regains focus so Git-derived project state (branches,
  // folder-to-Git detection) picks up changes made outside the app, throttled so rapid
  // focus transitions (Alt-Tab, dialogs, notifications) do not fire repeated Git bursts.
  const [windowFocusToken, setWindowFocusToken] = useState(0);
  const lastWindowFocusBumpRef = useRef(0);
  useEffect(() => {
    let trailingTimer: ReturnType<typeof setTimeout> | null = null;
    const handleWindowFocus = () => {
      const now = Date.now();
      const elapsed = now - lastWindowFocusBumpRef.current;
      if (elapsed >= 5_000) {
        if (trailingTimer !== null) {
          clearTimeout(trailingTimer);
          trailingTimer = null;
        }
        lastWindowFocusBumpRef.current = now;
        setWindowFocusToken((current) => current + 1);
        return;
      }
      if (trailingTimer === null) {
        trailingTimer = setTimeout(() => {
          trailingTimer = null;
          lastWindowFocusBumpRef.current = Date.now();
          setWindowFocusToken((current) => current + 1);
        }, 5_000 - elapsed);
      }
    };
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
      if (trailingTimer !== null) clearTimeout(trailingTimer);
    };
  }, []);
  const {
    availableRunBranches,
    currentProjectBranch,
    currentProjectBranchStatus,
    detachedCheckoutBranch,
    loadProjectBranches,
    projectCheckoutBusy,
    runBaseBranch,
    setDetachedCheckoutBranch,
    setRunBaseBranch,
    submitCheckoutDetachedProjectBranch,
  } = useProjectBranches({
    buildwarden,
    selectedProject,
    setError,
    refreshToken: windowFocusToken,
    enabled: (!landingSelected && !chatsSelected && !allRunsSelected && !bookmarksSelected && !settingsOpen) || startupSettled,
  });
  const {
    changeRunMode,
    changeRunWorkspaceType,
    changeRunReasoningEffort,
    changeRunAnthropicEffort,
    changeRunExecutionMode,
    changeRunYoloMode,
    changeRunVerificationCommands,
    changeRunMaxMinutes,
    changeRunMaxTokens,
    changeRunMcpServers,
    changeRunModel,
    changeRunWorktreeModelIds,
    changeRunModelConfigurations,
  } = useProjectRunDefaults({
    buildwarden,
    snapshotLoaded,
    projectRunDefaultsSetting: snapshot.settings[APP_SETTING_KEYS.projectRunDefaults],
    models: activeModels,
    preferredRunModelId,
    selectedProjectId,
    setRunMode,
    setRunWorkspaceType,
    setRunReasoningEffort,
    setRunAnthropicEffort,
    setRunExecutionMode,
    setRunYoloMode,
    setRunVerificationCommands,
    setRunMaxMinutes,
    setRunMaxTokens,
    setRunMcpServers,
    setRunModelId,
    setRunWorktreeModelIds,
    setRunModelConfigurations,
    onRunModelChange: handleRunModelChange,
    onRunWorktreeModelIdsChange: handleRunWorktreeModelIdsChangeAndPersist,
    onError: setError,
  });

  useEffect(() => {
    if (selectedProject?.project.kind === "folder" && runWorkspaceType !== "copy" && runWorkspaceType !== "local") {
      setRunWorkspaceType("copy");
    }
    if (selectedProject?.project.kind === "git" && runWorkspaceType === "copy") {
      setRunWorkspaceType("worktree");
    }
  }, [runWorkspaceType, selectedProject?.project.kind]);

  // Keyed on a boolean so snapshot refreshes don't tear down and recreate the poll.
  const selectedProjectHasActiveLabThread =
    selectedProject?.labThreads.some(
      (detail) => detail.thread.status === "queued" || detail.thread.status === "running" || detail.thread.status === "reviewing",
    ) ?? false;
  // The host announces every Project Lab change and clients reload the snapshot on it, so the
  // desktop app needs no poll. A remote host may be an older version that stays silent; clients
  // with live events keep a slow poll for it (the others already poll every few seconds).
  const labThreadsNeedPolling = buildwarden.capabilities.platform !== "electron" && buildwarden.capabilities.liveEvents;
  useEffect(() => {
    if (!selectedProjectHasActiveLabThread || !labThreadsNeedPolling) {
      return;
    }
    return setVisibleInterval(() => {
      void loadSnapshot();
    }, LAB_THREAD_FALLBACK_POLL_MS);
  }, [labThreadsNeedPolling, loadSnapshot, selectedProjectHasActiveLabThread]);

  const projectRunStats = useMemo(() => {
    const runs = [...(selectedProject?.runs ?? []), ...(selectedProject?.forLaterRuns ?? [])];
    const inputTokens = selectedProject?.project.cumulativeInputTokens ?? 0;
    const outputTokens = selectedProject?.project.cumulativeOutputTokens ?? 0;
    return {
      total: runs.length,
      active: runs.filter((run) => ["queued", "preparing", "running"].includes(run.status)).length,
      completed: runs.filter((run) => run.status === "completed").length,
      failed: runs.filter((run) => run.status === "failed").length,
      cancelled: runs.filter((run) => run.status === "cancelled").length,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
  }, [selectedProject]);
  const selectedRunTokenUsage = useMemo(
    () => (runDetail ? latestRunTokenUsage(runDetail, runLiveUsageById[runDetail.run.id]) : null),
    [runDetail, runLiveUsageById],
  );

  const autoCheckoutRunBranchOnOpen = snapshot.settings[APP_SETTING_KEYS.autoCheckoutRunBranchOnOpen] !== "false";
  const autoReleaseRunBranchOnLeave = snapshot.settings[APP_SETTING_KEYS.autoReleaseRunBranchOnLeave] !== "false";
  const worktreeStartFromRemoteBase = snapshot.settings[APP_SETTING_KEYS.worktreeStartFromRemoteBase] === "true";
  const dataRetentionCleanupEnabled = snapshot.settings[APP_SETTING_KEYS.dataRetentionCleanupEnabled] === "true";
  const dataRetentionCleanupDays = parseDataRetentionCleanupDaysSetting(snapshot.settings[APP_SETTING_KEYS.dataRetentionCleanupDays]);
  const pastedTextAttachmentThreshold = parsePastedTextAttachmentThresholdSetting(
    snapshot.settings[APP_SETTING_KEYS.pastedTextAttachmentThreshold],
  );
  const consecutiveToolCallCollapseThreshold = parseConsecutiveToolCallCollapseThresholdSetting(
    snapshot.settings[APP_SETTING_KEYS.consecutiveToolCallCollapseThreshold],
  );
  const recentRunDays = parseRecentRunDaysSetting(snapshot.settings[APP_SETTING_KEYS.recentRunDays]);
  const designSchemeSetting = snapshot.settings[APP_SETTING_KEYS.designScheme];
  const uiThemeSetting = snapshot.settings[APP_SETTING_KEYS.uiTheme];
  const darkModeSetting = snapshot.settings[APP_SETTING_KEYS.darkMode];
  const designScheme = useMemo(
    () =>
      parseDesignScheme({
        [APP_SETTING_KEYS.designScheme]: designSchemeSetting,
        [APP_SETTING_KEYS.uiTheme]: uiThemeSetting,
        [APP_SETTING_KEYS.darkMode]: darkModeSetting,
      }),
    [darkModeSetting, designSchemeSetting, uiThemeSetting],
  );
  // A theme may hide the status bar. Its segments then render in place again (run header, composer, sidebar).
  const statusBarVisible = designScheme.customization?.layout?.statusBar !== false;
  // By default the sidebar runs to the bottom edge and the status bar sits beside it, under the page.
  const sidebarFullHeight = designScheme.customization?.layout?.sidebarFullHeight !== false;
  // The design from before agents changed anything, not the one before their latest step.
  const previousDesignSchemeSetting = snapshot.settings[APP_SETTING_KEYS.designSchemeBeforeAgent];
  const previousDesignScheme = useMemo(() => parseDesignSchemeJson(previousDesignSchemeSetting), [previousDesignSchemeSetting]);
  const uiTheme = designScheme.mode;
  // Parsed once per saved value: the Home page compares layouts by identity to drop its unsaved changes.
  const homeLayoutSetting = snapshot.settings[APP_SETTING_KEYS.homeLayout];
  const homeLayout = useMemo(() => parseHomeLayout(homeLayoutSetting), [homeLayoutSetting]);
  const persistedSidebarContrastStrength = parseSidebarContrastStrengthSetting(snapshot.settings[APP_SETTING_KEYS.sidebarContrast]);
  const [sidebarContrastStrength, setSidebarContrastStrength] = useState(persistedSidebarContrastStrength);
  useEffect(() => setSidebarContrastStrength(persistedSidebarContrastStrength), [persistedSidebarContrastStrength]);
  const sidebarRunEntrySize = parseSidebarRunEntrySizeSetting(snapshot.settings[APP_SETTING_KEYS.sidebarRunEntrySize]);
  const sidebarHideActiveRuns = parseSidebarHideActiveRunsSetting(snapshot.settings[APP_SETTING_KEYS.sidebarHideActiveRuns]);
  const sidebarUncategorizedFirst = parseSidebarUncategorizedFirstSetting(snapshot.settings[APP_SETTING_KEYS.sidebarUncategorizedFirst]);
  const sidebarUncategorizedSection = parseSidebarUncategorizedSectionSetting(snapshot.settings[APP_SETTING_KEYS.sidebarUncategorizedSection]);
  const sidebarGroupRunsByProject = parseSidebarGroupRunsByProjectSetting(snapshot.settings[APP_SETTING_KEYS.sidebarGroupRunsByProject]);
  const runTimelineDensity = parseRunTimelineDensitySetting(snapshot.settings[APP_SETTING_KEYS.runTimelineDensity]);
  const updateRunTimelineDensity = useCallback(
    (density: RunTimelineDensity) => {
      if (!buildwarden) {
        return;
      }
      void buildwarden.setAppSetting(APP_SETTING_KEYS.runTimelineDensity, density)
        .then(() => loadSnapshot())
        .catch((caught) => {
          setError(caught instanceof Error ? caught.message : "Could not save run timeline density.");
        });
    },
    [buildwarden, loadSnapshot],
  );
  const selectedRun = useMemo(() => {
    if (runDetail?.run) {
      return runDetail.run;
    }
    if (!selectedRunId || typeof selectedRunId !== "string") {
      return null;
    }
    return findProjectRun(snapshot.projects, selectedRunId)?.run ?? null;
  }, [runDetail?.run, selectedRunId, snapshot.projects]);
  const openRunPaneEntries = useMemo(() => getOpenRunPaneEntries(openRunPanes), [openRunPanes]);
  const openRunPaneCount = openRunPaneEntries.length;
  const isSplitRunView = openRunPaneCount > 1;
  const openRunPaneDetails = useMemo(
    () =>
      openRunPaneEntries.map((entry) => ({
        ...entry,
        detail: runDetailsById[entry.runId] ?? null,
      })),
    [openRunPaneEntries, runDetailsById],
  );
  const providerAccountById = useMemo(
    () => new Map(snapshot.providerAccounts.map((provider) => [provider.id, provider])),
    [snapshot.providerAccounts],
  );
  const configuredModelOptions = useMemo(
    () =>
      snapshot.models
        .filter((model) => model.enabled !== 0)
        .map((model) => {
          const provider = providerAccountById.get(model.providerAccountId) ?? null;
          const providerLabel = provider?.label ?? "Provider";

          const providerType = provider?.providerType ?? "ai-sdk";
          const providerFamily = providerType === "ai-sdk" ? getAiSdkProviderFamilyFromConfigJson(provider?.configJson ?? "{}") : null;
          return {
            id: model.id,
            label: `${model.displayName} - ${providerLabel}`,
            modelId: model.modelId,
            providerType,
            providerFamily,
            executionProfile: buildModelExecutionProfile(providerType, providerFamily, model.modelId, model.configJson),
          };
        }),
    [providerAccountById, snapshot.models],
  );
  const runModelLabel = (modelId: string) => snapshot.models.find((model) => model.id === modelId)?.displayName;
  const modelsByInstanceId = useMemo(() => {
    const grouped = new Map<string, typeof configuredModelOptions>();
    for (const model of configuredModelOptions) {
      const owner = parseScopedId(model.id)?.instanceId;
      if (!owner) continue;
      const list = grouped.get(owner);
      if (list) list.push(model);
      else grouped.set(owner, [model]);
    }
    return grouped;
  }, [configuredModelOptions]);
  const emptyModelOptions = useMemo<typeof configuredModelOptions>(() => [], []);
  const modelsForEntity = useCallback(
    (id: string) => {
      const owner = parseScopedId(id)?.instanceId;
      return owner ? (modelsByInstanceId.get(owner) ?? emptyModelOptions) : configuredModelOptions;
    },
    [configuredModelOptions, emptyModelOptions, modelsByInstanceId],
  );
  const configuredChatModelOptions = configuredModelOptions.filter((model) => belongsToActiveInstance(model.id));

  const detectedIdePaths = useDetectedIdePaths(settingsOpen, settingsOpen || (!landingSelected && !chatsSelected));
  const configuredIdeKinds = useMemo(() => {
    const paths = { ...detectedIdePaths, ...parseIdePathConfig(snapshot.settings[APP_SETTING_KEYS.idePaths]) };
    return SUPPORTED_IDE_KINDS.filter((kind) => Boolean(paths[kind]));
  }, [detectedIdePaths, snapshot.settings]);

  const getShellApprovalTarget = useCallback(
    (request: ShellApprovalRequestState) =>
      findProjectRun(snapshot.projects, request.runId) ??
      (runDetail?.run.id === request.runId
        ? {
            project: snapshot.projects.find((entry) => entry.project.id === runDetail.run.projectId) ?? null,
            run: runDetail.run,
          }
        : null),
    [runDetail?.run, snapshot.projects],
  );
  const runWorktreeUnavailable = runDetail?.worktreeUnavailable === true;
  // A delegated child that may delegate in turn coordinates its own agents, so it gets the panel too.
  const selectedRunHasOrchestrationSurface = Boolean(
    runDetail?.run &&
    (runDetail.run.delegationEnabled || runDetail.orchestration),
  );
  // Split views can hold runs from several hosts, and each host grants its own permissions.
  const canOperateRun = (runId: string) => (instanceContext?.clientForEntity(runId) ?? buildwarden).capabilities.runMutations;
  const selectedRunHasCouncilSurface = hasCouncilSurface(runDetail, runDetail ? canOperateRun(runDetail.run.id) : false);
  const runWorkspacePanelVisibility = resolveRunWorkspacePanelVisibility({
    activity: runWorkspaceShowActivity,
    agents: runWorkspaceShowAgents && selectedRunHasOrchestrationSurface,
    validation: runWorkspaceShowValidation && selectedRunHasCouncilSurface,
    diff: runWorkspaceShowDiff,
    terminal: runWorkspaceShowTerminal,
    browser: runWorkspaceShowBrowser,
    processes: runWorkspaceShowProcesses,
    notes: runWorkspaceShowNotes,
    chat: runWorkspaceShowChat,
    "pull-request": runWorkspaceShowPullRequest && Boolean(runDetail?.run.forgeRequest),
  }, buildwarden.capabilities);
  const runWorkspacePanelSetters: Record<RunWorkspacePanelId, (visible: boolean) => void> = {
    activity: setRunWorkspaceShowActivity,
    agents: setRunWorkspaceShowAgents,
    validation: setRunWorkspaceShowValidation,
    diff: setRunWorkspaceShowDiff,
    terminal: setRunWorkspaceShowTerminal,
    browser: setRunWorkspaceShowBrowser,
    processes: setRunWorkspaceShowProcesses,
    notes: setRunWorkspaceShowNotes,
    chat: setRunWorkspaceShowChat,
    "pull-request": setRunWorkspaceShowPullRequest,
  };
  const runWorkspaceVisiblePanelCount = Object.values(runWorkspacePanelVisibility).filter(Boolean).length;
  // Side panels that were open when the user last hid them, per run, for this session.
  const runSidePanelMemoryRef = useRef(new Map<string, RunWorkspacePanelId[]>());
  const [runFilePanelOpen, setRunFilePanelOpen] = useState(false);
  const runSidePanelsOpen = runFilePanelOpen || (Object.entries(runWorkspacePanelVisibility) as Array<[RunWorkspacePanelId, boolean]>).some(([panelId, visible]) => panelId !== "activity" && visible);

  const setSelectedRunWorkspacePanelVisibility = (panelId: RunWorkspacePanelId, visible: boolean) => {
    if (!selectedRunId || typeof selectedRunId !== "string") {
      return;
    }

    updateRunWorkspaceLayout(selectedRunId, (current) => ({
      ...current,
      visiblePanels: {
        ...current.visiblePanels,
        [panelId]: visible,
      },
    }));
  };

  const toggleRunWorkspacePanelForRun = (
    runId: string,
    panelId: RunWorkspacePanelId,
    worktreeUnavailableForRun = false,
    agentsAvailableForRun = false,
    validationAvailableForRun = false,
  ) => {
    const layout = runWorkspaceLayoutsByRunId[runId] ?? cloneDefaultRunWorkspaceLayoutPreference();
    if (worktreeUnavailableForRun && (panelId === "diff" || panelId === "terminal")) {
      return;
    }

    const visiblePanels = resolveRunWorkspacePanelVisibility(gateRunValidationPanel({
      ...layout.visiblePanels,
      agents: layout.visiblePanels.agents && agentsAvailableForRun,
    }, validationAvailableForRun), buildwarden.capabilities);
    const visibleCount = Object.values(visiblePanels).filter(Boolean).length;
    const currentlyVisible = visiblePanels[panelId];
    if (currentlyVisible && visibleCount === 1) {
      return;
    }

    const nextVisible = !currentlyVisible;
    updateRunWorkspaceLayout(runId, (current) => ({
      ...current,
      visiblePanels: {
        ...current.visiblePanels,
        [panelId]: nextVisible,
      },
    }));
  };

  const toggleSelectedRunWorkspacePanel = (panelId: RunWorkspacePanelId) => {
    const visible = runWorkspacePanelVisibility[panelId];
    if (visible && runWorkspaceVisiblePanelCount === 1) {
      return;
    }
    const next = !visible;
    runWorkspacePanelSetters[panelId](next);
    setSelectedRunWorkspacePanelVisibility(panelId, next);
  };

  // One control hides every side panel of the open run and brings the same ones back.
  const toggleRunSidePanels = () => {
    if (typeof selectedRunId !== "string") return;
    const items = runPanelToggleItems.filter((item) => item.key !== "activity");
    const open = items.filter((item) => item.active).map((item) => item.key);
    const apply = (changes: Partial<Record<RunWorkspacePanelId, boolean>>) => {
      for (const [panelId, visible] of Object.entries(changes) as Array<[RunWorkspacePanelId, boolean]>) runWorkspacePanelSetters[panelId](visible);
      updateRunWorkspaceLayout(selectedRunId, (current) => ({ ...current, visiblePanels: { ...current.visiblePanels, ...changes } }));
    };
    if (open.length > 0 || runFilePanelOpen) {
      if (open.length > 0) runSidePanelMemoryRef.current.set(selectedRunId, open);
      // The activity log has to stay: a run page always shows at least one panel.
      apply({ activity: true, ...Object.fromEntries(open.map((key) => [key, false])) });
      requestRunFilePanelClose(selectedRunId);
      return;
    }
    // Inactive items are disabled only when they cannot be opened, such as the diff without a worktree.
    const available = items.filter((item) => !item.disabled).map((item) => item.key);
    const remembered = (runSidePanelMemoryRef.current.get(selectedRunId) ?? []).filter((key) => available.includes(key));
    const fallback = (["diff", "chat"] as const).find((key) => available.includes(key)) ?? available[0];
    const toOpen = remembered.length > 0 ? remembered : fallback ? [fallback] : [];
    apply(Object.fromEntries(toOpen.map((key) => [key, true])));
  };

  const runPanelToggleItems = RUN_PANEL_TOGGLE_DEFINITIONS
    .filter((definition) => definition.key !== "agents" || selectedRunHasOrchestrationSurface)
    .filter((definition) => definition.key !== "validation" || selectedRunHasCouncilSurface)
    .filter((definition) => definition.key !== "pull-request" || Boolean(runDetail?.run.forgeRequest))
    .filter((definition) => isRunWorkspacePanelAvailable(definition.key, buildwarden.capabilities))
    .map((definition): RunPanelToggleItem => {
      const active = runWorkspacePanelVisibility[definition.key];
      const cannotHide = active && runWorkspaceVisiblePanelCount === 1;
      const unavailable = definition.requiresWorktree && runWorktreeUnavailable;
      return {
        key: definition.key,
        label: definition.label,
        icon: definition.icon,
        active,
        disabled: unavailable || cannotHide,
        subtitle: unavailable ? "Worktree unavailable" : panelVisibilitySubtitle(active, definition.hiddenSubtitle),
        onClick: () => toggleSelectedRunWorkspacePanel(definition.key),
      };
    });

  const openRunBrowserUrl = (runId: string, url: string) => {
    setRunBrowserSessions((current) => {
      const previous = current[runId] ?? DEFAULT_RUN_BROWSER_SESSION;
      const previousHistory = previous.history.length > 0 ? previous.history : [previous.currentUrl];
      const previousIndex = Math.min(Math.max(previous.historyIndex, 0), previousHistory.length - 1);
      return {
        ...current,
        [runId]: {
          draftUrl: url,
          currentUrl: url,
          history: [...previousHistory.slice(0, previousIndex + 1), url],
          historyIndex: previousIndex + 1,
          reloadKey: previous.reloadKey,
        },
      };
    });
    if (selectedRunIdRef.current === runId) {
      setRunWorkspaceShowDiff(false);
      setRunWorkspaceShowBrowser(true);
    }
    updateRunWorkspaceLayout(runId, (current) => ({
      ...current,
      visiblePanels: {
        ...current.visiblePanels,
        diff: false,
        browser: true,
      },
    }));
  };

  const openSelectedRunBrowserUrl = (url: string) => {
    if (!runDetail?.run) {
      return;
    }

    openRunBrowserUrl(runDetail.run.id, url);
  };

  // The price list is only downloaded while this opt-in host setting is on. Any session may view the
  // report; only settings-capable sessions may turn it on. When another client turns it off, Home
  // drops its Usage tab and shows the overview, whatever tab was last picked.
  const usageCostTrackingEnabled = isUsageCostTrackingEnabled(snapshot);
  const {
    onLandingOrEmptySelection,
    isSettingsView,
    isAgentRunDetailView,
    isChatDetailView,
    isChatListView,
    isBookmarkDetailView,
    isBookmarkListView,
    isProjectWorkspaceView,
    sectionLayoutClassName,
    isAllRunsView,
  } =
    computeMainViewFlags({
      settingsOpen,
      landingSelected,
      allRunsSelected,
      bookmarksSelected,
      chatsSelected,
      selectedRunId,
      hasSelectedProject: Boolean(selectedProject),
      hasRunDetail: Boolean(runDetail?.run),
      openRunPaneCount,
      hasChatDetail: Boolean(selectedChat),
      hasBookmarkDetail: Boolean(selectedBookmark),
    });

  // Close the run header menus when switching runs. Streamed run updates
  // change updatedAt constantly, so they must not close an open menu.
  useEffect(() => {
    setPublishMenuOpen(false);
    setRunPanelsMenuOpen(false);
  }, [selectedRunId]);

  useEffect(() => {
    if (!error) {
      return;
    }
    if (error && isDetachedHeadProjectErrorMessage(error)) {
      return;
    }

    const timeoutId = window.setTimeout(() => setError(null), 8000);
    return () => window.clearTimeout(timeoutId);
  }, [error]);

  useEffect(() => {
    if (!appWarning) {
      return;
    }

    const timeoutId = window.setTimeout(() => setAppWarning(null), 12000);
    return () => window.clearTimeout(timeoutId);
  }, [appWarning]);

  /** `quiet`: the caller shows the failure itself, so no notification repeats it. */
  const handleAction = useCallback(async (action: () => Promise<void>, options: { rethrow?: boolean; quiet?: boolean } = {}) => {
    setBusy(true);
    setError(null);

    try {
      await action();
    } catch (caught) {
      if (!options.quiet) setError(formatAppErrorMessage(caught, "Unexpected error"));
      if (options.rethrow) {
        throw caught;
      }
    } finally {
      setBusy(false);
    }
  }, []);

  const openRunDetailInIde = useCallback(
    (detail: RunDetail, ideKind: SupportedIdeKind) =>
      void handleAction(async () => {
        if (!buildwarden) {
          throw new Error("The Electron desktop bridge is unavailable.");
        }
        await buildwarden.openRunWorktreeInIde(detail.run.id, ideKind);
      }),
    [buildwarden, handleAction],
  );

  const openRunDetailInFileManager = useCallback(
    (detail: RunDetail) =>
      void handleAction(async () => {
        if (!buildwarden) {
          throw new Error("The Electron desktop bridge is unavailable.");
        }
        const result = await buildwarden.openPathInFileManager(detail.run.worktreePath);
        if (!result.ok) {
          throw new Error(result.error || "Could not open the workspace folder.");
        }
      }),
    [buildwarden, handleAction],
  );

  const requestConfirmation = useCallback((input: ConfirmDialogState) => {
    return new Promise<boolean>((resolve) => {
      if (confirmDialogResolverRef.current) {
        confirmDialogQueueRef.current.push({ input, resolve });
        return;
      }
      confirmDialogResolverRef.current = resolve;
      setConfirmDialog(input);
    });
  }, []);

  useEffect(() => registerAppDialogHost({ confirm: requestConfirmation, showError: setError }), [requestConfirmation]);

  const resolveConfirmation = useCallback((confirmed: boolean) => {
    const resolve = confirmDialogResolverRef.current;
    const next = confirmDialogQueueRef.current.shift() ?? null;
    if (next) {
      confirmDialogResolverRef.current = next.resolve;
      // Close first and show the next prompt as a new dialog after a pause. Swapped in place, the
      // focused Confirm button stayed mounted, so the second click of a double-click or a held
      // Enter confirmed the queued request before its prompt was read. The new dialog focuses
      // Cancel, like every confirmation.
      setConfirmDialog(null);
      window.setTimeout(() => {
        if (confirmDialogResolverRef.current === next.resolve) setConfirmDialog(next.input);
      }, QUEUED_CONFIRMATION_DELAY_MS);
    } else {
      confirmDialogResolverRef.current = null;
      setConfirmDialog(null);
    }
    resolve?.(confirmed);
  }, []);

  const selectedProjectKind = selectedProject?.project.kind ?? null;
  useEffect(() => {
    if (!buildwarden || !buildwarden.capabilities.gitMutations || !selectedProjectId || selectedProjectKind !== "folder") {
      return;
    }
    const projectId = selectedProjectId;
    // Not an effect-cleanup flag: window focus reruns this effect while the
    // confirmation may still be open, and the user's answer must still apply.
    const projectDeselected = () => selectedProjectIdRef.current !== projectId;
    if (dismissedGitConversionProjectIdsRef.current.has(projectId) || gitConversionCheckInFlightRef.current.has(projectId)) {
      return;
    }

    gitConversionCheckInFlightRef.current.add(projectId);
    void (async () => {
      try {
        const candidate = await buildwarden.checkProjectGitConversion(projectId);
        if (projectDeselected()) {
          return;
        }
        if (!candidate) {
          return;
        }
        const confirmed = await requestConfirmation({
          title: "Git repository detected",
          message:
            "BuildWarden found that this project folder is now a Git repository. Convert it to a Git project? This enables branches, worktrees, commits, and pull/merge request tools. No files will be changed, and existing folder runs will stay unchanged.",
          confirmLabel: "Convert to Git project",
          cancelLabel: "Not now",
        });
        if (projectDeselected()) {
          return;
        }
        if (!confirmed) {
          dismissedGitConversionProjectIdsRef.current.add(projectId);
          return;
        }
        await buildwarden.convertProjectToGit(projectId);
        if (projectDeselected()) {
          return;
        }
        setRunWorkspaceType("worktree");
        await loadSnapshot();
        void loadProjectBranches();
      } catch (caught) {
        if (projectDeselected()) {
          return;
        }
        reportRendererError("renderer.project.git-conversion", caught, { projectId });
        setError(caught instanceof Error ? caught.message : "Could not check whether this folder is now a Git repository.");
      } finally {
        gitConversionCheckInFlightRef.current.delete(projectId);
      }
    })();
  }, [buildwarden, loadProjectBranches, loadSnapshot, requestConfirmation, selectedProjectId, selectedProjectIdRef, selectedProjectKind, windowFocusToken]);

  useEffect(() => {
    const normalizedTab = normalizeProjectFeatureTab(selectedProject?.project.kind, projectPageTab);
    if (normalizedTab !== projectPageTab) {
      setProjectPageTab(normalizedTab);
    }
  }, [projectPageTab, selectedProject]);

  const chooseDirectory = async () => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return;
    }

    const picked = await buildwarden.pickProjectDirectory();
    if (picked) {
      const derivedName = picked.split(/[\\/]/).filter(Boolean).at(-1)?.trim();
      const currentDerivedName = projectPath.split(/[\\/]/).filter(Boolean).at(-1)?.trim();
      setProjectPath(picked);
      if (derivedName && (!projectName.trim() || projectName.trim() === currentDerivedName)) {
        setProjectName(derivedName);
      }
    }
  };

  const pickDirectory = async (): Promise<string | null> => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return null;
    }

    return buildwarden.pickProjectDirectory();
  };

  const submitProject = async () => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      const project = await buildwarden.addProject({
        name: projectName || undefined,
        repoPath: projectPath,
      });
      setProjectName("");
      setProjectPath("");
      setProjectFolderGitStatus(null);
      await loadSnapshot();
      setRunProjectId(project.id);
    });
  };

  const updateProjectBaseBranch = async (projectId: string, branchName: string) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      const project = await buildwarden.updateProjectBaseBranch(projectId, branchName);
      if (selectedProjectIdRef.current === projectId) {
        setRunBaseBranch(project.baseBranch);
      }
      await loadSnapshot();
    }, { rethrow: true });
  };

  const submitProvider = async () => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      // CLI detection starts when the form opens, so a quick submit can come before its answer.
      // Without a path of its own the provider would then be saved without the installed one.
      const detectedPath = async (
        type: ProviderType,
        ownPath: string,
        detected: string | null,
        detect: () => Promise<{ binaryPath: string | null }>,
      ): Promise<string | null> =>
        providerType === type && !ownPath.trim() && !detected
          ? (await detect().catch(() => ({ binaryPath: null }))).binaryPath
          : detected;
      const config = buildProviderAccountConfig({
        providerType,
        providerFamily,
        providerConfigJson,
        providerAzureApiVersion,
        codexBinaryPath,
        codexHomePath,
        detectedCodexBinaryPath: await detectedPath("codex-cli", codexBinaryPath, detectedCodexBinaryPath,
          () => buildwarden.getDetectedCodexInstallation()),
        claudeBinaryPath,
        claudeLaunchArgs,
        claudeAutoCompactWindow,
        detectedClaudeBinaryPath: await detectedPath("claude-code", claudeBinaryPath, detectedClaudeBinaryPath,
          () => buildwarden.getDetectedClaudeInstallation()),
        cursorBinaryPath,
        cursorApiEndpoint,
        detectedCursorBinaryPath: await detectedPath("cursor-agent", cursorBinaryPath, detectedCursorBinaryPath,
          () => buildwarden.getDetectedCursorInstallation()),
        acpCommand,
        acpEnv,
      });

      const provider = await buildwarden.addProviderAccount({
        providerType,
        label: providerLabel,
        apiKey: isLocalProviderType(providerType) ? "" : apiKey,
        apiBaseUrl: isLocalProviderType(providerType) ? undefined : providerBaseUrl || undefined,
        config,
      });
      setApiKey("");
      setCodexBinaryPath("");
      setCodexHomePath("");
      setClaudeBinaryPath("");
      setClaudeLaunchArgs("");
      setClaudeAutoCompactWindow("");
      setCursorBinaryPath("");
      setCursorApiEndpoint("");
      setAcpCommand("");
      setAcpEnv("");
      setProviderFamily("openai");
      setProviderBaseUrl("");
      setProviderConfigJson("{}");
      setProviderAzureApiVersion("2024-06-01");
      await loadSnapshot();
      setSelectedProviderId(provider.id);
    });
  };

  const submitModel = async () => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      const availableModel = availableModelsByProviderIdRef.current[selectedProviderId]?.models.find(
        (candidate) => candidate.modelId === modelId.trim(),
      );
      const model = await buildwarden.addModel({
        providerAccountId: selectedProviderId,
        modelId,
        displayName: modelDisplayName,
        baseUrlOverride: modelBaseUrl || undefined,
        config: availableModel?.config,
        capabilities: availableModel?.capabilities,
      });
      await loadSnapshot();
      handleRunModelChange(model.id);
      setModelBaseUrl("");
    });
  };

  const focusRunInPaneState = useCallback(
    (runId: string, projectId: string, preferredPaneId?: RunPaneId) => {
      const currentPanes = openRunPanesRef.current;
      const existingPaneId = paneForOpenRunId(currentPanes, runId);
      const hasOpenPane = getOpenRunPaneEntries(currentPanes).length > 0;
      const paneId = existingPaneId ?? (hasOpenPane ? preferredPaneId ?? focusedRunPane : "left");
      const nextPanes: OpenRunPanes = existingPaneId ? { ...currentPanes } : { ...currentPanes, [paneId]: runId };
      for (const id of RUN_PANE_IDS) {
        if (id !== paneId && nextPanes[id] === runId) {
          delete nextPanes[id];
        }
      }

      setOpenRunPanes(nextPanes);
      setFocusedRunPane(paneId);
      setRunProjectId(projectId);
      setSelectedRunId(runId);
      selectedRunIdRef.current = runId;
      setRunDetail(runDetailsByIdRef.current[runId] ?? null);
    },
    [focusedRunPane, openRunPanesRef, runDetailsByIdRef, selectedRunIdRef],
  );

  const {
    commitDialogRun,
    commitMessage,
    setCommitMessage,
    commitSuggestBusy,
    openCommitDialog: commitRun,
    closeCommitDialog,
    handleCommitDialogKeyDown,
    suggestCommitMessageWithAi,
    submitCommitRun,
    continueDialogRun,
    continuePrompt,
    setContinuePrompt,
    continueModelId,
    setContinueModelId,
    continueIncludeWorkspaceChanges,
    setContinueIncludeWorkspaceChanges,
    openContinueRunDialog,
    closeContinueRunDialog,
    submitContinueRun,
    publishDialogRun,
    publishOptions,
    pullRequestTitle,
    setPullRequestTitle,
    pullRequestTargetBranch,
    setPullRequestTargetBranch,
    pullRequestSourceBranchMode,
    setPullRequestSourceBranchMode,
    pullRequestSourceBranchName,
    setPullRequestSourceBranchName,
    pullRequestCommitMessage,
    setPullRequestCommitMessage,
    pullRequestDescription,
    setPullRequestDescription,
    pullRequestDraftBusy,
    openPublishDialog,
    closePublishDialog,
    handlePublishDialogKeyDown,
    generatePullRequestDraft,
    submitPullRequest,
    branchPublishDialogRun,
    branchPublishName,
    setBranchPublishName,
    branchPublishMode,
    branchSuggestBusy,
    openBranchPublishDialog,
    closeBranchPublishDialog,
    handleBranchPublishDialogKeyDown,
    suggestBranchNameWithAi,
    publishBranch,
  } = useRunActionDialogs({
    buildwarden,
    snapshot,
    runYoloMode,
    handleAction,
    setError,
    onRunMutated: async (runId, projectId) => {
      await loadSnapshot();
      await loadRunDetail(runId);
      focusRunInPaneState(runId, projectId);
    },
    onRunContinued: async (newRunId, projectId) => {
      await loadSnapshot();
      setLandingSelected(false);
      setBookmarksSelected(false);
      setChatsSelected(false);
      focusRunInPaneState(newRunId, projectId, focusedRunPane);
      await loadRunDetail(newRunId);
    },
  });

  /** Creates one run for the model id using the shared composer settings; returns the new run id or null for stale model ids. */
  const createRunForModel = async (
    mid: string,
    prompt: string,
    attachments?: ChatAttachmentPayload[],
    projectTaskId?: string,
    skillIds?: string[],
    /** Runs started from an issue fix their mode and workspace instead of using the composer's. */
    overrides?: { mode?: RunMode; workspaceType?: RunWorkspaceType; forgeIssue?: ForgeIssueReference },
  ): Promise<string | null> => {
    if (!buildwarden) {
      throw new Error("The Electron desktop bridge is unavailable.");
    }
    const selectedModel = snapshot.models.find((model) => model.id === mid);
    if (!selectedModel) {
      return null;
    }
    const selectedProvider = snapshot.providerAccounts.find((provider) => provider.id === selectedModel.providerAccountId);
    if (!selectedProvider) {
      return null;
    }
    const providerFamilyForModel =
      selectedProvider.providerType === "ai-sdk" ? getAiSdkProviderFamilyFromConfigJson(selectedProvider.configJson) : null;
    const modelConfiguration = resolveRunModelConfiguration(
      mid,
      runWorkspaceType === "local" ? {} : runModelConfigurations,
      runReasoningEffort,
      runAnthropicEffort,
      runExecutionMode,
      selectedProvider.providerType === "claude-code" || (selectedProvider.providerType === "ai-sdk" && providerFamilyForModel === "anthropic"),
    );
    const reasoningInput = buildRunReasoningInput(
      selectedProvider.providerType,
      providerFamilyForModel,
      modelConfiguration.effort,
      modelConfiguration.effort,
      buildModelExecutionProfile(selectedProvider.providerType, providerFamilyForModel, selectedModel.modelId, selectedModel.configJson),
      modelConfiguration.executionMode,
    );
    const commandInput = resolveProviderComposerPrompt(prompt, selectedProvider.providerType, "run");
    if (commandInput.goalText !== undefined && !commandInput.prompt.trim() && !(attachments?.length ?? 0)) {
      throw new Error("Add a task on the next line after /goal when starting a new run.");
    }
    const run = await buildwarden.createRun({
      projectId: runProjectId,
      skillIds,
      providerAccountId: selectedModel.providerAccountId,
      modelId: mid,
      harnessType: harnessTypeForProvider(selectedProvider.providerType),
      mode: overrides?.mode ?? commandInput.mode ?? runMode,
      workspaceType: overrides?.workspaceType ?? runWorkspaceType,
      baseBranch: runBaseBranch,
      prompt: commandInput.prompt,
      ...(commandInput.goalText !== undefined ? { goalText: commandInput.goalText } : {}),
      attachments,
      projectTaskId,
      ...reasoningInput,
      yoloMode: runYoloMode,
      delegationEnabled: runDelegationEnabled,
      ...(overrides?.forgeIssue ? { forgeIssue: overrides.forgeIssue } : {}),
    });
    setSnapshot((current) => applyLiveRunToSnapshot(current, run));
    return run.id;
  };

  const issuePreferencesSetting = snapshot.settings[APP_SETTING_KEYS.projectForgeIssuePreferences];
  const projectForgeIssuePreferencesByProjectId = useMemo(() => parseProjectForgeIssuePreferencesSetting(issuePreferencesSetting), [issuePreferencesSetting]);

  /** Starts one worktree run per issue. A single run is opened; a batch leaves the user on the issue list. */
  const startForgeIssueRuns = async (
    requests: ForgeIssueRunRequest[],
    options: { modelId: string; mode: RunMode; onRunStarted?: (issue: ForgeIssueReference) => void },
  ) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      const [modelId] = filterConfiguredModelIds([options.modelId]);
      if (!modelId) {
        throw new Error("Select a configured model before starting a run.");
      }
      let lastRunId: string | null = null;
      try {
        for (const request of requests) {
          const runId = await createRunForModel(modelId, request.prompt, request.attachments, undefined, undefined, {
            mode: options.mode,
            workspaceType: "worktree",
            forgeIssue: request.issue,
          });
          if (!runId) continue;
          lastRunId = runId;
          // Reported one by one, so a batch that fails halfway can be retried without starting these again.
          options.onRunStarted?.(request.issue);
        }
      } finally {
        scheduleSnapshotRefresh();
      }
      if (requests.length === 1 && lastRunId) {
        setLandingSelected(false);
        setSelectedRunId(lastRunId);
      }
    }, { rethrow: true });
  };

  const saveProjectForgeIssuePreferences = async (projectId: string, preferences: ProjectForgeIssuePreferences) => {
    if (!buildwarden) {
      throw new Error("The Electron desktop bridge is unavailable.");
    }
    const current = parseProjectForgeIssuePreferencesSetting(snapshot.settings[APP_SETTING_KEYS.projectForgeIssuePreferences]);
    await buildwarden.setAppSetting(
      APP_SETTING_KEYS.projectForgeIssuePreferences,
      serializeProjectForgeIssuePreferencesSetting({ ...current, [projectId]: preferences }),
    );
    await loadSnapshot();
  };

  const startRunsForModels = async (
    modelIds: string[],
    prompt: string,
    attachments?: ChatAttachmentPayload[],
    projectTaskId?: string,
    batch?: RunBatchProgress,
    skillIds?: string[],
  ) => {
    let lastRunId: string | null = null;
    try {
      lastRunId = await startRunBatch(modelIds, (mid) => createRunForModel(mid, prompt, attachments, projectTaskId, skillIds), batch);
    } finally {
      scheduleSnapshotRefresh();
    }
    setLandingSelected(false);
    if (lastRunId) {
      setSelectedRunId(lastRunId);
    }
  };

  const filterConfiguredModelIds = (ids: string[]) => ids.filter((id) => snapshot.models.some((m) => m.id === id));

  const submitRun = async (payload: RunComposerSubmission) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      const selectedIds = runWorkspaceType === "worktree" || runWorkspaceType === "copy" ? runWorktreeModelIds : [runModelId];
      const modelIds = filterConfiguredModelIds(selectedIds);
      if (modelIds.length === 0) {
        throw new Error("Select at least one configured model before starting a run.");
      }

      if (!payload.prompt.trim() && !(payload.attachments?.length ?? 0)) {
        throw new Error("Enter a task description or attach at least one file.");
      }

      await startRunsForModels(modelIds, payload.prompt, payload.attachments, undefined, payload.batch, payload.skillIds);
    }, { rethrow: true, quiet: true });
  };

  const submitRunFromPrompt = async (prompt: string, modelId: string, projectTaskId?: string) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      const modelIds = filterConfiguredModelIds([modelId]);
      if (modelIds.length === 0) {
        throw new Error("Select a configured model before starting a run.");
      }

      if (!prompt.trim()) {
        throw new Error("Enter a task description before starting a run.");
      }

      await startRunsForModels(modelIds, prompt, undefined, projectTaskId);
    });
  };

  const createProjectTask = async (projectId: string, input: ProjectTaskInput) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      await buildwarden.createProjectTask(projectId, input);
      await loadSnapshot();
    });
  };

  const updateProjectTask = async (
    taskId: string,
    input: UpdateProjectTaskInput,
  ) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      await buildwarden.updateProjectTask(taskId, input);
      await loadSnapshot();
    }, { rethrow: true });
  };

  const deleteProjectTask = async (taskId: string) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      await buildwarden.deleteProjectTask(taskId);
      await loadSnapshot();
    });
  };

  const generateProjectInsight = async (projectId: string, kind: ProjectInsightKind, modelId?: string) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      reportRendererLog({
        level: "warn",
        source: "renderer.project-insight.generate.start",
        message: "Requesting project insight generation.",
        metadata: {
          projectId,
          kind,
          modelId: modelId ?? null,
        },
      });
      await buildwarden.generateProjectInsight({ projectId, kind, modelId });
      await loadSnapshot();
      reportRendererLog({
        level: "warn",
        source: "renderer.project-insight.generate.success",
        message: "Project insight generation completed and snapshot reloaded.",
        metadata: {
          projectId,
          kind,
          modelId: modelId ?? null,
        },
      });
    });
  };

  const reorderProjects = async (projectIds: string[]) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      await buildwarden.reorderProjects(projectIds);
      await loadSnapshot();
    });
  };

  const setRunForLater = async (runId: string) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      await buildwarden.setRunListVisibility(runId, "for-later");
      await loadSnapshot();
      const paneId = paneForOpenRunId(openRunPanesRef.current, runId);
      if (paneId) {
        const nextPanes: OpenRunPanes = { ...openRunPanesRef.current };
        delete nextPanes[paneId];
        const remainingRunId = firstOpenRunId(nextPanes);
        const remainingPaneId = remainingRunId ? paneForOpenRunId(nextPanes, remainingRunId) ?? "left" : "left";
        setOpenRunPanes(nextPanes);
        setRunDetailsById((current) => {
          const next = { ...current };
          delete next[runId];
          return next;
        });
        if (selectedRunId === runId && remainingRunId) {
          void setFocusedRunSelection(remainingPaneId, remainingRunId).catch((caught) => {
            setError(caught instanceof Error ? caught.message : "Unexpected error");
          });
        } else if (selectedRunId === runId) {
          clearRunSelectionState(null);
        }
      } else if (selectedRunId === runId) {
        clearRunSelectionState(null);
      }
    });
  };

  const restoreRunFromForLater = async (runId: string) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      await buildwarden.setRunListVisibility(runId, "default");
      await loadSnapshot();
    });
  };

  const cancelRun = useCallback(async (run: RunListItem) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      await buildwarden.cancelRun(run.id);
      await loadSnapshot();
      await loadRunDetail(run.id);
    });
  }, [buildwarden, handleAction, loadRunDetail, loadSnapshot]);

  const cancelRunShell = async (run: RunListItem, toolCallId: string) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      await buildwarden.cancelRunShell(run.id, toolCallId);
      await loadRunDetail(run.id);
    });
  };

  const resolveRunFollowUpRequest = (prompt: string, options: RunFollowUpRequestOptions) => {
    const selectedModel = snapshot.models.find((model) => model.id === options.modelId);
    if (!selectedModel) {
      throw new Error("Select a configured model before sending a follow-up.");
    }
    const selectedProvider = snapshot.providerAccounts.find((provider) => provider.id === selectedModel.providerAccountId);
    if (!selectedProvider) {
      throw new Error("The selected model is missing its provider configuration.");
    }
    const commandInput = resolveProviderComposerPrompt(prompt, selectedProvider.providerType, "follow-up");
    const hasExplicitGoalText = Object.prototype.hasOwnProperty.call(options, "goalText");
    let goalText = commandInput.goalText;
    if (goalText === undefined && hasExplicitGoalText) {
      goalText = options.goalText;
    }
    if (!commandInput.prompt.trim() && !(options.attachments?.length ?? 0) && goalText === undefined) {
      throw new Error("Enter a follow-up command or attach at least one file.");
    }
    return {
      prompt: commandInput.prompt.trim(),
      options: {
        ...options,
        mode: commandInput.mode ?? options.mode,
        ...(goalText !== undefined ? { goalText } : {}),
      },
    };
  };

  /** Queues behind the running turn (or steers into it) and returns the outcome for inline notices. */
  const queueRunFollowUp = async (
    run: RunListItem,
    prompt: string,
    options: RunFollowUpRequestOptions,
    delivery: FollowUpDelivery,
  ): Promise<FollowUpQueueResult> => {
    let result: FollowUpQueueResult | null = null;
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      const request = resolveRunFollowUpRequest(prompt, options);
      result = await buildwarden.queueRunFollowUp(run.id, request.prompt, request.options, delivery);
      mergeRunDetailForRun(run.id, (detail) => ({ ...detail, queuedFollowUps: result?.queue ?? detail.queuedFollowUps }));
    }, { rethrow: true });
    if (result && (result as FollowUpQueueResult).outcome === "started") {
      await handleAction(async () => {
        await loadSnapshot();
        await loadRunDetail(run.id);
      });
    }
    return result!;
  };

  const updateRunFollowUpQueue = async (run: RunListItem, action: FollowUpQueueAction): Promise<FollowUpQueueResult> => {
    let result: FollowUpQueueResult | null = null;
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      result = await buildwarden.updateRunFollowUpQueue(run.id, action);
      mergeRunDetailForRun(run.id, (detail) => ({ ...detail, queuedFollowUps: result?.queue ?? detail.queuedFollowUps }));
    }, { rethrow: true });
    if (result && (result as FollowUpQueueResult).outcome === "started") {
      await handleAction(async () => {
        await loadSnapshot();
        await loadRunDetail(run.id);
      });
    }
    return result!;
  };

  const followUpRun = async (
    run: RunListItem,
    prompt: string,
    options: RunFollowUpRequestOptions,
  ) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      const request = resolveRunFollowUpRequest(prompt, options);
      await buildwarden.followUpRun(run.id, request.prompt, request.options);
    }, { rethrow: true });
    await handleAction(async () => {
      await loadSnapshot();
      await loadRunDetail(run.id);
      focusRunInPaneState(run.id, run.projectId);
    });
  };

  const rewindRun = async (input: RunRewindInput) => {
    if (!buildwarden) throw new Error("The host connection is unavailable.");
    try {
      return await buildwarden.rewindRun(input);
    } finally {
      // A failed restore may have left a durable pending operation that the UI must expose.
      // A refresh failure must not hide a successful rewind and lose its restored draft.
      // Restore the draft after history refresh; the guarded diff summary can finish in the background.
      const refreshed = await Promise.allSettled([loadSnapshot(), loadRunDetail(input.runId, { waitForDiffSummary: false })]);
      const failed = refreshed.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") setError(String(failed.reason));
    }
  };

  /** Forks a run through the turn that holds the step and opens the new run. */
  const forkRun = (run: RunListItem, stepId: string) => handleAction(async () => {
    if (!buildwarden) throw new Error("The host connection is unavailable.");
    const fork = await buildwarden.forkRun({ runId: run.id, stepId });
    // The fork exists from here on. Open it even when the refresh fails: the next refresh keeps an
    // existing selection, so the source run would stay open and a retry would fork again.
    const refreshError = await loadSnapshot().then(() => null, (caught: unknown) => caught);
    setLandingSelected(false);
    setBookmarksSelected(false);
    setChatsSelected(false);
    focusRunInPaneState(fork.id, run.projectId, focusedRunPane);
    await loadRunDetail(fork.id);
    if (refreshError) {
      throw new Error(`The fork was created, but the run list could not be refreshed: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`);
    }
  });

  const undoRunToLastPrompt = async (run: RunListItem) => {
    const confirmed = await requestConfirmation({
      title: "Revert run changes",
      message:
        run.workspaceType === "local"
          ? "Revert repository changes made after the last prompt in this run? This run uses the project checkout, so any edits you made there since the prompt are reverted too. Discarded changes are saved as a backup patch."
          : "Revert repository changes made after the last prompt in this run? This updates the run workspace. Discarded changes are saved as a backup patch.",
      confirmLabel: "Revert changes",
      confirmVariant: "danger",
    });

    if (!confirmed) {
      return;
    }

    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      await buildwarden.undoRunToLastPrompt(run.id);
      await loadSnapshot();
      await loadRunDetail(run.id);
      focusRunInPaneState(run.id, run.projectId);
    });
  };

  const recoverInterruptedRun = async (run: RunListItem) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      await buildwarden.recoverInterruptedRun(run.id);
      await loadSnapshot();
      await loadRunDetail(run.id);
      focusRunInPaneState(run.id, run.projectId);
    });
  };

  const respondToShellApproval = async (request: ShellApprovalRequestState, decision: ShellApprovalDecision) => {
    if (!buildwarden) {
      return;
    }

    // Not through handleAction: its app-wide busy flag would disable every other approval while
    // their auto-deny countdowns keep running. Each card tracks its own decision instead.
    try {
      await submitShellApprovalDecision(request, decision);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unexpected error");
    }
  };

  const leaveSelectedRun = useCallback(async () => {
    if (!buildwarden || !selectedRunId) {
      return;
    }

    await buildwarden.releaseRun(selectedRunId);
  }, [buildwarden, selectedRunId]);

  /**
   * Navigation switches the view immediately; releasing the previous run's
   * worktree, persisting the selection, and refreshing the snapshot run in the
   * background. Effects are chained so rapid clicks persist in click order.
   * Run activation goes through the same chain so a queued release or project
   * selection cannot clear a run selected after it.
   */
  const navigationEffectsRef = useRef<Promise<void>>(Promise.resolve());
  /** Serializes `effects` after pending navigation effects; the result keeps its own rejection. */
  const enqueueNavigationEffects = useCallback((effects: () => Promise<void>) => {
    const result = navigationEffectsRef.current.then(effects);
    navigationEffectsRef.current = result.catch(() => undefined);
    return result;
  }, []);
  const runNavigationEffects = useCallback((effects: () => Promise<void>) => {
    setError(null);
    return enqueueNavigationEffects(effects).catch((caught: unknown) => {
      setError(caught instanceof Error ? caught.message : "Unexpected error");
    });
  }, [enqueueNavigationEffects]);
  /** Releases the selected run in navigation order without clearing the current error. */
  const queueLeaveSelectedRun = useCallback(() => {
    void enqueueNavigationEffects(leaveSelectedRun).catch((caught: unknown) => {
      setError(caught instanceof Error ? caught.message : "Unexpected error");
    });
  }, [enqueueNavigationEffects, leaveSelectedRun]);

  const clearRunSelectionState = useCallback((nextSelectedRunId: string | null | undefined = null) => {
    setSelectedRunId(nextSelectedRunId);
    selectedRunIdRef.current = nextSelectedRunId;
    setRunDetail(null);
    setOpenRunPanes({});
    openRunPanesRef.current = {};
    setFocusedRunPane("left");
    setRunDetailsById({});
  }, [openRunPanesRef, selectedRunIdRef]);

  const setFocusedRunSelection = useCallback(
    async (paneId: RunPaneId, runId: string, projectId?: string) => {
      const target = findProjectRun(snapshot.projects, runId);
      const nextProjectId = projectId ?? target?.project.project.id ?? runDetailsByIdRef.current[runId]?.run.projectId ?? "";

      setFocusedRunPane(paneId);
      handledSelectedRunLoadRef.current = runId;
      setSelectedRunId(runId);
      selectedRunIdRef.current = runId;
      if (nextProjectId) {
        setRunProjectId(nextProjectId);
      }
      // Panes render from runDetailsById, so seed it too when reopening a closed pane's run.
      const cachedDetail = getCachedRunDetail(runId);
      if (cachedDetail) {
        setRunDetailsById((current) => (current[runId] ? current : { ...current, [runId]: cachedDetail }));
      }
      setRunDetail(cachedDetail);

      if (!buildwarden) {
        return;
      }

      let activationError: unknown;
      let activationFailed = false;
      const activation = enqueueNavigationEffects(async () => {
        await buildwarden.activateRun(runId);
        scheduleSnapshotRefresh();
      }).catch((caught) => {
        activationError = caught;
        activationFailed = true;
      });
      await Promise.all([activation, loadRunDetailForRun(runId, { skipDiffSummary: true })]);
      await loadDiffSummaryForOpenRun(runId);
      if (activationFailed) {
        throw activationError;
      }
    },
    [buildwarden, enqueueNavigationEffects, getCachedRunDetail, loadDiffSummaryForOpenRun, loadRunDetailForRun, runDetailsByIdRef, scheduleSnapshotRefresh, selectedRunIdRef, snapshot.projects],
  );

  const focusRunPane = useCallback(
    (paneId: RunPaneId) => {
      const runId = openRunPanesRef.current[paneId];
      if (!runId) {
        return;
      }

      void setFocusedRunSelection(paneId, runId).catch((caught) => {
        setError(caught instanceof Error ? caught.message : "Unexpected error");
      });
    },
    [openRunPanesRef, setFocusedRunSelection],
  );

  const closeRunPane = useCallback(
    (paneId: RunPaneId) => {
      const currentPanes = openRunPanesRef.current;
      const closingRunId = currentPanes[paneId];
      if (!closingRunId) {
        return;
      }

      const wasFocused = selectedRunIdRef.current === closingRunId;
      const nextPanes: OpenRunPanes = { ...currentPanes };
      delete nextPanes[paneId];
      const remainingRunId = firstOpenRunId(nextPanes);
      const remainingPaneId = remainingRunId ? paneForOpenRunId(nextPanes, remainingRunId) ?? "left" : "left";

      setOpenRunPanes(nextPanes);
      setRunDetailsById((current) => {
        if (runIdIsOpenInPanes(nextPanes, closingRunId)) {
          return current;
        }
        const next = { ...current };
        delete next[closingRunId];
        return next;
      });

      if (!remainingRunId) {
        clearRunSelectionState(null);
        if (buildwarden && wasFocused) {
          void enqueueNavigationEffects(() => buildwarden.releaseRun(closingRunId)).catch((caught) => {
            setError(caught instanceof Error ? caught.message : "Unexpected error");
          });
        }
        return;
      }

      if (wasFocused) {
        void setFocusedRunSelection(remainingPaneId, remainingRunId).catch((caught) => {
          setError(caught instanceof Error ? caught.message : "Unexpected error");
        });
      }
    },
    [buildwarden, clearRunSelectionState, enqueueNavigationEffects, openRunPanesRef, selectedRunIdRef, setFocusedRunSelection],
  );

  const handleProjectSelect = useCallback(async (projectId: string) => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return;
    }

    setLandingSelected(false);
    setAllRunsSelected(false);
    setBookmarksSelected(false);
    setChatsSelected(false);
    setSettingsOpen(false);
    setProjectPageTab("overview");
    setRunProjectId(projectId);
    clearRunSelectionState(null);
    await runNavigationEffects(async () => {
      await leaveSelectedRun();
      await buildwarden.selectProject(projectId);
      await loadSnapshot();
    });
  }, [buildwarden, clearRunSelectionState, leaveSelectedRun, loadSnapshot, runNavigationEffects]);

  const handleProjectFeatureSelect = useCallback(async (projectId: string, tab: ProjectPageTab) => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return;
    }

    const targetProject = snapshot.projects.find((entry) => entry.project.id === projectId);
    const nextTab = normalizeProjectFeatureTab(targetProject?.project.kind, tab);
    setLandingSelected(false);
    setAllRunsSelected(false);
    setBookmarksSelected(false);
    setChatsSelected(false);
    setSettingsOpen(false);
    setProjectPageTab(nextTab);
    setRunProjectId(projectId);
    clearRunSelectionState(null);
    await runNavigationEffects(async () => {
      await leaveSelectedRun();
      await buildwarden.selectProject(projectId);
      await loadSnapshot();
    });
  }, [buildwarden, clearRunSelectionState, leaveSelectedRun, loadSnapshot, runNavigationEffects, snapshot.projects]);

  const dismissProjectForgeRequestToast = useCallback((id: string) => {
    setProjectForgeRequestToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const openProjectForgeRequest = useCallback(
    (payload: ProjectForgeRequestOpenPayload) => {
      setProjectForgeRequestToasts((current) =>
        current.filter((toast) => toast.projectId !== payload.projectId || toast.prUrl !== payload.prUrl),
      );
      setReviewRequestTarget({
        projectId: payload.projectId,
        url: payload.prUrl,
        requestId: Date.now(),
      });
      void handleProjectFeatureSelect(payload.projectId, "reviews");
    },
    [handleProjectFeatureSelect],
  );

  const issueLinksSetting = snapshot.settings[APP_SETTING_KEYS.projectForgeIssueLinks];
  /** Lets run and chat headers lead back to the issue they were started for. */
  const forgeIssueLinks = useMemo<ForgeIssueLinksContextValue>(() => {
    const byTarget = new Map<string, ForgeIssueLinkTarget>();
    for (const [projectId, links] of Object.entries(parseProjectForgeIssueLinksSetting(issueLinksSetting))) {
      for (const link of links) byTarget.set(`${link.kind}:${forgeIssueWorkLinkTargetId(link)}`, { projectId, link });
    }
    return {
      find: (kind, targetId) => byTarget.get(`${kind}:${targetId}`) ?? null,
      open: ({ projectId, link }) => openProjectForgeRequest({ projectId, prUrl: link.issueUrl }),
    };
  }, [issueLinksSetting, openProjectForgeRequest]);

  const handleLandingSelect = useCallback(async () => {
    setLandingSelected(true);
    setAllRunsSelected(false);
    setBookmarksSelected(false);
    setChatsSelected(false);
    setSettingsOpen(false);
    clearRunSelectionState(null);
    if (!buildwarden) {
      return;
    }
    await runNavigationEffects(async () => {
      await leaveSelectedRun();
      await loadSnapshot();
    });
  }, [buildwarden, clearRunSelectionState, leaveSelectedRun, loadSnapshot, runNavigationEffects]);

  const handleAllRunsSelect = useCallback(async () => {
    setLandingSelected(false);
    setAllRunsSelected(true);
    setBookmarksSelected(false);
    setChatsSelected(false);
    setSettingsOpen(false);
    setSelectedBookmark(null);
    setSelectedChat(null);
    clearRunSelectionState(null);
    if (!buildwarden) {
      return;
    }
    await runNavigationEffects(async () => {
      await leaveSelectedRun();
      await loadSnapshot();
    });
  }, [buildwarden, clearRunSelectionState, leaveSelectedRun, loadSnapshot, runNavigationEffects]);

  const handleUsageSelect = useCallback(async () => {
    setHomeTab("usage");
    await handleLandingSelect();
  }, [handleLandingSelect]);

  const handleLimitsSelect = useCallback(async () => {
    setHomeTab("limits");
    await handleLandingSelect();
  }, [handleLandingSelect]);

  const handleBookmarksSelect = useCallback(() => {
    queueLeaveSelectedRun();
    setBookmarksSelected(true);
    setAllRunsSelected(false);
    setChatsSelected(false);
    setSelectedBookmark(null);
    setSelectedChat(null);
    setLandingSelected(false);
    setSettingsOpen(false);
    clearRunSelectionState(null);
  }, [clearRunSelectionState, queueLeaveSelectedRun]);

  const handleChatsSelect = useCallback(() => {
    queueLeaveSelectedRun();
    setChatsSelected(true);
    setAllRunsSelected(false);
    setBookmarksSelected(false);
    setSelectedBookmark(null);
    setSelectedChat(null);
    setLandingSelected(false);
    setSettingsOpen(false);
    clearRunSelectionState(null);
  }, [clearRunSelectionState, queueLeaveSelectedRun]);

  const chatDetailRef = useLatestRef(chatDetail);
  const openSettingsPage = useCallback(() => {
    if (!buildwarden.capabilities.settings && !instanceContext) return;
    setSettingsPreviousPage({
      landingSelected,
      allRunsSelected,
      bookmarksSelected,
      chatsSelected,
      projectPageTab,
      selectedBookmark,
      selectedChat,
      chatDetail: chatDetailRef.current,
      selectedRunId,
      runDetail: runDetailRef.current,
      openRunPanes,
      focusedRunPane,
      runDetailsById: runDetailsByIdRef.current,
    });
    queueLeaveSelectedRun();
    setSettingsOpen(true);
    setLandingSelected(false);
    setAllRunsSelected(false);
    setBookmarksSelected(false);
    setChatsSelected(false);
    setSelectedBookmark(null);
    setSelectedChat(null);
    clearRunSelectionState(null);
  }, [
    buildwarden.capabilities.settings,
    instanceContext,
    allRunsSelected,
    bookmarksSelected,
    chatDetailRef,
    chatsSelected,
    clearRunSelectionState,
    focusedRunPane,
    landingSelected,
    openRunPanes,
    projectPageTab,
    queueLeaveSelectedRun,
    runDetailRef,
    runDetailsByIdRef,
    selectedBookmark,
    selectedChat,
    selectedRunId,
  ]);

  const handleSettingsBack = useCallback(() => {
    setSettingsOpen(false);
    if (settingsPreviousPage) {
      const previousOwner = parseScopedId(settingsPreviousPage.selectedChat?.id ?? snapshot.selectedProjectId)?.instanceId;
      if (previousOwner) instanceContext?.selectInstance(previousOwner);
      setLandingSelected(settingsPreviousPage.landingSelected);
      setAllRunsSelected(settingsPreviousPage.allRunsSelected);
      setBookmarksSelected(settingsPreviousPage.bookmarksSelected);
      setChatsSelected(settingsPreviousPage.chatsSelected);
      setProjectPageTab(settingsPreviousPage.projectPageTab);
      setSelectedBookmark(settingsPreviousPage.selectedBookmark);
      setSelectedChat(settingsPreviousPage.selectedChat);
      if (settingsPreviousPage.chatDetail) seedChatDetail(settingsPreviousPage.chatDetail);
      setSelectedRunId(settingsPreviousPage.selectedRunId);
      setRunDetail(settingsPreviousPage.runDetail);
      setOpenRunPanes(settingsPreviousPage.openRunPanes);
      openRunPanesRef.current = settingsPreviousPage.openRunPanes;
      setFocusedRunPane(settingsPreviousPage.focusedRunPane);
      setRunDetailsById(settingsPreviousPage.runDetailsById);
      // Run detail reports whether validation is available, and only the selected run reloads by itself.
      for (const { runId } of getOpenRunPaneEntries(settingsPreviousPage.openRunPanes)) {
        if (runId !== settingsPreviousPage.selectedRunId) void loadRunDetailForRun(runId).catch(() => undefined);
      }
      if (settingsPreviousPage.selectedRunId && typeof settingsPreviousPage.selectedRunId === "string") {
        selectedRunIdRef.current = settingsPreviousPage.selectedRunId;
        void setFocusedRunSelection(
          settingsPreviousPage.focusedRunPane,
          settingsPreviousPage.selectedRunId,
          settingsPreviousPage.runDetail?.run.projectId,
        ).catch((caught) => {
          setError(caught instanceof Error ? caught.message : "Unexpected error");
        });
      }
      setSettingsPreviousPage(null);
      return;
    }
    setLandingSelected(true);
    setAllRunsSelected(false);
    setBookmarksSelected(false);
    setChatsSelected(false);
  }, [instanceContext, loadRunDetailForRun, openRunPanesRef, snapshot.selectedProjectId, seedChatDetail, selectedRunIdRef, setFocusedRunSelection, settingsPreviousPage]);

  const toggleUiTheme = useCallback(
    () =>
      handleAction(async () => {
        if (!buildwarden) {
          throw new Error("The Electron desktop bridge is unavailable.");
        }
        const next = getDefaultDesignScheme(designScheme.mode === "dark" ? "light" : "dark");
        await buildwarden.setAppSetting(APP_SETTING_KEYS.designScheme, serializeDesignScheme(next));
        await buildwarden.setAppSetting(APP_SETTING_KEYS.uiTheme, next.mode);
        await buildwarden.setAppSetting(APP_SETTING_KEYS.darkMode, uiThemeToLegacyDarkMode(next.mode));
        await loadSnapshot();
      }),
    [buildwarden, designScheme.mode, handleAction, loadSnapshot],
  );

  useEffect(() => {
    if (!buildwarden) {
      return;
    }

    return buildwarden.onAppMenuCommand((command) => {
      if (command === "go-home") {
        void handleLandingSelect();
        return;
      }

      if (command === "new-chat") {
        handleChatsSelect();
        return;
      }

      if (command === "open-settings") {
        openSettingsPage();
        return;
      }

      if (command === "toggle-dark-mode") {
        void toggleUiTheme();
        return;
      }

      if (command === "new-agent-run") {
        const targetProjectId = runProjectId || selectedProject?.project.id || snapshot.projects[0]?.project.id || "";
        if (targetProjectId) {
          void handleProjectSelect(targetProjectId);
        } else {
          setSettingsOpen(true);
          setLandingSelected(false);
          setAllRunsSelected(false);
          setBookmarksSelected(false);
          setChatsSelected(false);
        }
      }
    });
  }, [buildwarden, handleChatsSelect, handleLandingSelect, handleProjectSelect, openSettingsPage, runProjectId, selectedProject, snapshot.projects, toggleUiTheme]);

  useEffect(() => {
    if (!buildwarden) {
      return;
    }
    return buildwarden.onProjectForgeRequestOpen((payload: ProjectForgeRequestOpenPayload) => {
      if (!payload.projectId || !payload.prUrl) {
        return;
      }
      openProjectForgeRequest(payload);
    });
  }, [buildwarden, openProjectForgeRequest]);

  useEffect(() => {
    if (!buildwarden) {
      return;
    }
    return buildwarden.onProjectForgeRequestNotification((payload) => {
      if (!payload.projectId || !payload.prUrl) {
        return;
      }
      const id = `${payload.projectId}:${payload.prUrl}`;
      setProjectForgeRequestToasts((current) => addProjectForgeRequestToast(current, { ...payload, id }));
    });
  }, [buildwarden]);

  useEffect(() => {
    if (!buildwarden) {
      return;
    }
    return buildwarden.onProjectTaskChanged(() => {
      scheduleSnapshotRefresh();
    });
  }, [buildwarden, scheduleSnapshotRefresh]);

  useEffect(() => {
    if (!buildwarden) {
      return;
    }
    const collectOpenRunIds = () => {
      const ids = new Set(getOpenRunPaneEntries(openRunPanesRef.current).map((entry) => entry.runId));
      if (selectedRunIdRef.current) ids.add(selectedRunIdRef.current);
      return ids;
    };
    const unsubscribeSettings = buildwarden.onAppSettingsChanged(() => {
      void loadSnapshot();
      recentRunDetailsRef.current.clear();
      for (const id of collectOpenRunIds()) void loadRunDetailForRun(id).catch((caught: unknown) => setError(String(caught)));
    });
    const unsubscribeReconnected = buildwarden.onLiveStreamReconnected?.(() => {
      void loadSnapshot();
      recentRunDetailsRef.current.clear();
      // Preserve expanded earlier turns on reconnect instead of resetting to the default page.
      for (const id of collectOpenRunIds()) {
        void refreshOpenRunDetailForEvent(id, { refreshDiff: true }).catch((caught: unknown) => setError(String(caught)));
      }
    });
    return () => {
      unsubscribeSettings();
      unsubscribeReconnected?.();
    };
  }, [buildwarden, loadSnapshot, loadRunDetailForRun, openRunPanesRef, refreshOpenRunDetailForEvent, selectedRunIdRef]);

  const addRunToBookmarks = async (runId: string) => {
    if (!buildwarden) return;
    await buildwarden.addBookmark(runId);
    await loadSnapshot();
  };

  const removeRunFromBookmarks = async (runId: string) => {
    if (!buildwarden) return;
    await buildwarden.removeBookmark(runId);
    await loadSnapshot();
  };

  const removeBookmarkById = async (bookmarkId: string) => {
    if (!buildwarden) return;
    await buildwarden.removeBookmarkById(bookmarkId);
    await loadSnapshot();
  };

  const removeChatBookmarkById = async (bookmarkId: string) => {
    if (!buildwarden) return;
    await buildwarden.removeChatBookmarkById(bookmarkId);
    await loadSnapshot();
  };

  const createChat = async (input: {
    prompt: string;
    modelId: string;
    attachments?: ChatAttachmentPayload[];
    reasoningEffort?: string;
    anthropicEffort?: string;
    executionOptions?: ProviderExecutionOptions;
    forgeIssue?: ForgeIssueReference;
  }, options: { quiet?: boolean } = {}) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      let model = snapshot.models.find((m) => m.id === input.modelId);
      if (!model) {
        const next = await buildwarden.refreshSnapshot();
        model = next.models.find((m) => m.id === input.modelId);
      }
      if (!model) {
        throw new Error("Select a model in Settings before starting a chat.");
      }
      const chat = await buildwarden.createChat({
        providerAccountId: model.providerAccountId,
        modelId: input.modelId,
        prompt: input.prompt,
        attachments: input.attachments,
        reasoningEffort: input.reasoningEffort,
        anthropicEffort: input.anthropicEffort,
        executionOptions: input.executionOptions,
        ...(input.forgeIssue ? { forgeIssue: input.forgeIssue } : {}),
      });
      setSnapshot((current) => applyLiveChatToSnapshot(current, chat));
      setChatsSelected(true);
      setBookmarksSelected(false);
      setSelectedChat(chat);
      const trimmedPrompt = input.prompt.trim();
      const optimisticStep = {
        id: `optimistic-initial-${chat.id}`,
        chatId: chat.id,
        eventType: "log" as const,
        title: "Initial message",
        content: trimmedPrompt || "(no text)",
        metadataJson: JSON.stringify({
          source: "user",
          commandType: "initial",
          modelId: chat.modelId,
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        }),
        createdAt: chat.createdAt,
      };
      seedChatDetail({ chat, steps: [optimisticStep] });
      scheduleSnapshotRefresh();
    }, { rethrow: true, ...options });
  };

  const handleChatSelect = useCallback((chat: Pick<ChatRecord, "id">) => {
    const owner = parseScopedId(chat.id)?.instanceId;
    if (owner) instanceContext?.selectInstance(owner);
    setSelectedChat({ id: chat.id });
  }, [instanceContext]);

  const followUpChat = async (
    chatId: string,
    prompt: string,
    options?: FollowUpChatOptions,
  ) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }
      await buildwarden.followUpChat(chatId, prompt, options);
    }, { rethrow: true, quiet: true });
    // A refresh failure does not mean the message failed to send.
    await handleAction(async () => {
      scheduleSnapshotRefresh();
      await refreshChatDetail(chatId);
    });
  };

  const deleteChat = async (chatId: string) => {
    if (!buildwarden) return;
    await buildwarden.deleteChat(chatId);
    forgetChatDetails([chatId]);
    setSelectedChat((current) => current?.id === chatId ? null : current);
    await loadSnapshot();
  };

  const cancelChat = async (chatId: string) => {
    if (!buildwarden) return;
    await buildwarden.cancelChat(chatId);
    await loadSnapshot();
    await refreshChatDetail(chatId);
  };

  const handleRunSelect = useCallback(async (projectId: string, runId: string) => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return;
    }

    setLandingSelected(false);
    setAllRunsSelected(false);
    setBookmarksSelected(false);
    setChatsSelected(false);
    setSettingsOpen(false);
    setSelectedBookmark(null);
    setSelectedChat(null);
    setRunProjectId(projectId);
    setOpenRunPanes({ left: runId });
    openRunPanesRef.current = { left: runId };
    setFocusedRunPane("left");
    // Seed from the recent-run cache so reopening a run renders immediately
    // while loadRunDetail fetches the current state.
    const cachedDetail = getCachedRunDetail(runId);
    setRunDetailsById(cachedDetail ? { [runId]: cachedDetail } : {});
    handledSelectedRunLoadRef.current = runId;
    setSelectedRunId(runId);
    selectedRunIdRef.current = runId;
    setRunDetail(cachedDetail);

    const runActivateAndSnapshot = async () => {
      if (selectedRunId && selectedRunId !== runId) {
        await leaveSelectedRun();
      }
      await buildwarden.activateRun(runId);
    };

    Promise.allSettled([enqueueNavigationEffects(runActivateAndSnapshot), loadRunDetail(runId, { skipDiffSummary: true })])
      .then(async (results) => {
        await loadDiffSummaryForOpenRun(runId);
        const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (rejected) {
          throw rejected.reason;
        }
      })
      .catch((caught) => {
        setError(caught instanceof Error ? caught.message : "Unexpected error");
      });
  }, [buildwarden, enqueueNavigationEffects, getCachedRunDetail, leaveSelectedRun, loadDiffSummaryForOpenRun, loadRunDetail, openRunPanesRef, selectedRunId, selectedRunIdRef]);

  const reviewChildRun = useCallback((projectId: string, childRunId: string) => {
    updateRunWorkspaceLayout(childRunId, (current) => ({
      ...current,
      visiblePanels: {
        ...current.visiblePanels,
        diff: true,
      },
    }));
    void handleRunSelect(projectId, childRunId);
  }, [handleRunSelect, updateRunWorkspaceLayout]);

  const resolveDeepLinkTarget = useResolveDeepLink(snapshot);
  const deepLinkRequestRef = useRef(0);
  /** Links only navigate: a run (optionally with a panel shown), a chat, or a project overview. */
  const openDeepLink = useCallback(async (target: DeepLinkTarget) => {
    const request = ++deepLinkRequestRef.current;
    const resolved = await resolveDeepLinkTarget(target);
    // A link opened while this one was still resolving wins; never navigate away from it.
    if (request !== deepLinkRequestRef.current) return;
    if (!resolved) {
      setError(`That ${target.kind} link points to a ${target.kind} that no longer exists${instanceContext ? " or is not on a connected instance" : ""}.`);
      return;
    }
    if (resolved.kind === "run") {
      const panel = resolved.segment && resolved.segment !== "files" ? resolved.segment : null;
      if (panel) {
        updateRunWorkspaceLayout(resolved.runId, (current) => ({ ...current, visiblePanels: { ...current.visiblePanels, [panel]: true } }));
      }
      await handleRunSelect(resolved.projectId, resolved.runId);
    } else if (resolved.kind === "chat") {
      handleChatsSelect();
      handleChatSelect({ id: resolved.chatId });
    } else {
      await handleProjectSelect(resolved.projectId);
    }
  }, [handleChatSelect, handleChatsSelect, handleProjectSelect, handleRunSelect, instanceContext, resolveDeepLinkTarget, updateRunWorkspaceLayout]);
  const openDeepLinkRef = useLatestRef(openDeepLink);
  const navigateToDeepLink = useCallback((target: DeepLinkTarget) => {
    void openDeepLinkRef.current(target).catch((caught) => setError(caught instanceof Error ? caught.message : "Could not open the link."));
  }, [openDeepLinkRef]);
  // Project links resolve against the snapshot alone; a failed first load must not consume the link.
  useDeepLinkSources({ enabled: snapshotLoadedSuccessfully, onTarget: navigateToDeepLink });

  const openRunInSplitPane = useCallback(
    async (projectId: string, runId: string, targetPaneId?: RunPaneId) => {
      if (!selectedRunIdRef.current) {
        await handleRunSelect(projectId, runId);
        return;
      }

      const currentPanes = openRunPanesRef.current;
      const currentFocusedRunId = selectedRunIdRef.current;
      const existingPaneId = paneForOpenRunId(currentPanes, runId);
      if (existingPaneId) {
        if (runId === currentFocusedRunId) {
          return;
        }
        await setFocusedRunSelection(existingPaneId, runId, projectId);
        return;
      }

      if (runId === currentFocusedRunId) {
        return;
      }

      const openEntries = getOpenRunPaneEntries(currentPanes);
      let paneId: RunPaneId;
      if (openEntries.length <= 1) {
        paneId = currentPanes.left ? "right" : "left";
      } else {
        paneId = targetPaneId ?? (focusedRunPane === "left" ? "right" : "left");
      }

      const nextPanes: OpenRunPanes = { ...currentPanes, [paneId]: runId };
      for (const id of RUN_PANE_IDS) {
        if (id !== paneId && nextPanes[id] === runId) {
          delete nextPanes[id];
        }
      }
      setOpenRunPanes(nextPanes);
      await setFocusedRunSelection(paneId, runId, projectId);
    },
    [focusedRunPane, handleRunSelect, openRunPanesRef, selectedRunIdRef, setFocusedRunSelection],
  );

  const handleRunDragStart = useCallback((event: ReactDragEvent<HTMLButtonElement>, projectId: string, runId: string) => {
    const payload: RunDragPayload = { type: "buildwarden/run", projectId, runId };
    const serialized = JSON.stringify(payload);
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData(RUN_DRAG_MIME_TYPE, serialized);
    event.dataTransfer.setData("text/plain", serialized);
  }, []);

  const resolveRunPaneDropPreview = useCallback(
    (targetPaneId?: RunPaneId): RunPaneId | null => {
      const currentPanes = openRunPanesRef.current;
      const openEntries = getOpenRunPaneEntries(currentPanes);
      if (!selectedRunIdRef.current || openEntries.length === 0) {
        return null;
      }

      if (openEntries.length <= 1) {
        return currentPanes.left ? "right" : "left";
      }

      return targetPaneId ?? (focusedRunPane === "left" ? "right" : "left");
    },
    [focusedRunPane, openRunPanesRef, selectedRunIdRef],
  );

  const handleRunPaneDragOver = useCallback((event: ReactDragEvent<HTMLElement>, paneId?: RunPaneId) => {
    if (!selectedRunIdRef.current) {
      return;
    }
    if (!Array.from(event.dataTransfer.types).includes(RUN_DRAG_MIME_TYPE)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    const nextPreview = resolveRunPaneDropPreview(paneId);
    setRunPaneDropPreview((current) => (current === nextPreview ? current : nextPreview));
  }, [resolveRunPaneDropPreview, selectedRunIdRef]);

  const handleRunPaneDragLeave = useCallback((event: ReactDragEvent<HTMLElement>) => {
    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) {
      return;
    }

    setRunPaneDropPreview(null);
  }, []);

  const handleRunDropOnPane = useCallback(
    (event: ReactDragEvent<HTMLElement>, paneId?: RunPaneId) => {
      const payload = parseRunDragPayload(event);
      if (!payload) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      setRunPaneDropPreview(null);
      void openRunInSplitPane(payload.projectId, payload.runId, paneId).catch((caught) => {
        setError(caught instanceof Error ? caught.message : "Unexpected error");
      });
    },
    [openRunInSplitPane],
  );

  const openShellApprovalRun = useCallback(async (request: ShellApprovalRequestState) => {
    if (!buildwarden) {
      return;
    }

    const existingPaneId = paneForOpenRunId(openRunPanesRef.current, request.runId);
    if (existingPaneId) {
      focusRunPane(existingPaneId);
      return;
    }

    const target = getShellApprovalTarget(request);
    const knownProjectId = target?.project?.project.id ?? target?.run.projectId;
    if (knownProjectId) {
      await handleRunSelect(knownProjectId, request.runId);
      return;
    }

    try {
      const detail = await buildwarden.getRunDetail(request.runId);
      await handleRunSelect(detail.run.projectId, request.runId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unexpected error");
    }
  }, [buildwarden, focusRunPane, getShellApprovalTarget, handleRunSelect, openRunPanesRef]);

  const commandPaletteItems = useMemo<CommandPaletteItem[]>(
    () => {
      if (!commandPaletteOpen) return [];
      return buildCommandPaletteItems({
        snapshot,
        targetProjectId: runProjectId || selectedProject?.project.id || snapshot.projects[0]?.project.id || "",
        onSelectLanding: handleLandingSelect,
        onSelectAllRuns: handleAllRunsSelect,
        onOpenUsage: usageCostTrackingEnabled ? handleUsageSelect : undefined,
        onSelectChats: handleChatsSelect,
        onSelectBookmarks: handleBookmarksSelect,
        onOpenSettings: openSettingsPage,
        onSelectProject: handleProjectSelect,
        onSelectProjectFeature: handleProjectFeatureSelect,
        onSelectRun: handleRunSelect,
        onSelectChat: handleChatSelect,
        onToggleTheme: toggleUiTheme,
      }).filter((item) => {
        const projectId = item.id === "workspace-new-run"
          ? runProjectId || selectedProject?.project.id || snapshot.projects[0]?.project.id
          : snapshot.projects.find((entry) => item.id === `project-${entry.project.id}` ||
            item.id === `project-${entry.project.id}-branches` || item.id === `project-${entry.project.id}-reviews`)?.project.id;
        const itemReadOnly = instanceContext && projectId ? !instanceContext.clientForEntity(projectId).capabilities.mutations : readOnly;
        if (!itemReadOnly || (instanceContext && item.id === "workspace-settings")) return true;
        if (item.id === "workspace-settings" || item.id === "workspace-new-run") return false;
        if (item.section !== "Project") return true;
        return snapshot.projects.some((entry) => item.id === `project-${entry.project.id}`);
      });
    },
    [
      commandPaletteOpen,
      handleAllRunsSelect,
      handleUsageSelect,
      usageCostTrackingEnabled,
      handleBookmarksSelect,
      handleChatSelect,
      handleChatsSelect,
      handleProjectFeatureSelect,
      handleProjectSelect,
      handleRunSelect,
      handleLandingSelect,
      openSettingsPage,
      runProjectId,
      selectedProject?.project.id,
      snapshot,
      readOnly,
      instanceContext,
      toggleUiTheme,
    ],
  );

  const updateBooleanSetting = async (key: string, value: boolean) => {
    await handleAction(async () => {
      if (!buildwarden) {
        throw new Error("The Electron desktop bridge is unavailable.");
      }

      await buildwarden.setAppSetting(key, String(value));
      await loadSnapshot();
    });
  };

  // Rejects after reporting a failed save, so the page and the settings can take back the choice they showed ahead of it.
  const saveHomeLayout = async (next: HomeLayout) => {
    const value = serializeHomeLayout(next);
    await handleAction(() => buildwarden.setAppSetting(APP_SETTING_KEYS.homeLayout, value), { rethrow: true });
    // The write went through, so the app holds the saved layout from here on, also when the refresh
    // below fails. Home would otherwise show the old layout and write it back with the next chart choice.
    if (latestClient.current === buildwarden) {
      setSnapshot((current) => ({ ...current, settings: { ...current.settings, [APP_SETTING_KEYS.homeLayout]: value } }));
    }
    // A refresh failure does not mean the layout failed to save, so it is reported but does not reject.
    await handleAction(loadSnapshot);
  };

  const persistSidebarWidth = useCallback(
    (width: number) => {
      const nextWidth = clampSidebarWidth(width);
      setSidebarWidth(nextWidth);
      if (!buildwarden) {
        return;
      }
      void buildwarden.setAppSetting(APP_SETTING_KEYS.sidebarWidth, String(nextWidth)).catch((caught) => {
        setError(caught instanceof Error ? caught.message : "Could not save sidebar width.");
      });
    },
    [buildwarden],
  );

  const keyboardShortcuts = useMemo(
    () => parseKeyboardShortcuts(snapshot.settings[APP_SETTING_KEYS.keyboardShortcuts]),
    [snapshot.settings],
  );

  const shellAllowlistExtraText = useMemo(
    () => parseShellAllowlistExtraSetting(snapshot.settings[APP_SETTING_KEYS.shellAllowlistExtra]).join("\n"),
    [snapshot.settings],
  );
  const {
    integratedSkillsCatalog,
    globallyDisabledIntegratedSkillIds,
    projectActiveSkillsByProjectId,
    projectLabSettingsByProjectId,
    enabledIntegratedSkills,
    updateGloballyDisabledIntegratedSkills,
    updateProjectActiveSkills,
    updateProjectLabSettings,
  } = useSkillsSettings({
    buildwarden,
    snapshotSettings: snapshot.settings,
    loadSnapshot,
    enabled: settingsOpen || (!landingSelected && !bookmarksSelected && !allRunsSelected),
  });

  const updateShellAllowlistExtra = useCallback(
    async (text: string) => {
      if (!buildwarden) {
        return;
      }
      const lines = text
        .split(/\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      await buildwarden.setAppSetting(APP_SETTING_KEYS.shellAllowlistExtra, JSON.stringify(lines));
      await loadSnapshot();
    },
    [buildwarden, loadSnapshot],
  );

  const followUpDelivery = parseFollowUpDeliverySetting(snapshot.settings[APP_SETTING_KEYS.followUpDelivery]);
  const updateFollowUpDelivery = useCallback(
    async (value: FollowUpDelivery) => {
      if (!buildwarden) return;
      await buildwarden.setAppSetting(APP_SETTING_KEYS.followUpDelivery, value);
      await loadSnapshot();
    },
    [buildwarden, loadSnapshot],
  );

  const updateKeyboardShortcut = useCallback(
    async (id: KeyboardShortcutId, value: string) => {
      if (!buildwarden) return;
      const current = parseKeyboardShortcuts(snapshot.settings[APP_SETTING_KEYS.keyboardShortcuts]);
      const next = { ...current, [id]: value };
      await buildwarden.setAppSetting(APP_SETTING_KEYS.keyboardShortcuts, JSON.stringify(next));
      await loadSnapshot();
    },
    [buildwarden, loadSnapshot, snapshot.settings],
  );

  const openAppMenuSection = useCallback(
    async (section: AppMenuSection, anchor: HTMLButtonElement) => {
      if (!buildwarden) {
        return;
      }
      const rect = anchor.getBoundingClientRect();
      await buildwarden.showAppMenu(section, Math.round(rect.left), Math.round(rect.bottom));
    },
    [buildwarden],
  );

  const deleteProject = async (projectId: string) => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return;
    }

    const deletedRunIds = snapshot.projects.find((project) => project.project.id === projectId)?.runs.map((run) => run.id) ?? [];

    const confirmed = await requestConfirmation({
      title: "Remove project",
      message:
        "Remove this project from BuildWarden? Its runs, their history, and the worktrees BuildWarden created for them are deleted. Your own folder stays untouched.",
      confirmLabel: "Remove project",
      confirmVariant: "danger",
    });

    if (!confirmed) {
      return;
    }

    await handleAction(async () => {
      await buildwarden.deleteProject(projectId);
      setRunBrowserSessions((current) => {
        const next = { ...current };
        for (const runId of deletedRunIds) {
          delete next[runId];
        }
        return next;
      });
      setRunTerminalOpenLinksInApp((current) => {
        const next = { ...current };
        for (const runId of deletedRunIds) {
          delete next[runId];
        }
        return next;
      });
      removeRunWorkspaceLayoutsForRuns(deletedRunIds);
      clearRunSelectionState();
      await loadSnapshot();
    });
  };

  const deleteRuns = useCallback(async (runs: RunListItem[]): Promise<boolean> => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return false;
    }

    const requestedRuns = [...new Map(runs.map((run) => [run.id, run])).values()];
    if (requestedRuns.length === 0) {
      return true;
    }
    if (requestedRuns.some((run) => pendingDeleteRunIds[run.id])) {
      return false;
    }

    let requestedImpacts: RunDeletionImpact[];
    try {
      requestedImpacts = await Promise.all(requestedRuns.map((run) => buildwarden.getRunDeletionImpact(run.id)));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not inspect the run deletion impact.");
      return false;
    }

    // Selecting both an orchestration coordinator and one of its children must
    // result in exactly one cascade deletion, initiated through the coordinator.
    const deletionPlan = buildRunDeletionPlan(requestedImpacts);
    const {
      impacts: deletionImpacts,
      affectedRunIds,
      runningRunIds,
      ownedDirectories,
      branches,
      artifactPaths,
      lockedOrMissingPaths,
    } = deletionPlan;
    if ([...affectedRunIds].some((runId) => pendingDeleteRunIds[runId])) {
      return false;
    }

    const singleRun = requestedRuns.length === 1 ? requestedRuns[0] : null;
    const singleImpact = deletionImpacts.length === 1 ? deletionImpacts[0] : null;
    const isSingleCascade = singleRun != null && singleImpact?.orchestrationId != null;
    const impactSummary = singleRun && singleImpact
      ? isSingleCascade
        ? [
            `This permanently deletes the coordinator and ${Math.max(0, singleImpact.runIds.length - 1)} child run(s).`,
            `${singleImpact.runningRunIds.length} process(es) will be cancelled.`,
            `${singleImpact.ownedDirectories.length} owned workspace(s), ${singleImpact.branches.length} branch(es), and ${singleImpact.artifactPaths.length} orchestration artifact path(s) will be removed.`,
            singleImpact.lockedOrMissingPaths.length
              ? `${singleImpact.lockedOrMissingPaths.length} path(s) are currently unavailable and may require a cleanup retry.`
              : "Every owned path and database row must be verified removed before deletion succeeds.",
            singleRun.workspaceType === "local"
              ? "The original repository and previously adopted project changes are never deleted."
              : "",
            "Child cleanup is mandatory and cannot be deselected.",
          ].filter(Boolean).join("\n\n")
        : singleRun.workspaceType === "local"
          ? "Delete this local run and remove its logs, diff history, and persisted run data? Repository files will not be deleted."
          : "Delete this run, its worktree, logs, diff history, and persisted run data?"
      : [
          `Permanently delete ${requestedRuns.length} selected runs${affectedRunIds.size !== requestedRuns.length ? ` and all ${affectedRunIds.size} affected runs` : ""}?`,
          `${runningRunIds.size} active process(es) will be cancelled.`,
          `${ownedDirectories.size} app-owned workspace(s), ${branches.size} branch(es), and ${artifactPaths.size} orchestration artifact path(s) will be removed.`,
          lockedOrMissingPaths.size
            ? `${lockedOrMissingPaths.size} path(s) are currently unavailable and may require a cleanup retry.`
            : "All related logs, history, bookmarks, checkpoints, chats, and persisted run data will be removed.",
          "Original project repositories are never deleted.",
        ].join("\n\n");
    const confirmed = await requestConfirmation({
      title: singleRun
        ? isSingleCascade ? "Delete orchestration and all children" : "Delete run"
        : `Delete ${requestedRuns.length} selected runs`,
      message: impactSummary,
      impactItems: singleRun ? undefined : [
        { label: "Agent runs", count: affectedRunIds.size },
        { label: "Active processes", count: runningRunIds.size },
        { label: "Owned workspaces", count: ownedDirectories.size },
        { label: "Branches", count: branches.size },
        { label: "Orchestration artifacts", count: artifactPaths.size },
      ],
      confirmLabel: singleRun ? isSingleCascade ? "Delete orchestration" : "Delete run" : "Delete selected runs",
      confirmVariant: "danger",
    });

    if (!confirmed) {
      return false;
    }

    setPendingDeleteRunIds((current) => {
      const next = { ...current };
      for (const runId of affectedRunIds) next[runId] = true;
      return next;
    });

    const successfullyDeletedRunIds = new Set<string>();
    let deletionFailure: unknown = null;
    try {
      for (const [index, impact] of deletionImpacts.entries()) {
        try {
          await buildwarden.deleteRun(deletionPlan.targetRunIds[index]);
          for (const runId of impact.runIds) successfullyDeletedRunIds.add(runId);
        } catch (caught) {
          deletionFailure = caught;
          break;
        }
      }

      if (successfullyDeletedRunIds.size > 0) {
        const wasViewingDeletedRun = typeof selectedRunId === "string" && successfullyDeletedRunIds.has(selectedRunId);
        const nextPanes = removeRunIdsFromOpenPanes(openRunPanesRef.current, successfullyDeletedRunIds);
        const remainingRunId = firstOpenRunId(nextPanes);
        const remainingPaneId = remainingRunId ? paneForOpenRunId(nextPanes, remainingRunId) ?? "left" : "left";
        purgeDeletedRunState([...successfullyDeletedRunIds]);
        if (wasViewingDeletedRun && remainingRunId) {
          try {
            await setFocusedRunSelection(remainingPaneId, remainingRunId);
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : "The remaining open run could not be restored.");
          }
        } else if (wasViewingDeletedRun) {
          setFocusedRunPane("left");
        }
      }

      if (deletionFailure) {
        setError(deletionFailure instanceof Error ? deletionFailure.message : "Could not delete all selected runs.");
      }
      try {
        await loadSnapshot();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Could not refresh runs after deletion.");
      }
    } finally {
      setPendingDeleteRunIds((current) => {
        const next = { ...current };
        for (const runId of affectedRunIds) delete next[runId];
        return next;
      });
    }

    return deletionFailure == null;
  }, [buildwarden, loadSnapshot, openRunPanesRef, pendingDeleteRunIds, purgeDeletedRunState, requestConfirmation, selectedRunId, setFocusedRunSelection]);

  const deleteRun = useCallback(async (run: RunListItem) => {
    await deleteRuns([run]);
  }, [deleteRuns]);

  const deleteProviderAccount = async (providerAccountId: string) => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return;
    }

    const confirmed = await requestConfirmation({
      title: "Delete provider",
      message: "Delete this provider and its models from BuildWarden? Providers referenced by existing runs cannot be deleted.",
      confirmLabel: "Delete provider",
      confirmVariant: "danger",
    });

    if (!confirmed) {
      return;
    }

    await handleAction(async () => {
      await buildwarden.deleteProviderAccount(providerAccountId);
      await loadSnapshot();
    });
  };

  const deleteModel = async (modelId: string) => {
    if (!buildwarden) {
      setError("The Electron desktop bridge is unavailable.");
      return;
    }

    let deletionImpact: ModelDeletionImpact;
    try {
      deletionImpact = await buildwarden.getModelDeletionImpact(modelId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not inspect the model deletion impact.");
      return;
    }
    const relatedObjectCount =
      deletionImpact.runCount +
      deletionImpact.chatCount +
      deletionImpact.projectInsightCount +
      deletionImpact.projectLabThreadCount +
      deletionImpact.projectLoopCount +
      deletionImpact.orchestrationCount +
      (deletionImpact.automationCount ?? 0);
    const confirmed = await requestConfirmation({
      title: "Delete model",
      message: relatedObjectCount > 0
        ? `Permanently delete ${deletionImpact.modelDisplayName} and all related data? App-owned run workspaces and files will also be removed.`
        : `Permanently delete ${deletionImpact.modelDisplayName}? This model has no related data.`,
      impactItems: [
        { label: "Agent runs", count: deletionImpact.runCount },
        { label: "Chats", count: deletionImpact.chatCount },
        { label: "Project insights", count: deletionImpact.projectInsightCount },
        { label: "Project Lab threads", count: deletionImpact.projectLabThreadCount },
        { label: "Project loops", count: deletionImpact.projectLoopCount },
        { label: "Orchestrations", count: deletionImpact.orchestrationCount },
        { label: "Automations", count: deletionImpact.automationCount ?? 0 },
      ],
      confirmLabel: "Delete model",
      confirmVariant: "danger",
    });

    if (!confirmed) {
      return;
    }

    await handleAction(async () => {
      await buildwarden.deleteModel(modelId);
      const deletedChatIds = new Set(deletionImpact.chatIds);
      purgeDeletedRunState(deletionImpact.runIds);
      setSelectedChat((current) => current && deletedChatIds.has(current.id) ? null : current);
      forgetChatDetails([...deletedChatIds]);
      setSettingsPreviousPage((current) => current
        ? reconcileSettingsPreviousPageAfterModelDeletion(current, deletionImpact.runIds, deletionImpact.chatIds)
        : current);
      await loadSnapshot();
    });
  };

  useEffect(() => {
    const handleKeyDown = createAppKeyboardShortcutHandler({
      shortcuts: parseKeyboardShortcuts(snapshot.settings[APP_SETTING_KEYS.keyboardShortcuts]),
      snapshotProjects: snapshot.projects,
      welcomeOpen,
      commandPaletteOpen,
      settingsOpen,
      bookmarksSelected,
      chatsSelected,
      selectedRunId,
      runDetailRun: runDetail?.run ?? null,
      runProjectId,
      openCommandPalette: () => setCommandPaletteOpen(true),
      closeSettings: handleSettingsBack,
      openSettings: openSettingsPage,
      goHome: () => void handleLandingSelect(),
      toggleSidebar: () => setSidebarCollapsed((current) => !current),
      selectRun: (projectId, runId) => void handleRunSelect(projectId, runId),
      openProject: (projectId) => void handleProjectSelect(projectId),
      deleteRun: (run) => void deleteRun(run),
      cancelRun: (run) => void cancelRun(run),
    });

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    snapshot.settings,
    snapshot.projects,
    welcomeOpen,
    commandPaletteOpen,
    settingsOpen,
    bookmarksSelected,
    chatsSelected,
    selectedRunId,
    runDetail?.run,
    runProjectId,
    deleteRun,
    cancelRun,
    handleSettingsBack,
    handleProjectSelect,
    handleLandingSelect,
    handleRunSelect,
    openSettingsPage,
  ]);

  useEffect(() => {
    if (!snapshotLoadedSuccessfully) return;
    applyDesignSchemeToDocument(designScheme);
  }, [designScheme, snapshotLoadedSuccessfully]);

  // The background image is kept by the host and fetched only when the design references one.
  const designBackgroundToken = designScheme.customization?.background?.image ?? null;
  useEffect(() => {
    if (!snapshotLoadedSuccessfully || !designBackgroundToken) return;
    let cancelled = false;
    void buildwarden.getDesignBackgroundImage()
      .then((image) => { if (!cancelled) applyDesignBackgroundImage(image?.token === designBackgroundToken ? image : null); })
      .catch(() => { if (!cancelled) applyDesignBackgroundImage(null); });
    return () => { cancelled = true; };
  }, [buildwarden, designBackgroundToken, snapshotLoadedSuccessfully]);

  useEffect(() => {
    const clearRunPaneDropPreview = () => setRunPaneDropPreview(null);
    window.addEventListener("dragend", clearRunPaneDropPreview);
    window.addEventListener("drop", clearRunPaneDropPreview);
    return () => {
      window.removeEventListener("dragend", clearRunPaneDropPreview);
      window.removeEventListener("drop", clearRunPaneDropPreview);
    };
  }, []);

  const renderRunPaneDropPreviewTile = (paneId: RunPaneId) => (
    <div
      key={`drop-preview-${paneId}`}
      className="relative flex min-h-[400px] min-w-0 flex-1 overflow-hidden rounded-lg border border-dashed border-[var(--ec-accent-ring)] bg-[var(--ec-panel-soft)] p-1.5"
      onDragOver={(event) => handleRunPaneDragOver(event, paneId)}
      onDrop={(event) => handleRunDropOnPane(event, paneId)}
    >
      <RunPaneDropPreviewOverlay paneId={paneId} mode="tile" />
    </div>
  );

  const renderRunPane = (entry: (typeof openRunPaneDetails)[number]) => {
    const paneDetail = entry.detail;
    const paneRun = paneDetail?.run ?? findProjectRun(snapshot.projects, entry.runId)?.run ?? null;
    const isFocused = selectedRunId === entry.runId && focusedRunPane === entry.paneId;
    const paneDropPreviewActive = runPaneDropPreview === entry.paneId;
    const paneLayout = runWorkspaceLayoutsByRunId[entry.runId] ?? cloneDefaultRunWorkspaceLayoutPreference();
    const paneHasOrchestrationSurface = Boolean(
      paneRun &&
      (paneRun.delegationEnabled || paneDetail?.orchestration),
    );
    const paneHasCouncilSurface = hasCouncilSurface(paneDetail, canOperateRun(entry.runId));
    const resolvedPaneVisiblePanels = resolveRunWorkspacePanelVisibility(
      gateRunValidationPanel(isFocused
        ? {
            activity: runWorkspaceShowActivity,
            agents: runWorkspaceShowAgents,
            validation: runWorkspaceShowValidation,
            diff: runWorkspaceShowDiff,
            terminal: runWorkspaceShowTerminal,
            browser: runWorkspaceShowBrowser,
            processes: runWorkspaceShowProcesses,
            notes: runWorkspaceShowNotes,
            chat: runWorkspaceShowChat,
            "pull-request": runWorkspaceShowPullRequest && Boolean(paneRun?.forgeRequest),
          }
        : paneLayout.visiblePanels, paneHasCouncilSurface),
      buildwarden.capabilities,
    );
    const paneVisiblePanels = {
      ...resolvedPaneVisiblePanels,
      agents: resolvedPaneVisiblePanels.agents && paneHasOrchestrationSurface,
    };
    const paneSecondaryPosition = isFocused ? runWorkspaceSecondaryPosition : paneLayout.secondaryPanelPosition;
    const paneTokenUsage = paneDetail ? latestRunTokenUsage(paneDetail, runLiveUsageById[paneDetail.run.id]) : null;

    return (
      <div
        key={entry.paneId}
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col gap-1.5",
          "relative overflow-hidden",
          isSplitRunView &&
            "rounded-lg border bg-[var(--ec-panel)] p-1.5",
          (isSplitRunView || paneDropPreviewActive) && "rounded-lg border",
          isSplitRunView && (isFocused ? "border-[var(--ec-accent-ring)]" : "border-[var(--ec-border)]"),
          paneDropPreviewActive && "border-[var(--ec-accent)]",
        )}
        onPointerDownCapture={(event) => {
          if (event.target instanceof Element && event.target.closest("[data-run-pane-ignore-focus='true']")) {
            return;
          }
          if (!isFocused) {
            focusRunPane(entry.paneId);
          }
        }}
        onDragOver={(event) => handleRunPaneDragOver(event, entry.paneId)}
        onDrop={(event) => handleRunDropOnPane(event, entry.paneId)}
      >
        {paneRun ? (
          <RunDetailHeader
            run={paneRun}
            runDetail={paneDetail}
            tokenUsage={paneTokenUsage}
            busy={busy}
            pendingDelete={Boolean(pendingDeleteRunIds[paneRun.id])}
            configuredIdeKinds={configuredIdeKinds}
            canContinueRun={isRunContinuable(paneRun)}
            focused={isFocused}
            splitView={isSplitRunView}
            paneLabel={entry.paneId}
            runTimelineDensity={runTimelineDensity}
            onRunTimelineDensityChange={updateRunTimelineDensity}
            runPanelToggleItems={runPanelToggleItems}
            runWorkspaceVisiblePanelCount={runWorkspaceVisiblePanelCount}
            runPanelsMenuOpen={runPanelsMenuOpen}
            setRunPanelsMenuOpen={setRunPanelsMenuOpen}
            runPanelsMenuAnchorRef={runPanelsMenuAnchorRef}
            onToggleSidePanels={toggleRunSidePanels}
            sidePanelsOpen={runSidePanelsOpen}
            showSidePanelToggle={!titleBarNamesRun}
            headerStyle={designScheme.customization?.layout?.runHeader}
            headerItems={designScheme.customization?.layout?.runHeaderItems}
            modelLabelFor={runModelLabel}
            publishMenuOpen={publishMenuOpen}
            setPublishMenuOpen={setPublishMenuOpen}
            publishMenuAnchorRef={publishMenuAnchorRef}
            onCommitRun={commitRun}
            onRequestDiffSummary={loadDiffSummaryForOpenRun}
            onOpenPublishDialog={openPublishDialog}
            onOpenBranchPublishDialog={openBranchPublishDialog}
            onOpenInIde={openRunDetailInIde}
            onOpenFileManager={openRunDetailInFileManager}
            onOpenContinueRunDialog={openContinueRunDialog}
            onDeleteRun={deleteRun}
            onFocusSubagent={(subagentId) => setSubagentFocusRequest({ runId: paneRun.id, subagentId, nonce: Date.now() })}
            onClosePane={() => closeRunPane(entry.paneId)}
          />
        ) : null}

        {paneDetail?.run ? (
          // Only the focused pane reports to the status bar; other panes keep their own badges.
          <LazyPanelErrorBoundary resetKey={paneDetail.run.id} label="run pane">
          <StatusBarSlotsContext.Provider value={isFocused && statusBarVisible ? statusBarSlots : null}><InstanceScope entityId={paneDetail.run.id}><RunDetailPage
            className="min-h-0 min-w-0 flex-1"
            runDetail={paneDetail}
            busy={busy}
            modelOptions={modelsForEntity(paneDetail.run.id)}
            keyboardShortcuts={keyboardShortcuts}
            timelineDensity={runTimelineDensity}
            tokenUsage={paneTokenUsage}
            subagentFocus={subagentFocusRequest?.runId === paneDetail.run.id ? subagentFocusRequest : null}
            showActivity={paneVisiblePanels.activity}
            showAgents={paneVisiblePanels.agents}
            showValidation={paneVisiblePanels.validation}
            showDiff={paneVisiblePanels.diff}
            showTerminal={paneVisiblePanels.terminal}
            showBrowser={paneVisiblePanels.browser}
            showProcesses={paneVisiblePanels.processes}
            showNotes={paneVisiblePanels.notes}
            showChat={paneVisiblePanels.chat}
            showPullRequest={paneVisiblePanels["pull-request"]}
            onRequestDiff={loadDiffForOpenRun}
            onLoadEarlierHistory={loadEarlierRunHistory}
            onFilePanelOpenChange={isFocused ? setRunFilePanelOpen : undefined}
            onTogglePanel={(panelId) => toggleRunWorkspacePanelForRun(
              paneDetail.run.id,
              panelId,
              paneDetail.worktreeUnavailable === true,
              paneHasOrchestrationSurface,
              paneHasCouncilSurface,
            )}
            secondaryPanelPosition={paneSecondaryPosition}
            onSecondaryPanelPositionChange={(position) => {
              if (isFocused) {
                setRunWorkspaceSecondaryPosition(position);
              }
              updateRunWorkspaceLayout(paneDetail.run.id, (current) => ({
                ...current,
                secondaryPanelPosition: position,
              }));
            }}
            tileOrder={paneLayout.tileOrder}
            tileLayout={paneLayout.tileLayout}
            onTileOrderChange={(next) => {
              updateRunWorkspaceLayout(paneDetail.run.id, (current) => ({
                ...current,
                tileOrder: next,
              }));
            }}
            onTileLayoutChange={(next) => {
              updateRunWorkspaceLayout(paneDetail.run.id, (current) => ({
                ...current,
                tileLayout: next,
              }));
            }}
            browserSession={runBrowserSessions[paneDetail.run.id] ?? DEFAULT_RUN_BROWSER_SESSION}
            terminalOpenLinksInApp={runTerminalOpenLinksInApp[paneDetail.run.id] !== false}
            onTerminalOpenLinksInAppChange={(enabled) =>
              setRunTerminalOpenLinksInApp((current) => ({
                ...current,
                [paneDetail.run.id]: enabled,
              }))
            }
            onBrowserSessionChange={(session) =>
              setRunBrowserSessions((current) => ({
                ...current,
                [paneDetail.run.id]: session,
              }))
            }
            onOpenBrowserUrl={(url) => openRunBrowserUrl(paneDetail.run.id, url)}
            onCancelRunShell={(run, toolCallId) => void cancelRunShell(run, toolCallId)}
            onCancelRun={(run) => void cancelRun(run)}
            onRewindRun={rewindRun}
            onForkRun={(run, stepId) => void forkRun(run, stepId)}
            onUndoRunToLastPrompt={(run) => void undoRunToLastPrompt(run)}
            onRecoverInterruptedRun={(run) => void recoverInterruptedRun(run)}
            onCreateProjectTask={(projectId, input) => createProjectTask(projectId, input)}
            onOpenChildRun={(childRunId) => void handleRunSelect(paneDetail.run.projectId, childRunId)}
            onReviewChildRun={(childRunId) => reviewChildRun(paneDetail.run.projectId, childRunId)}
            onFollowUpRun={(run, prompt, options) => followUpRun(run, prompt, options)}
            onQueueRunFollowUp={queueRunFollowUp}
            onUpdateRunFollowUpQueue={updateRunFollowUpQueue}
          /></InstanceScope></StatusBarSlotsContext.Provider>
          </LazyPanelErrorBoundary>
        ) : (
          <RunLoadPlaceholder
            className="flex-1"
            error={runDetailLoadErrors[entry.runId] ?? null}
            onRetry={() => loadRunDetailForRun(entry.runId)}
          />
        )}
        {paneDropPreviewActive ? <RunPaneDropPreviewOverlay paneId={entry.paneId} mode="replace" /> : null}
      </div>
    );
  };

  // Stable-identity props for the memoized Sidebar: without these, inline
  // closures would change identity every render and defeat the memo.
  const sidebarBookmarkedRunIds = useMemo(() => new Set(snapshot.bookmarks.map((b) => b.originalRunId)), [snapshot.bookmarks]);
  const runOrganizationAvailable = snapshot.runOrganization !== undefined;
  useEffect(() => {
    // Older remote hosts reject subscriptions containing unknown event types.
    if (!runOrganizationAvailable) return;
    // Every Project Lab change sends this too, so a burst of them reloads the snapshot once.
    return buildwarden.onRunOrganizationChanged?.(() => scheduleSnapshotRefresh());
  }, [buildwarden, runOrganizationAvailable, scheduleSnapshotRefresh]);
  const sidebarOnRunOrganizationChange = useStableCallback((organization: NonNullable<AppSnapshot["runOrganization"]>) => {
    setSnapshot((current) => ({ ...current, runOrganization: organization }));
  });
  const sidebarOnSelectLanding = useStableCallback(() => void handleLandingSelect());
  const sidebarOnSelectAllRuns = useStableCallback(() => void handleAllRunsSelect());
  const sidebarOnSelectBookmarks = useStableCallback(() => handleBookmarksSelect());
  const sidebarOnSelectChats = useStableCallback(() => handleChatsSelect());
  const sidebarOnSelectProject = useStableCallback((projectId: string) => handleProjectSelect(projectId));
  const sidebarOnSelectProjectFeature = useStableCallback(
    (projectId: string, tab: ProjectPageTab) => void handleProjectFeatureSelect(projectId, tab),
  );
  const sidebarOnSelectRun = useStableCallback((projectId: string, runId: string) => handleRunSelect(projectId, runId));
  const sidebarOnRunDragStart = useStableCallback(
    (event: ReactDragEvent<HTMLButtonElement>, projectId: string, runId: string) => handleRunDragStart(event, projectId, runId),
  );
  const sidebarOnReorderProjects = useStableCallback((projectIds: string[]) => void reorderProjects(projectIds));
  const sidebarOnAddRunToBookmarks = useStableCallback((_: string, runId: string) => void addRunToBookmarks(runId));
  const sidebarOnRemoveRunFromBookmarks = useStableCallback((runId: string) => void removeRunFromBookmarks(runId));
  const sidebarOnContinueRun = useStableCallback((projectId: string, runId: string) => {
    const project = snapshot.projects.find((p) => p.project.id === projectId);
    const run = [...(project?.runs ?? []), ...(project?.forLaterRuns ?? [])].find((candidate) => candidate.id === runId);
    if (run) {
      openContinueRunDialog(run);
    }
  });
  const sidebarOnDeleteRun = useStableCallback((projectId: string, runId: string) => {
    const project = snapshot.projects.find((p) => p.project.id === projectId);
    const run = project?.runs.find((r) => r.id === runId);
    if (run) {
      void deleteRun(run);
    }
  });
  const sidebarOnSetRunForLater = useStableCallback((_: string, runId: string) => void setRunForLater(runId));
  const sidebarOnOpenSettings = useStableCallback(() => openSettingsPage());
  const sidebarOnWidthCommit = useStableCallback((width: number) => persistSidebarWidth(width));
  const sidebarOnToggleCollapsed = useStableCallback(() => setSidebarCollapsed((current) => !current));
  const projectPageOnOpenProjectSettings = useStableCallback(() => {
    if (!selectedProject) {
      return;
    }
    void handleProjectFeatureSelect(selectedProject.project.id, "settings");
  });
  const renderSettingsContent = (): ReactNode => (
            <SettingsPage
              key={activeInstanceId ?? "local"}
              busy={busy}
              projects={snapshot.projects.filter((entry) => belongsToActiveInstance(entry.project.id))}
              projectName={projectName}
              projectPath={projectPath}
              projectFolderGitWarning={projectFolderGitWarning}
              providerLabel={providerLabel}
              providerType={providerType}
              providerFamily={providerFamily}
              apiKey={apiKey}
              codexBinaryPath={codexBinaryPath}
              codexHomePath={codexHomePath}
              detectedCodexBinaryPath={detectedCodexBinaryPath}
              claudeBinaryPath={claudeBinaryPath}
              claudeLaunchArgs={claudeLaunchArgs}
              claudeAutoCompactWindow={claudeAutoCompactWindow}
              detectedClaudeBinaryPath={detectedClaudeBinaryPath}
              cursorBinaryPath={cursorBinaryPath}
              cursorApiEndpoint={cursorApiEndpoint}
              acpCommand={acpCommand}
              acpEnv={acpEnv}
              detectedCursorBinaryPath={detectedCursorBinaryPath}
              detectedCursorMessage={detectedCursorMessage}
              providerBaseUrl={providerBaseUrl}
              providerConfigJson={providerConfigJson}
              providerAzureApiVersion={providerAzureApiVersion}
              selectedProviderId={selectedProviderId}
              modelId={modelId}
              modelDisplayName={modelDisplayName}
              modelBaseUrl={modelBaseUrl}
              autoCheckoutRunBranchOnOpen={autoCheckoutRunBranchOnOpen}
              autoReleaseRunBranchOnLeave={autoReleaseRunBranchOnLeave}
              worktreeStartFromRemoteBase={worktreeStartFromRemoteBase}
              sessionTitleSettings={{
                enabled: snapshot.settings[APP_SETTING_KEYS.sessionTitlesEnabled] !== "false",
                modelId: snapshot.settings[APP_SETTING_KEYS.sessionTitleModelId] ?? "",
                instructions: snapshot.settings[APP_SETTING_KEYS.sessionTitleInstructions] ?? "",
                models: activeModels.filter((model) => model.enabled),
                onChange: async (key, value) => { await buildwarden.setAppSetting(key, value); await loadSnapshot(); },
              }}
              dataRetentionCleanupEnabled={dataRetentionCleanupEnabled}
              dataRetentionCleanupDays={dataRetentionCleanupDays}
              pastedTextAttachmentThreshold={pastedTextAttachmentThreshold}
              consecutiveToolCallCollapseThreshold={consecutiveToolCallCollapseThreshold}
              recentRunDays={recentRunDays}
              designScheme={designScheme}
              previousDesignScheme={previousDesignScheme}
              sidebarContrastStrength={sidebarContrastStrength}
              sidebarRunEntrySize={sidebarRunEntrySize}
              sidebarGroupRunsByProject={sidebarGroupRunsByProject}
              sidebarHideActiveRuns={sidebarHideActiveRuns}
              sidebarUncategorizedFirst={sidebarUncategorizedFirst}
              sidebarUncategorizedSection={sidebarUncategorizedSection}
              enableDevMode={snapshot.settings[APP_SETTING_KEYS.enableDevMode] === "true"}
              appLogDirPath={appLogDirPath}
              appLogDirectorySize={appLogDirectorySize}
              networkProxySettings={networkProxySettings}
              remoteAccessEnabled={parseRemoteAccessEnabledSetting(snapshot.settings[APP_SETTING_KEYS.remoteAccessEnabled])}
              usageCostTrackingEnabled={usageCostTrackingEnabled}
              providerAccounts={activeProviders}
              models={activeModels}
              orchestrationTeamSetting={snapshot.settings[APP_SETTING_KEYS.orchestrationTeam] ?? ""}
              councilSetting={snapshot.settings[APP_SETTING_KEYS.council] ?? ""}
              availableModelsByProviderId={availableModelsByProviderId}
              onBack={handleSettingsBack}
              onChooseDirectory={() => void chooseDirectory()}
              onPickDirectory={pickDirectory}
              onSubmitProject={() => void submitProject()}
              onSubmitProvider={() => void submitProvider()}
              onSubmitModel={() => void submitModel()}
              onEnsureAvailableModels={ensureAvailableModels}
              onDeleteProject={(projectId) => void deleteProject(projectId)}
              onDeleteProviderAccount={(providerAccountId) => void deleteProviderAccount(providerAccountId)}
              {...(buildwarden ? { onRecheckProviderCapabilities: (providerAccountId: string) => buildwarden.recheckProviderCapabilities(providerAccountId) } : {})}
              onDeleteModel={(modelId) => void deleteModel(modelId)}
              onAutoCheckoutRunBranchOnOpenChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.autoCheckoutRunBranchOnOpen, value)}
              onAutoReleaseRunBranchOnLeaveChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.autoReleaseRunBranchOnLeave, value)}
              onWorktreeStartFromRemoteBaseChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.worktreeStartFromRemoteBase, value)}
              onDataRetentionCleanupEnabledChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.dataRetentionCleanupEnabled, value)}
              onDataRetentionCleanupDaysChange={(value) =>
                void handleAction(async () => {
                  if (!buildwarden) throw new Error("The Electron desktop bridge is unavailable.");
                  await buildwarden.setAppSetting(
                    APP_SETTING_KEYS.dataRetentionCleanupDays,
                    String(parseDataRetentionCleanupDaysSetting(value)),
                  );
                  await loadSnapshot();
                })
              }
              onPastedTextAttachmentThresholdChange={(value) =>
                void handleAction(async () => {
                  if (!buildwarden) throw new Error("The Electron desktop bridge is unavailable.");
                  await buildwarden.setAppSetting(
                    APP_SETTING_KEYS.pastedTextAttachmentThreshold,
                    String(parsePastedTextAttachmentThresholdSetting(value)),
                  );
                  await loadSnapshot();
                })
              }
              onConsecutiveToolCallCollapseThresholdChange={(value) =>
                void handleAction(async () => {
                  if (!buildwarden) throw new Error("The Electron desktop bridge is unavailable.");
                  await buildwarden.setAppSetting(
                    APP_SETTING_KEYS.consecutiveToolCallCollapseThreshold,
                    String(parseConsecutiveToolCallCollapseThresholdSetting(value)),
                  );
                  await loadSnapshot();
                })
              }
              onRecentRunDaysChange={(value) =>
                void handleAction(async () => {
                  if (!buildwarden) {
                    throw new Error("The Electron desktop bridge is unavailable.");
                  }
                  await buildwarden.setAppSetting(APP_SETTING_KEYS.recentRunDays, String(parseRecentRunDaysSetting(value)));
                  await loadSnapshot();
                })
              }
              // The editor waits for this and stops when the save fails.
              onDesignSchemeChange={(next: DesignScheme) =>
                handleAction(async () => {
                  if (!buildwarden) {
                    throw new Error("The Electron desktop bridge is unavailable.");
                  }
                  await buildwarden.setAppSetting(APP_SETTING_KEYS.designScheme, serializeDesignScheme(next));
                  await buildwarden.setAppSetting(APP_SETTING_KEYS.uiTheme, next.mode);
                  await buildwarden.setAppSetting(APP_SETTING_KEYS.darkMode, uiThemeToLegacyDarkMode(next.mode));
                  await loadSnapshot();
                }, { rethrow: true })
              }
              onSidebarContrastStrengthChange={setSidebarContrastStrength}
              onSidebarContrastStrengthCommit={(value) =>
                void handleAction(async () => {
                  if (!buildwarden) throw new Error("The Electron desktop bridge is unavailable.");
                  const next = parseSidebarContrastStrengthSetting(value);
                  setSidebarContrastStrength(next);
                  try {
                    await buildwarden.setAppSetting(APP_SETTING_KEYS.sidebarContrast, String(next));
                  } catch (caught) {
                    setSidebarContrastStrength(persistedSidebarContrastStrength);
                    throw caught;
                  }
                  await loadSnapshot();
                })
              }
              onSidebarRunEntrySizeChange={(value: SidebarRunEntrySize) =>
                void handleAction(async () => {
                  if (!buildwarden) {
                    throw new Error("The Electron desktop bridge is unavailable.");
                  }
                  await buildwarden.setAppSetting(APP_SETTING_KEYS.sidebarRunEntrySize, value);
                  await loadSnapshot();
                })
              }
              homeLayout={homeLayout}
              onHomeLayoutChange={saveHomeLayout}
              attentionInboxSettings={parseAttentionInboxSettings(snapshot.settings[APP_SETTING_KEYS.attentionInbox])}
              onAttentionInboxSettingsChange={(value) => void handleAction(async () => {
                await buildwarden.setAppSetting(APP_SETTING_KEYS.attentionInbox, JSON.stringify(value));
                await loadSnapshot();
              })}
              onSidebarGroupRunsByProjectChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.sidebarGroupRunsByProject, value)}
              onSidebarHideActiveRunsChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.sidebarHideActiveRuns, value)}
              onSidebarUncategorizedFirstChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.sidebarUncategorizedFirst, value)}
              onSidebarUncategorizedSectionChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.sidebarUncategorizedSection, value)}
              worktreeRootOverrideSettingValue={snapshot.settings[APP_SETTING_KEYS.worktreeRootOverride] ?? ""}
              onSaveWorktreeRootOverride={(value) =>
                void handleAction(async () => {
                  if (!buildwarden) {
                    throw new Error("The Electron desktop bridge is unavailable.");
                  }
                  await buildwarden.setAppSetting(APP_SETTING_KEYS.worktreeRootOverride, value);
                  await loadSnapshot();
                })
              }
              onEnableDevModeChange={(value) => void updateBooleanSetting(APP_SETTING_KEYS.enableDevMode, value)}
              onProjectNameChange={setProjectName}
              onProjectPathChange={setProjectPath}
              onProviderLabelChange={setProviderLabel}
              onProviderTypeChange={setProviderType}
              onProviderFamilyChange={setProviderFamily}
              onApiKeyChange={setApiKey}
              onCodexBinaryPathChange={setCodexBinaryPath}
              onCodexHomePathChange={setCodexHomePath}
              onClaudeBinaryPathChange={setClaudeBinaryPath}
              onClaudeLaunchArgsChange={setClaudeLaunchArgs}
              onClaudeAutoCompactWindowChange={setClaudeAutoCompactWindow}
              onCursorBinaryPathChange={setCursorBinaryPath}
              onCursorApiEndpointChange={setCursorApiEndpoint}
              onAcpCommandChange={setAcpCommand}
              onAcpEnvChange={setAcpEnv}
              onProviderBaseUrlChange={setProviderBaseUrl}
              onProviderConfigJsonChange={setProviderConfigJson}
              onProviderAzureApiVersionChange={setProviderAzureApiVersion}
              onSelectedProviderIdChange={setSelectedProviderId}
              onModelIdChange={setModelId}
              onModelDisplayNameChange={setModelDisplayName}
              onModelBaseUrlChange={setModelBaseUrl}
              keyboardShortcuts={keyboardShortcuts}
              onKeyboardShortcutChange={(id, value) => void updateKeyboardShortcut(id, value)}
              followUpDelivery={followUpDelivery}
              onFollowUpDeliveryChange={(value) => void handleAction(() => updateFollowUpDelivery(value))}
              builtInShellAllowlistPatterns={DEFAULT_SHELL_ALLOWLIST_PATTERN_SOURCES}
              shellAllowlistExtraText={shellAllowlistExtraText}
              onShellAllowlistExtraSave={(text: string) => void updateShellAllowlistExtra(text)}
              onResetDatabase={async () => {
                if (!buildwarden) {
                  throw new Error("The Electron desktop bridge is unavailable.");
                }
                const confirmed = await requestConfirmation({
                  title: "Clear the entire database?",
                  message: "All projects, runs, bookmarks, providers, models, and settings will be permanently deleted. The app will restart. This cannot be undone.",
                  confirmLabel: "Clear database and restart",
                  confirmVariant: "danger",
                });
                if (confirmed) {
                  await handleAction(() => buildwarden.resetDatabase());
                }
              }}
              onSaveNetworkProxySettings={async (input) => {
                if (!buildwarden) {
                  throw new Error("The Electron desktop bridge is unavailable.");
                }
                const saved = await buildwarden.saveNetworkProxySettings(input);
                setNetworkProxySettings(saved);
                await loadSnapshot();
                return saved;
              }}
              onRemoteAccessEnabledChange={async (enabled) => {
                if (!buildwarden) {
                  throw new Error("The Electron desktop bridge is unavailable.");
                }
                await buildwarden.setAppSetting(APP_SETTING_KEYS.remoteAccessEnabled, String(enabled));
                await loadSnapshot();
              }}
              onUsageCostTrackingEnabledChange={async (enabled) => {
                await buildwarden.setAppSetting(APP_SETTING_KEYS.usageCostTrackingEnabled, String(enabled));
                await loadSnapshot();
              }}
              onCreateRemoteAccessPairing={(input) => {
                if (!buildwarden) {
                  throw new Error("The Electron desktop bridge is unavailable.");
                }
                return buildwarden.createRemoteAccessPairing(input);
              }}
              onListRemoteAccessSessions={() => {
                if (!buildwarden) {
                  throw new Error("The Electron desktop bridge is unavailable.");
                }
                return buildwarden.listRemoteAccessSessions();
              }}
              onRevokeRemoteAccessSession={async (sessionId) => {
                if (!buildwarden) {
                  throw new Error("The Electron desktop bridge is unavailable.");
                }
                await buildwarden.revokeRemoteAccessSession(sessionId);
              }}
              onOpenAppLogDirectory={() =>
                void handleAction(async () => {
                  if (!buildwarden || !appLogDirPath) {
                    throw new Error("The app log directory is unavailable.");
                  }
                  const result = await buildwarden.openPathInFileManager(appLogDirPath);
                  if (!result.ok) {
                    throw new Error(result.error || "Could not open log directory.");
                  }
                })
              }
              idePathsSettingValue={snapshot.settings[APP_SETTING_KEYS.idePaths] ?? ""}
              onSaveIdePaths={(serialized) =>
                void handleAction(async () => {
                  if (!buildwarden) {
                    throw new Error("The Electron desktop bridge is unavailable.");
                  }
                  await buildwarden.setAppSetting(APP_SETTING_KEYS.idePaths, serialized);
                  await loadSnapshot();
                })
              }
              detectedIdePaths={detectedIdePaths}
              onPickIdeExecutable={async () => (buildwarden ? buildwarden.pickIdeExecutable() : null)}
              integratedSkills={integratedSkillsCatalog}
              globallyDisabledIntegratedSkillIds={globallyDisabledIntegratedSkillIds}
              onGloballyDisabledIntegratedSkillIdsChange={(skillIds) => void updateGloballyDisabledIntegratedSkills(skillIds)}
              onSaveOrchestrationTeam={(serialized) =>
                void handleAction(async () => {
                  if (!buildwarden) {
                    throw new Error("The BuildWarden bridge is unavailable.");
                  }
                  await buildwarden.setAppSetting(APP_SETTING_KEYS.orchestrationTeam, serialized);
                  await loadSnapshot();
                })
              }
            />
  );

  const renderAllRunsContent = (): ReactNode => (
    <AllRunsPage
      projects={snapshot.projects}
      runOrganization={snapshot.runOrganization}
      providerAccounts={snapshot.providerAccounts}
      onSelectRun={(projectId, runId) => void handleRunSelect(projectId, runId)}
      onDeleteRuns={(instanceContext ? snapshot.projects.some((entry) => instanceContext.clientForEntity(entry.project.id).capabilities.runMutations) : buildwarden.capabilities.runMutations) ? deleteRuns : undefined}
    />
  );

  const renderLandingContent = (): ReactNode => (
    <LandingPage
      snapshot={snapshot}
      sessionJoke={landingPageJoke}
      onSelectProject={(projectId) => void handleProjectSelect(projectId)}
      onSelectRun={(projectId, runId) => void handleRunSelect(projectId, runId)}
      onOpenAllRuns={() => void handleAllRunsSelect()}
      tab={homeTab}
      onTabChange={setHomeTab}
      layout={homeLayout}
      onLayoutChange={saveHomeLayout}
      usagePanel={usageCostTrackingEnabled ? <UsagePage /> : null}
      limitsPanel={limitsAvailable ? <LimitsPage /> : null}
    />
  );

  const renderMainContent = (): ReactNode => {
    if (settingsOpen) {
      return renderSettingsContent();
    }
    if (bookmarksSelected) {
      return renderBookmarksContent();
    }
    if (chatsSelected) {
      return renderChatsContent();
    }
    if (allRunsSelected) {
      return renderAllRunsContent();
    }
    if (onLandingOrEmptySelection) {
      return renderLandingContent();
    }
    return renderRunWorkspaceContent();
  };

  const renderBookmarksContent = (): ReactNode => {
    if (selectedBookmark) {
      const original = resolveBookmarkOriginal(snapshot, selectedBookmark);
      if ("originalChatId" in selectedBookmark) {
        return (
          <ChatBookmarkDetailPage
            bookmark={selectedBookmark}
            models={snapshot.models}
            onBack={() => setSelectedBookmark(null)}
            originalResolved={snapshotLoadedSuccessfully}
            onOpenOriginal={original?.kind === "chat" ? () => {
              handleChatsSelect();
              handleChatSelect({ id: original.chatId });
            } : undefined}
          />
        );
      }
      return (
        <BookmarkDetailPage
          bookmark={selectedBookmark}
          models={snapshot.models}
          onBack={() => setSelectedBookmark(null)}
          originalResolved={snapshotLoadedSuccessfully}
          onOpenOriginal={original?.kind === "run" ? () => void handleRunSelect(original.projectId, original.runId) : undefined}
        />
      );
    }
              return (
            <BookmarksPage
              onSelectBookmark={(bookmark) => setSelectedBookmark(bookmark)}
              onRemoveRunBookmarkById={removeBookmarkById}
              onRemoveChatBookmarkById={removeChatBookmarkById}
            />
              );
  };

  const renderChatsContent = (): ReactNode => {
    if (selectedChat && !chatDetail) {
      return (
        <Card className="flex items-center gap-3 px-4 py-3">
          <Button variant="ghost" size="sm" onClick={() => setSelectedChat(null)}>Back to chats</Button>
          <p role={chatDetailError ? "alert" : "status"} className="text-sm text-[var(--ec-muted)]">
            {chatDetailError ?? "Loading chat..."}
          </p>
          {chatDetailError ? <Button size="sm" onClick={() => void refreshChatDetail(selectedChat.id)}>Retry</Button> : null}
        </Card>
      );
    }
    if (selectedChat && chatDetail) {
              return (
            <InstanceScope entityId={chatDetail.chat.id}><ChatDetailPage
              key={selectedChat.id}
              chatDetail={chatDetail}
              error={chatDetailError}
              onLoadEarlierHistory={() => loadEarlierChatHistory(selectedChat.id)}
              modelOptions={modelsForEntity(chatDetail.chat.id)}
              models={snapshot.models}
              keyboardShortcuts={keyboardShortcuts}
              busy={busy}
              isBookmarked={snapshot.chatBookmarks.some((b) => b.originalChatId === selectedChat.id)}
              onBack={() => {
                setSelectedChat(null);
              }}
              onFollowUp={(input) =>
                followUpChat(selectedChat.id, input.prompt, {
                  modelId: input.modelId,
                  attachments: input.attachments,
                  reasoningEffort: input.reasoningEffort,
                  anthropicEffort: input.anthropicEffort,
                  executionOptions: input.executionOptions,
                })
              }
              onCancel={() => void cancelChat(selectedChat.id)}
              onAddBookmark={async () => {
                await buildwarden?.addChatBookmark(selectedChat.id);
                await loadSnapshot();
              }}
              onRemoveBookmark={async () => {
                await buildwarden?.removeChatBookmark(selectedChat.id);
                await loadSnapshot();
              }}
            /></InstanceScope>
              );
            }
              return (
            <ChatPage
              modelOptions={configuredChatModelOptions}
              defaultModelId={configuredChatModelOptions.some((option) => option.id === runModelId) ? runModelId : (configuredChatModelOptions[0]?.id ?? "")}
              submitShortcut={keyboardShortcuts.submitComposer}
              onSelectChat={(chat) => void handleChatSelect(chat)}
              onCreateChat={(input) => createChat(input, { quiet: true })}
              reasoningEffort={chatReasoningEffort}
              anthropicEffort={chatAnthropicEffort}
              onReasoningEffortChange={setChatReasoningEffort}
              onAnthropicEffortChange={setChatAnthropicEffort}
              executionMode={chatExecutionMode}
              onExecutionModeChange={setChatExecutionMode}
              onDeleteChat={deleteChat}
            />
              );
  };

  const renderSelectedRunDetailPage = (detail: RunDetail): ReactNode => (
            <InstanceScope entityId={detail.run.id}><RunDetailPage
              className="min-h-0 min-w-0 flex-1"
              runDetail={detail}
              busy={busy}
              modelOptions={modelsForEntity(detail.run.id)}
              keyboardShortcuts={keyboardShortcuts}
                timelineDensity={runTimelineDensity}
              tokenUsage={selectedRunTokenUsage}
              subagentFocus={subagentFocusRequest?.runId === detail.run.id ? subagentFocusRequest : null}
              showActivity={runWorkspacePanelVisibility.activity}
              showAgents={runWorkspacePanelVisibility.agents}
              showValidation={runWorkspacePanelVisibility.validation}
              showDiff={runWorkspacePanelVisibility.diff}
              showTerminal={runWorkspacePanelVisibility.terminal}
              showBrowser={runWorkspacePanelVisibility.browser}
              showProcesses={runWorkspacePanelVisibility.processes}
              showNotes={runWorkspacePanelVisibility.notes}
              showChat={runWorkspacePanelVisibility.chat}
              showPullRequest={runWorkspacePanelVisibility["pull-request"]}
              onRequestDiff={loadDiffForOpenRun}
              onLoadEarlierHistory={loadEarlierRunHistory}
              onFilePanelOpenChange={setRunFilePanelOpen}
              onTogglePanel={toggleSelectedRunWorkspacePanel}
              secondaryPanelPosition={runWorkspaceSecondaryPosition}
              onSecondaryPanelPositionChange={(position) => {
                if (!detail.run.id) return;
                setRunWorkspaceSecondaryPosition(position);
                updateRunWorkspaceLayout(detail.run.id, (current) => ({
                  ...current,
                  secondaryPanelPosition: position,
                }));
              }}
              tileOrder={selectedRunWorkspaceLayout.tileOrder}
              tileLayout={selectedRunWorkspaceLayout.tileLayout}
              onTileOrderChange={(next) => {
                if (!detail.run.id) {
                  return;
                }
                updateRunWorkspaceLayout(detail.run.id, (current) => ({
                  ...current,
                  tileOrder: next,
                }));
              }}
              onTileLayoutChange={(next) => {
                if (!detail.run.id) {
                  return;
                }
                updateRunWorkspaceLayout(detail.run.id, (current) => ({
                  ...current,
                  tileLayout: next,
                }));
              }}
              browserSession={runBrowserSessions[detail.run.id] ?? DEFAULT_RUN_BROWSER_SESSION}
              terminalOpenLinksInApp={runTerminalOpenLinksInApp[detail.run.id] !== false}
              onTerminalOpenLinksInAppChange={(enabled) =>
                setRunTerminalOpenLinksInApp((current) => ({
                  ...current,
                  [detail.run.id]: enabled,
                }))
              }
              onBrowserSessionChange={(session) =>
                setRunBrowserSessions((current) => ({
                  ...current,
                  [detail.run.id]: session,
                }))
              }
              onOpenBrowserUrl={openSelectedRunBrowserUrl}
                onCancelRunShell={(run, toolCallId) => void cancelRunShell(run, toolCallId)}
              onCancelRun={(run) => void cancelRun(run)}
              onRewindRun={rewindRun}
              onForkRun={(run, stepId) => void forkRun(run, stepId)}
              onUndoRunToLastPrompt={(run) => void undoRunToLastPrompt(run)}
              onRecoverInterruptedRun={(run) => void recoverInterruptedRun(run)}
              onCreateProjectTask={(projectId, input) => createProjectTask(projectId, input)}
              onOpenChildRun={(childRunId) => void handleRunSelect(detail.run.projectId, childRunId)}
              onReviewChildRun={(childRunId) => reviewChildRun(detail.run.projectId, childRunId)}
              onFollowUpRun={(run, prompt, options) => followUpRun(run, prompt, options)}
              onQueueRunFollowUp={queueRunFollowUp}
              onUpdateRunFollowUpQueue={updateRunFollowUpQueue}
            /></InstanceScope>
  );

  const renderSelectedProjectPage = (project: ProjectSnapshot): ReactNode => (
            <InstanceScope entityId={project.project.id}><ProjectPage
              project={project}
              runOrganization={snapshot.runOrganization}
              activeTab={projectPageTab}
              modelOptions={modelsForEntity(project.project.id)}
              configuredIdeKinds={configuredIdeKinds}
              availableBranches={availableRunBranches}
              currentProjectBranch={currentProjectBranch}
              runMode={runMode}
              runWorkspaceType={runWorkspaceType}
              runBaseBranch={runBaseBranch}
              runModelId={runModelId}
              runWorktreeModelIds={runWorktreeModelIds}
              runModelConfigurations={runModelConfigurations}
              submitShortcut={keyboardShortcuts.submitComposer}
              projectRunStats={projectRunStats}
              busy={busy}
              onSubmitRun={(payload) => submitRun(payload)}
              onCreateTask={(input) => createProjectTask(project.project.id, input)}
              onUpdateTask={(taskId, input) => updateProjectTask(taskId, input)}
              onDeleteTask={(taskId) => deleteProjectTask(taskId)}
              onAutomationsChanged={loadSnapshot}
              onStartTask={(taskId, prompt, modelId) => submitRunFromPrompt(prompt, modelId, taskId)}
              onGenerateInsight={(kind, modelId) => generateProjectInsight(project.project.id, kind, modelId)}
              onSetRunForLater={(runId) => void setRunForLater(runId)}
              onDeleteRuns={deleteRuns}
              onRestoreRunFromForLater={(runId) => void restoreRunFromForLater(runId)}
              reasoningEffort={runReasoningEffort}
              anthropicEffort={runAnthropicEffort}
              executionMode={runExecutionMode}
              yoloMode={runYoloMode}
              verificationCommands={runVerificationCommands}
              maxRunMinutes={runMaxMinutes}
              maxRunTokens={runMaxTokens}
              mcpServers={runMcpServers}
              delegationEnabled={runDelegationEnabled}
              delegationAvailable={delegationAvailable}
              onReasoningEffortChange={changeRunReasoningEffort}
              onAnthropicEffortChange={changeRunAnthropicEffort}
              onExecutionModeChange={changeRunExecutionMode}
              onYoloModeChange={changeRunYoloMode}
              onVerificationCommandsChange={changeRunVerificationCommands}
              onMaxRunMinutesChange={changeRunMaxMinutes}
              onMaxRunTokensChange={changeRunMaxTokens}
              onMcpServersChange={changeRunMcpServers}
              onDelegationEnabledChange={setRunDelegationEnabled}
              onSelectRun={(runId) => void handleRunSelect(project.project.id, runId)}
              onRunModeChange={changeRunMode}
              onRunWorkspaceTypeChange={changeRunWorkspaceType}
              onRunBaseBranchChange={setRunBaseBranch}
              onProjectBaseBranchChange={(branchName) => updateProjectBaseBranch(project.project.id, branchName)}
              onRunModelChange={changeRunModel}
              onRunWorktreeModelIdsChange={changeRunWorktreeModelIds}
              onRunModelConfigurationsChange={changeRunModelConfigurations}
              availableIntegratedSkills={enabledIntegratedSkills}
              activeIntegratedSkillIds={projectActiveSkillsByProjectId[project.project.id] ?? []}
              onActiveIntegratedSkillIdsChange={(skillIds) => void updateProjectActiveSkills(project.project.id, skillIds)}
              labSettings={projectLabSettingsByProjectId[project.project.id] ?? buildDefaultProjectLabSettings()}
              onLabSettingsChange={(settings) => void updateProjectLabSettings(project.project.id, settings)}
              onRunProjectLab={(input) =>
                void handleAction(async () => {
                  if (!buildwarden) {
                    throw new Error("The Electron desktop bridge is unavailable.");
                  }
                  await buildwarden.runProjectLab({
                    projectId: project.project.id,
                    mode: input.mode,
                    baseBranch: input.baseBranch,
                    implementationModelId: input.implementationModelId,
                    reviewModelId: input.reviewModelId,
                    origin: "manual",
                  });
                  await loadSnapshot();
                })
              }
              onDeleteProjectLabThread={(threadId) =>
                void handleAction(async () => {
                  if (!buildwarden) {
                    throw new Error("The Electron desktop bridge is unavailable.");
                  }
                  await buildwarden.deleteProjectLabThread(threadId);
                  await loadSnapshot();
                })
              }
              onOpenProjectLabImplementation={(runId) => void handleRunSelect(project.project.id, runId)}
              loopAvailability={loopAvailabilityByProjectId[project.project.id] ?? null}
              onOpenLoopRun={(runId) => void handleRunSelect(project.project.id, runId)}
              onLoopsChanged={loadSnapshot}
              onBranchesChanged={loadProjectBranches}
              onForgeTokenChanged={() => void refreshProjectLoopAvailability(project.project.id)}
              onDeleteProject={() => void deleteProject(project.project.id)}
              onOpenProjectSettings={projectPageOnOpenProjectSettings}
              reviewRequestTarget={reviewRequestTarget?.projectId === project.project.id ? reviewRequestTarget : null}
              chats={snapshot.chats}
              issuePreferences={projectForgeIssuePreferencesByProjectId[project.project.id] ?? EMPTY_PROJECT_FORGE_ISSUE_PREFERENCES}
              onSaveIssuePreferences={(preferences) => saveProjectForgeIssuePreferences(project.project.id, preferences)}
              onStartIssueRuns={startForgeIssueRuns}
              onAskIssue={(request) => createChat({ prompt: request.prompt, modelId: request.modelId, attachments: request.attachments, forgeIssue: request.issue })}
              onOpenChat={(chatId) => {
                handleChatsSelect();
                handleChatSelect({ id: chatId });
              }}
              onOpenTaskBoard={() => void handleProjectFeatureSelect(project.project.id, "tasks")}
            /></InstanceScope>
  );

  const renderRunWorkspaceContent = (): ReactNode => {
            const workspaceWrapperClassName =
              isAgentRunDetailView || isProjectWorkspaceView ? "flex min-h-0 min-w-0 flex-1 flex-col gap-1.5" : "contents";

            if (selectedRunId && openRunPaneCount > 0) {
              return (
            <div className={workspaceWrapperClassName}>
                <div
                  className={cn(
                    "min-h-0 min-w-0 flex-1 gap-2",
                    isSplitRunView || runPaneDropPreview ? "grid grid-cols-1 xl:grid-cols-2" : "flex flex-col",
                  )}
                  onDragOver={handleRunPaneDragOver}
                  onDragLeave={handleRunPaneDragLeave}
                  onDrop={(event) => handleRunDropOnPane(event)}
                >
                  {(runPaneDropPreview ? RUN_PANE_IDS : openRunPaneDetails.map((entry) => entry.paneId)).map((paneId) => {
                    const entry = openRunPaneDetails.find((candidate) => candidate.paneId === paneId);
                    if (entry) {
                      return renderRunPane(entry);
                    }
                    if (runPaneDropPreview === paneId) {
                      return renderRunPaneDropPreviewTile(paneId);
                    }
                    return null;
                  })}
                </div>
            </div>
              );
            }

            const workspaceHeader = selectedRun ? (
                <RunDetailHeader
                  run={selectedRun}
                  runDetail={runDetail}
                  tokenUsage={selectedRunTokenUsage}
                  busy={busy}
                  pendingDelete={Boolean(pendingDeleteRunIds[selectedRun.id])}
                  configuredIdeKinds={configuredIdeKinds}
                  canContinueRun={isRunContinuable(selectedRun)}
                  runTimelineDensity={runTimelineDensity}
                  onRunTimelineDensityChange={updateRunTimelineDensity}
                  runPanelToggleItems={runPanelToggleItems}
                  runWorkspaceVisiblePanelCount={runWorkspaceVisiblePanelCount}
                  runPanelsMenuOpen={runPanelsMenuOpen}
                  setRunPanelsMenuOpen={setRunPanelsMenuOpen}
                  runPanelsMenuAnchorRef={runPanelsMenuAnchorRef}
                  onToggleSidePanels={toggleRunSidePanels}
                  sidePanelsOpen={runSidePanelsOpen}
                  showSidePanelToggle={!titleBarNamesRun}
                  headerStyle={designScheme.customization?.layout?.runHeader}
                  headerItems={designScheme.customization?.layout?.runHeaderItems}
                  modelLabelFor={runModelLabel}
                  publishMenuOpen={publishMenuOpen}
                  setPublishMenuOpen={setPublishMenuOpen}
                  publishMenuAnchorRef={publishMenuAnchorRef}
                  onCommitRun={commitRun}
                  onRequestDiffSummary={loadDiffSummaryForOpenRun}
                  onOpenPublishDialog={openPublishDialog}
                  onOpenBranchPublishDialog={openBranchPublishDialog}
                  onOpenInIde={openRunDetailInIde}
                  onOpenFileManager={openRunDetailInFileManager}
                  onOpenContinueRunDialog={openContinueRunDialog}
                  onDeleteRun={deleteRun}
                  onFocusSubagent={(subagentId) => setSubagentFocusRequest({ runId: selectedRun.id, subagentId, nonce: Date.now() })}
                />
            ) : null;
            const renderWorkspaceView = (content: ReactNode) => (
              <div className={workspaceWrapperClassName}>
                {workspaceHeader}
                {content}
              </div>
            );

            if (selectedRunId && runDetail?.run) {
              return renderWorkspaceView(
                renderSelectedRunDetailPage(runDetail),
              );
            }
            if (selectedRunId) {
              return renderWorkspaceView(
            <RunLoadPlaceholder
              error={runDetailLoadErrors[selectedRunId] ?? null}
              onRetry={() => loadRunDetailForRun(selectedRunId)}
            />,
              );
            }
            if (selectedProject) {
              return renderWorkspaceView(
                renderSelectedProjectPage(selectedProject),
              );
            }
            return renderWorkspaceView(
                <Card className="p-8 text-center">
                  <p className="text-lg font-medium">No project selected</p>
                  <p className="mt-2 text-sm text-[var(--ec-muted)]">{readOnly ? "No projects are configured on the BuildWarden host." : "Open Settings to add your first project, provider, and model."}</p>
                  {!readOnly ? <Button
                    className="mt-4"
                    variant="secondary"
                    onClick={() => {
                      setAllRunsSelected(false);
                      setSettingsOpen(true);
                    }}
                  >
                    Open settings
                  </Button> : null}
                </Card>,
            );
  };

  const attentionInboxSetting = snapshot.settings[APP_SETTING_KEYS.attentionInbox];
  const activeRunCount = snapshot.projects.reduce((count, project) => count + project.activeRuns.length, 0);
  const pageTitle = settingsOpen ? "Settings"
    : landingSelected ? "Home"
    : allRunsSelected ? "All Runs"
    : chatsSelected ? "Chats"
    : bookmarksSelected ? "Bookmarks"
    : isAgentRunDetailView && selectedRun ? sessionTitle(selectedRun)
    : selectedProject ? PROJECT_TAB_TITLES[projectPageTab]
    : "";
  const statusBar = statusBarVisible ? (
    <AppStatusBar
      workspaceSlotRef={setStatusBarWorkspaceSlot}
      sessionSlotRef={setStatusBarSessionSlot}
      activeRunCount={activeRunCount}
      onOpenAllRuns={sidebarOnSelectAllRuns}
      trailing={<>
        {parseAttentionInboxSettings(attentionInboxSetting).enabled ? <AttentionInbox settingsKey={attentionInboxSetting} deferInitialLoad={!snapshotLoaded} client={buildwarden} triggerVariant="statusbar" onOpenRun={sidebarOnSelectRun} /> : null}
        {limitsAvailable ? <TitleBarLimits client={buildwarden} variant="statusbar" onOpenLimits={() => void handleLimitsSelect()} /> : null}
      </>}
    />
  ) : null;
  // True while the title bar names the open run; the run page then drops its own copy of the title.
  const titleBarNamesRun = showCustomWindowsTitleBar && !settingsOpen && !landingSelected && !allRunsSelected && !chatsSelected && !bookmarksSelected
    && isAgentRunDetailView && Boolean(selectedRun);
  const openChat = selectedChat && chatDetail?.chat.id === selectedChat.id ? chatDetail.chat : null;
  const titleBarTitle = (
    <>
      {selectedProject && !settingsOpen && !landingSelected && !allRunsSelected && !chatsSelected && !bookmarksSelected ? (
        <><span>{selectedProject.project.name}</span><span className="px-1.5 text-[var(--ec-faint)]">/</span></>
      ) : null}
      {chatsSelected && !settingsOpen && openChat ? (
        <><span>{pageTitle}</span><span className="px-1.5 text-[var(--ec-faint)]">/</span><span className="text-[var(--ec-text)]">{promptTitle(sessionTitle(openChat), "Untitled chat")}</span></>
      ) : <span className="text-[var(--ec-text)]">{pageTitle}</span>}
    </>
  );

  if (startupDataRetentionState.status !== "ready" && startupDataRetentionState.status !== "checking") {
    const sidebarContrastStyle = { "--ec-sidebar-contrast-strength": `${sidebarContrastStrength}%` } as CSSProperties;
    return (
      <div
        className={cn(
          "app-shell flex h-screen min-h-0 flex-col overflow-hidden",
          uiTheme === "light" ? "theme-light" : "theme-dark",
          sidebarContrastStrength > 0 && "sidebar-contrast",
        )}
        style={sidebarContrastStyle}
        data-ui="app"
      >
        {showCustomWindowsTitleBar ? (
          <AppTitleBar
            uiTheme={uiTheme}
            syncWindowsCaptionStrip
            onOpenMenu={(section, anchor) => void openAppMenuSection(section, anchor)}
          />
        ) : null}
        <main data-ui="content" className="m-1.5 flex min-h-0 flex-1 items-center justify-center p-6 text-[var(--ec-text)]">
          <StartupDataRetentionDialog
            state={startupDataRetentionState}
            onConfirm={() => void confirmStartupDataRetentionCleanup()}
            onSkip={() => setStartupDataRetentionState({ status: "ready" })}
            onRetry={() => void checkStartupDataRetention()}
          />
        </main>
      </div>
    );
  }

  if (startupAutomationState.status !== "ready" && startupAutomationState.status !== "checking") {
    return (
      <div
        className={cn("app-shell flex h-screen min-h-0 flex-col overflow-hidden", uiTheme === "light" ? "theme-light" : "theme-dark", sidebarContrastStrength > 0 && "sidebar-contrast")}
        style={{ "--ec-sidebar-contrast-strength": `${sidebarContrastStrength}%` } as CSSProperties}
        data-ui="app"
      >
        {showCustomWindowsTitleBar ? <AppTitleBar uiTheme={uiTheme} syncWindowsCaptionStrip onOpenMenu={(section, anchor) => void openAppMenuSection(section, anchor)} /> : null}
        <main data-ui="content" className="m-1.5 flex min-h-0 flex-1 items-center justify-center p-6 text-[var(--ec-text)]">
          <StartupAutomationDialog
            state={startupAutomationState}
            onConfirm={() => void resolveStartupAutomations(true)}
            onSkip={() => void resolveStartupAutomations(false)}
            onRetry={() => void checkStartupAutomations()}
          />
        </main>
      </div>
    );
  }

  return (
    <ForgeIssueLinksProvider value={forgeIssueLinks}>
    <DeepLinkNavigationContext.Provider value={navigateToDeepLink}>
    <StatusBarSlotsProvider value={statusBarVisible ? statusBarSlots : null}>
    <TitleBarSlotContext.Provider value={titleBarNamesRun ? titleBarActionsSlot : null}>
    <div
      className={cn(
        "app-shell flex h-screen min-h-0 flex-col overflow-hidden",
        uiTheme === "light" ? "theme-light" : "theme-dark",
        sidebarContrastStrength > 0 && "sidebar-contrast",
      )}
      style={{ "--ec-sidebar-contrast-strength": `${sidebarContrastStrength}%` } as CSSProperties}
      data-ui="app"
    >
      {showCustomWindowsTitleBar ? (
        <AppTitleBar
          uiTheme={uiTheme}
          syncWindowsCaptionStrip
          onOpenMenu={(section, anchor) => void openAppMenuSection(section, anchor)}
          title={titleBarTitle}
          titleActionsRef={setTitleBarActionsSlot}
          trailing={titleBarNamesRun || (!statusBarVisible && limitsAvailable) ? <>
            {!statusBarVisible && limitsAvailable ? <TitleBarLimits client={buildwarden} onOpenLimits={() => void handleLimitsSelect()} /> : null}
            {titleBarNamesRun ? (
              <TitleBarButton label={runSidePanelsOpen ? "Hide side panels" : "Show side panels"} pressed={runSidePanelsOpen} onClick={toggleRunSidePanels}>
                <PanelRight className="size-4" aria-hidden />
              </TitleBarButton>
            ) : null}
          </> : undefined}
          onToggleSidebar={sidebarOnToggleCollapsed}
          sidebarCollapsed={sidebarCollapsed}
        />
      ) : null}

      <div data-ui="app-body" className="flex min-h-0 flex-1 text-[var(--ec-text)]">
        {commandPaletteOpen ? (
          // A failed chunk load stays in the overlay instead of replacing the whole app.
          // Close stands in for the palette's own Escape handling, which did not load.
          <LazyPanelErrorBoundary floating label="command palette" onDismiss={() => setCommandPaletteOpen(false)}>
            <Suspense fallback={null}>
              <CommandPalette
                open
                items={commandPaletteItems}
                onClose={() => setCommandPaletteOpen(false)}
              />
            </Suspense>
          </LazyPanelErrorBoundary>
        ) : null}
        <Sidebar
        projects={snapshot.projects}
        providerAccounts={snapshot.providerAccounts}
        landingSelected={landingSelected}
        allRunsSelected={allRunsSelected}
        bookmarksSelected={bookmarksSelected}
        chatsSelected={chatsSelected}
        settingsSelected={settingsOpen}
        selectedProjectId={selectedProject?.project.id ?? null}
        currentProjectBranch={currentProjectBranch}
        currentProjectBranchStatus={currentProjectBranchStatus}
        // An open run belongs to Agent Runs, whichever project page was open before it.
        projectView={typeof selectedRunId === "string" ? "overview" : projectPageTab}
        highlightedRunId={
          !landingSelected && !allRunsSelected && !bookmarksSelected && !chatsSelected && !settingsOpen && typeof selectedRunId === "string" ? selectedRunId : null
        }
        collapsed={sidebarCollapsed}
        width={sidebarWidth}
        recentRunDays={recentRunDays}
        runEntrySize={sidebarRunEntrySize}
        runOrganization={snapshot.runOrganization}
        onRunOrganizationChange={sidebarOnRunOrganizationChange}
        groupRunsByProject={sidebarGroupRunsByProject}
        hideActiveRuns={sidebarHideActiveRuns}
        uncategorizedFirst={sidebarUncategorizedFirst}
        uncategorizedSection={sidebarUncategorizedSection}
        attentionInboxSetting={attentionInboxSetting}
        showAttentionInbox={!statusBarVisible}
        deferAttentionInboxLoad={!snapshotLoaded}
        showCollapseToggle={!showCustomWindowsTitleBar}
        footerAlignsWithStatusBar={statusBarVisible && sidebarFullHeight}
        bookmarksCount={snapshot.bookmarks.length + snapshot.chatBookmarks.length}
        chatsCount={snapshot.chats.length}
        bookmarkedRunIds={sidebarBookmarkedRunIds}
        onSelectLanding={sidebarOnSelectLanding}
        onSelectAllRuns={sidebarOnSelectAllRuns}
        onSelectBookmarks={sidebarOnSelectBookmarks}
        onSelectChats={sidebarOnSelectChats}
        onSelectProject={sidebarOnSelectProject}
        onSelectProjectFeature={sidebarOnSelectProjectFeature}
        onSelectRun={sidebarOnSelectRun}
        onRunDragStart={sidebarOnRunDragStart}
        onReorderProjects={sidebarOnReorderProjects}
        onAddRunToBookmarks={sidebarOnAddRunToBookmarks}
        onRemoveRunFromBookmarks={sidebarOnRemoveRunFromBookmarks}
        onContinueRun={sidebarOnContinueRun}
        onDeleteRun={sidebarOnDeleteRun}
        onSetRunForLater={sidebarOnSetRunForLater}
        pendingDeleteRunIds={pendingDeleteRunIds}
        onOpenSettings={sidebarOnOpenSettings}
        onWidthCommit={sidebarOnWidthCommit}
        onToggleCollapsed={sidebarOnToggleCollapsed}
        loopEnabledProjectIds={loopEnabledProjectIds}
      />

        {/* The page and, when the sidebar runs to the bottom edge, the status bar next to it. */}
        <div data-ui="main-column" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div data-ui="content" className={cn("mr-1.5 flex min-h-0 min-w-0 flex-1 flex-col", !showCustomWindowsTitleBar && "mt-1.5")}>
        <main
          className={cn(
            "min-h-0 min-w-0 flex-1",
            // Settings paints its own sheet under its tabs, so it reaches the edges of this area itself.
            isSettingsView ? "p-0" : "p-2 sm:p-2.5",
            isSettingsView || isAllRunsView || isAgentRunDetailView || isChatDetailView || isChatListView || isBookmarkListView || isBookmarkDetailView || isProjectWorkspaceView
              ? "flex min-h-0 flex-col overflow-hidden"
              : "overflow-y-auto",
          )}
        >
        <section className={cn("w-full", sectionLayoutClassName)}>
          <LazyPanelErrorBoundary
            resetKey={settingsOpen ? "settings" : isAgentRunDetailView ? `run:${selectedRunId ?? ""}` : isChatDetailView ? `chat:${selectedChat?.id ?? ""}` : isProjectWorkspaceView ? `project:${selectedProject?.project.id ?? ""}` : isAllRunsView ? "all-runs" : isBookmarkDetailView ? `bookmark:${selectedBookmark?.id ?? ""}` : isBookmarkListView ? "bookmarks" : isChatListView ? "chats" : "home"}
            label="page"
          >
          <Suspense
            fallback={
              <div className="flex min-h-[200px] flex-1 items-center justify-center">
                <Spinner className="h-6 w-6 text-[var(--ec-accent)]" />
              </div>
            }
          >
          <RunToolCallCollapseThresholdProvider threshold={consecutiveToolCallCollapseThreshold}>
            <PastedTextAttachmentThresholdProvider threshold={pastedTextAttachmentThreshold}>
              <FollowUpDeliveryProvider delivery={followUpDelivery}>
                {renderMainContent()}
                {snapshotLoadedSuccessfully && (!isAgentRunDetailView || runDetail?.run.id === selectedRunId)
                  && (!isChatDetailView || chatDetail?.chat.id === selectedChat?.id) ? <span hidden data-startup-ready="" /> : null}
              </FollowUpDeliveryProvider>
            </PastedTextAttachmentThresholdProvider>
          </RunToolCallCollapseThresholdProvider>

          </Suspense>
          </LazyPanelErrorBoundary>
        </section>
        </main>
        </div>
        {sidebarFullHeight ? statusBar : null}
        </div>
      </div>

      {sidebarFullHeight ? null : statusBar}

      {welcomeOpen ? (
        <LazyPanelErrorBoundary floating label="welcome dialog">
        <Suspense fallback={null}>
        <WelcomeDialog
          stepKey={welcomeStepKey}
          stepIndex={Math.min(welcomeStepIndex, welcomeStepKeys.length - 1)}
          steps={welcomeStepKeys}
          completedCheckIds={welcomeKnownCompletedCheckIds}
          skippedCheckIds={welcomeSkippedCheckIds}
          providerModelsOpenPanel={welcomeProviderModelsOpenPanel}
          onProviderModelsOpenPanelChange={setWelcomeProviderModelsOpenPanel}
          onBack={handleWelcomeBack}
          onNext={handleWelcomeNext}
          onSkipCheck={handleWelcomeSkipCheck}
          onFinish={handleWelcomeFinish}
          dataBackupProps={buildwarden.capabilities.platform === "electron" ? {
            disabled: busy,
            onExport: (password) => buildwarden.exportDataBackup({ password }),
            onSelectImport: () => buildwarden.selectDataBackupForImport(),
            onImport: (input) => buildwarden.importDataBackup(input),
          } : undefined}
          providerModelsProps={{
            busy,
            providerLabel,
            providerType,
            providerFamily,
            apiKey,
            codexBinaryPath,
            codexHomePath,
            detectedCodexBinaryPath,
            claudeBinaryPath,
            claudeLaunchArgs,
            claudeAutoCompactWindow,
            detectedClaudeBinaryPath,
            cursorBinaryPath,
            cursorApiEndpoint,
            acpCommand,
            acpEnv,
            detectedCursorBinaryPath,
            detectedCursorMessage,
            providerBaseUrl,
            providerConfigJson,
            providerAzureApiVersion,
            selectedProviderId,
            modelId,
            modelDisplayName,
            modelBaseUrl,
            providerAccounts: activeProviders,
            models: activeModels,
            openAiPresetUserChoseCustom: welcomeOpenAiPresetUserChoseCustom,
            openAiPresetsGrouped: openAiPresetsGroupedForSelectedProvider,
            availableModelsState: selectedProviderId ? availableModelsByProviderId[selectedProviderId] : undefined,
            onSubmitProvider: () => void submitProvider(),
            onSubmitModel: () => void submitModel(),
            onEnsureAvailableModels: ensureAvailableModels,
            onDeleteProviderAccount: (providerAccountId) => void deleteProviderAccount(providerAccountId),
            onDeleteModel: (modelId) => void deleteModel(modelId),
            onProviderLabelChange: setProviderLabel,
            onProviderTypeChange: setProviderType,
            onProviderFamilyChange: setProviderFamily,
            onApiKeyChange: setApiKey,
            onCodexBinaryPathChange: setCodexBinaryPath,
            onCodexHomePathChange: setCodexHomePath,
            onClaudeBinaryPathChange: setClaudeBinaryPath,
            onClaudeLaunchArgsChange: setClaudeLaunchArgs,
            onClaudeAutoCompactWindowChange: setClaudeAutoCompactWindow,
            onCursorBinaryPathChange: setCursorBinaryPath,
            onCursorApiEndpointChange: setCursorApiEndpoint,
            onAcpCommandChange: setAcpCommand,
            onAcpEnvChange: setAcpEnv,
            onProviderBaseUrlChange: setProviderBaseUrl,
            onProviderConfigJsonChange: setProviderConfigJson,
            onProviderAzureApiVersionChange: setProviderAzureApiVersion,
            onSelectedProviderIdChange: setSelectedProviderId,
            onModelIdChange: setModelId,
            onModelDisplayNameChange: setModelDisplayName,
            onModelBaseUrlChange: setModelBaseUrl,
            onSetOpenAiPresetUserChoseCustom: setWelcomeOpenAiPresetUserChoseCustom,
          }}
          projectSetupProps={{
            busy,
            projectName,
            projectPath,
            projectFolderGitWarning,
            onChooseDirectory: () => void chooseDirectory(),
            onSubmitProject: () => void submitProject(),
            onProjectNameChange: setProjectName,
            onProjectPathChange: setProjectPath,
          }}
        />
        </Suspense>
        </LazyPanelErrorBoundary>
      ) : null}

      <AppNotifications
        submittingShellApprovalIds={submittingShellApprovalIds}
        pendingDeleteRunCount={Object.keys(pendingDeleteRunIds).length}
        visibleShellApprovals={visibleShellApprovals}
        shellApprovalQueueLength={shellApprovalQueue.length}
        queuedShellApprovalCount={queuedShellApprovalCount}
        visibleShellApprovalStartedAtById={visibleShellApprovalStartedAtById}
        getShellApprovalTarget={getShellApprovalTarget}
        onOpenShellApprovalRun={(request) => void openShellApprovalRun(request)}
        onRespondToShellApproval={(request, decision) => void respondToShellApproval(request, decision)}
        error={error}
        selectedProjectName={selectedProject?.project.name ?? null}
        detachedCheckoutBranch={detachedCheckoutBranch}
        availableRunBranches={availableRunBranches}
        projectCheckoutBusy={projectCheckoutBusy}
        onDetachedCheckoutBranchChange={setDetachedCheckoutBranch}
        onSubmitCheckoutDetachedProjectBranch={() => void submitCheckoutDetachedProjectBranch()}
        onDismissError={() => {
          setError(null);
          setDetachedCheckoutBranch("");
        }}
        appWarning={appWarning}
        onDismissAppWarning={() => setAppWarning(null)}
        automationStartedToasts={automationStartedToasts}
        onDismissAutomationStartedToast={(runId) => setAutomationStartedToasts((current) => current.filter((toast) => toast.runId !== runId))}
        projectForgeRequestToasts={projectForgeRequestToasts}
        onOpenProjectForgeRequest={openProjectForgeRequest}
        onDismissProjectForgeRequestToast={dismissProjectForgeRequestToast}
        providerCliUpdateToasts={providerCliUpdateToasts.toasts}
        providerCliUpdatingType={providerCliUpdateToasts.updatingType}
        onUpdateProviderCli={(providerType) => void providerCliUpdateToasts.update(providerType)}
        onDismissProviderCliUpdateToast={providerCliUpdateToasts.dismiss}
      />

      {commitDialogRun || publishDialogRun || branchPublishDialogRun || continueDialogRun || confirmDialog ? (
      <LazyPanelErrorBoundary floating label="dialog">
      <Suspense fallback={null}>
      <RunActionDialogs
        busy={busy}
        commitDialogRun={commitDialogRun}
        commitMessage={commitMessage}
        commitSuggestBusy={commitSuggestBusy}
        onCommitMessageChange={setCommitMessage}
        onCommitDialogKeyDown={handleCommitDialogKeyDown}
        onSuggestCommitMessage={() => void suggestCommitMessageWithAi()}
        onSubmitCommitRun={() => void submitCommitRun()}
        onCloseCommitDialog={closeCommitDialog}
        publishDialogRun={publishDialogRun}
        publishOptions={publishOptions}
        pullRequestSourceBranchMode={pullRequestSourceBranchMode}
        pullRequestSourceBranchName={pullRequestSourceBranchName}
        pullRequestTargetBranch={pullRequestTargetBranch}
        pullRequestTitle={pullRequestTitle}
        pullRequestCommitMessage={pullRequestCommitMessage}
        pullRequestDescription={pullRequestDescription}
        pullRequestDraftBusy={pullRequestDraftBusy}
        onPullRequestSourceBranchModeChange={setPullRequestSourceBranchMode}
        onPullRequestSourceBranchNameChange={setPullRequestSourceBranchName}
        onPullRequestTargetBranchChange={setPullRequestTargetBranch}
        onPullRequestTitleChange={setPullRequestTitle}
        onPullRequestCommitMessageChange={setPullRequestCommitMessage}
        onPullRequestDescriptionChange={setPullRequestDescription}
        onPublishDialogKeyDown={handlePublishDialogKeyDown}
        onGeneratePullRequestDraft={() => void generatePullRequestDraft()}
        onSubmitPullRequest={() => void submitPullRequest()}
        onClosePublishDialog={closePublishDialog}
        branchPublishDialogRun={branchPublishDialogRun}
        branchPublishName={branchPublishName}
        branchPublishMode={branchPublishMode}
        branchSuggestBusy={branchSuggestBusy}
        onBranchPublishNameChange={setBranchPublishName}
        onBranchPublishDialogKeyDown={handleBranchPublishDialogKeyDown}
        onSuggestBranchName={() => void suggestBranchNameWithAi()}
        onPublishBranch={() => void publishBranch()}
        onCloseBranchPublishDialog={closeBranchPublishDialog}
        continueDialogRun={continueDialogRun}
        continuePrompt={continuePrompt}
        continueModelId={continueModelId}
        continueIncludeWorkspaceChanges={continueIncludeWorkspaceChanges}
        continueModelOptions={continueDialogRun ? modelsForEntity(continueDialogRun.id) : []}
        onContinuePromptChange={setContinuePrompt}
        onContinueModelIdChange={setContinueModelId}
        onContinueIncludeWorkspaceChangesChange={setContinueIncludeWorkspaceChanges}
        onSubmitContinueRun={() => void submitContinueRun()}
        onCloseContinueRunDialog={closeContinueRunDialog}
        confirmDialog={confirmDialog}
        onResolveConfirmation={resolveConfirmation}
      />
      </Suspense>
      </LazyPanelErrorBoundary>
      ) : null}

    </div>
    </TitleBarSlotContext.Provider>
    </StatusBarSlotsProvider>
    </DeepLinkNavigationContext.Provider>
    </ForgeIssueLinksProvider>
  );
};
