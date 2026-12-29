import { EMPTY_PROJECT_FORGE_ISSUE_PREFERENCES } from "@buildwarden/shared";
import type {
  ChatSummary,
  IntegratedSkillMetadata,
  ProjectForgeIssuePreferences,
  ProjectInsightKind,
  ProjectLabMode,
  ProjectLabSettings,
  ProjectMcpServerConfig,
  ProjectLoopAvailability,
  ModelExecutionProfile,
  ProjectSnapshot,
  ProjectTaskInput,
  ProviderType,
  RunListItem,
  RunOrganizationSnapshot,
  RunMode,
  RunModelConfiguration,
  RunWorkspaceType,
  SupportedIdeKind,
  UnifiedProviderFamily,
  UpdateProjectTaskInput,
} from "@buildwarden/shared";
import { Suspense, useMemo } from "react";
import type { RunComposerSubmission } from "../../lib/run-batch";
import { cn } from "../../lib/cn";
import { Spinner } from "../ui/motion";
import { useOptionalBuildWardenClient } from "../../lib/buildwarden-client";
import { lazyWithPreload, useIdlePreload } from "../../lib/lazy-with-preload";
import { LazyPanelErrorBoundary } from "./lazy-panel-error-boundary";
import { ProjectOverviewTab } from "./ProjectOverviewTab";
import type { ProjectForgeTabProps } from "./ProjectForgeTab";
import type { ProjectPageTab } from "./project-page-tabs";
import type { ProjectRunStats } from "./ProjectStatisticsCard";

// Overview opens with the project; every other tab loads later: the desktop app does so while idle, the web version on first use.
const ProjectForLaterTab = lazyWithPreload(() => import("./ProjectForLaterTab").then((m) => m.ProjectForLaterTab));
const ProjectAiInsightsHistoryPage = lazyWithPreload(() => import("./ProjectAiInsightsHistoryPage").then((m) => m.ProjectAiInsightsHistoryPage));
const ProjectLabTab = lazyWithPreload(() => import("./ProjectLabTab").then((m) => m.ProjectLabTab));
const ProjectLoopsTab = lazyWithPreload(() => import("./ProjectLoopsTab").then((m) => m.ProjectLoopsTab));
const ProjectBranchesPage = lazyWithPreload(() => import("./ProjectBranchesPage").then((m) => m.ProjectBranchesPage));
const ProjectForgeTab = lazyWithPreload(() => import("./ProjectForgeTab").then((m) => m.ProjectForgeTab));
const ProjectSettingsPage = lazyWithPreload(() => import("./ProjectSettingsPage").then((m) => m.ProjectSettingsPage));
const ProjectTasksTab = lazyWithPreload(() => import("./ProjectTasksTab").then((m) => m.ProjectTasksTab));
const ProjectAutomationsPage = lazyWithPreload(() => import("./ProjectAutomationsPage").then((m) => m.ProjectAutomationsPage));
const PRELOADED_TABS = [
  ProjectTasksTab, ProjectForgeTab, ProjectBranchesPage, ProjectSettingsPage, ProjectAutomationsPage, ProjectLoopsTab, ProjectLabTab,
  ProjectForLaterTab, ProjectAiInsightsHistoryPage,
];

const ProjectTabFallback = () => (
  <div className="flex h-full min-h-24 items-center justify-center gap-2 text-xs text-[var(--ec-muted)]">
    <Spinner className="h-4 w-4 text-[var(--ec-accent)]" aria-hidden />
    Loading…
  </div>
);

interface ProjectPageProps {
  project: ProjectSnapshot;
  runOrganization?: RunOrganizationSnapshot;
  activeTab: ProjectPageTab;
  modelOptions: Array<{ id: string; label: string; modelId: string; providerType: ProviderType; providerFamily: UnifiedProviderFamily | null; executionProfile?: ModelExecutionProfile }>;
  configuredIdeKinds: SupportedIdeKind[];
  availableBranches: string[];
  currentProjectBranch: string;
  runMode: RunMode;
  runWorkspaceType: RunWorkspaceType;
  runBaseBranch: string;
  runModelId: string;
  runWorktreeModelIds: string[];
  runModelConfigurations?: Record<string, RunModelConfiguration>;
  submitShortcut: string;
  projectRunStats: ProjectRunStats;
  busy: boolean;
  onSubmitRun: (payload: RunComposerSubmission) => Promise<void>;
  onCreateTask: (input: ProjectTaskInput) => void | Promise<void>;
  onUpdateTask: (taskId: string, input: UpdateProjectTaskInput) => void | Promise<void>;
  onDeleteTask: (taskId: string) => void | Promise<void>;
  onAutomationsChanged: () => void | Promise<void>;
  onStartTask: (taskId: string, prompt: string, modelId: string) => void | Promise<void>;
  onGenerateInsight: (kind: ProjectInsightKind, modelId?: string) => Promise<void>;
  onSetRunForLater: (runId: string) => void | Promise<void>;
  onDeleteRuns: (runs: RunListItem[]) => Promise<boolean>;
  onRestoreRunFromForLater: (runId: string) => void | Promise<void>;
  reasoningEffort: string;
  anthropicEffort: string;
  executionMode: string;
  yoloMode: boolean;
  verificationCommands: string[];
  maxRunMinutes: number;
  maxRunTokens: number;
  mcpServers: ProjectMcpServerConfig[];
  delegationEnabled: boolean;
  delegationAvailable: boolean;
  onReasoningEffortChange: (value: string) => void;
  onAnthropicEffortChange: (value: string) => void;
  onExecutionModeChange: (value: string) => void;
  onYoloModeChange: (value: boolean) => void;
  onVerificationCommandsChange: (value: string[]) => void;
  onMaxRunMinutesChange: (value: number) => void;
  onMaxRunTokensChange: (value: number) => void;
  onMcpServersChange: (value: ProjectMcpServerConfig[]) => void;
  onDelegationEnabledChange: (value: boolean) => void;
  onSelectRun: (runId: string) => void;
  onRunModeChange: (value: RunMode) => void;
  onRunWorkspaceTypeChange: (value: RunWorkspaceType) => void;
  onRunBaseBranchChange: (value: string) => void;
  onProjectBaseBranchChange: (value: string) => void | Promise<void>;
  onRunModelChange: (modelId: string) => void;
  onRunWorktreeModelIdsChange: (modelIds: string[]) => void;
  onRunModelConfigurationsChange?: (configurations: Record<string, RunModelConfiguration>) => void;
  availableIntegratedSkills: IntegratedSkillMetadata[];
  activeIntegratedSkillIds: string[];
  onActiveIntegratedSkillIdsChange: (skillIds: string[]) => void | Promise<void>;
  labSettings: ProjectLabSettings;
  onLabSettingsChange: (settings: ProjectLabSettings) => void | Promise<void>;
  onRunProjectLab: (input: { mode: ProjectLabMode; baseBranch: string; implementationModelId: string; reviewModelId: string }) => void | Promise<void>;
  onDeleteProjectLabThread: (threadId: string) => void | Promise<void>;
  onOpenProjectLabImplementation: (runId: string) => void;
  loopAvailability: ProjectLoopAvailability | null;
  onOpenLoopRun: (runId: string) => void;
  onLoopsChanged: () => void | Promise<void>;
  onBranchesChanged: () => void | Promise<void>;
  onForgeTokenChanged?: () => void;
  onDeleteProject: () => void | Promise<void>;
  onOpenProjectSettings: () => void | Promise<void>;
  reviewRequestTarget?: { url: string; requestId: number } | null;
  /** Chats known to the app, to title the chats linked to an issue. */
  chats?: readonly ChatSummary[];
  issuePreferences?: ProjectForgeIssuePreferences;
  onSaveIssuePreferences?: ProjectForgeTabProps["onSavePreferences"];
  onStartIssueRuns?: ProjectForgeTabProps["onStartIssueRuns"];
  onAskIssue?: ProjectForgeTabProps["onAskIssue"];
  onOpenChat?: (chatId: string) => void;
  onOpenTaskBoard?: () => void;
}

const NO_CHATS: readonly ChatSummary[] = [];
const unavailableIssueAction = async (): Promise<void> => {
  throw new Error("This action is not available here.");
};
const ignoreIssueNavigation = (): void => {};

interface ProjectInsightsTabsProps {
  activeTab: ProjectPageTab;
  project: ProjectSnapshot;
  modelOptions: ProjectPageProps["modelOptions"];
  defaultModelId: string;
  onGenerateInsight: ProjectPageProps["onGenerateInsight"];
  onSelectRun: ProjectPageProps["onSelectRun"];
  onRestoreRunFromForLater: ProjectPageProps["onRestoreRunFromForLater"];
}

const ProjectInsightsTabs = ({ activeTab, project, modelOptions, defaultModelId, onGenerateInsight, onSelectRun, onRestoreRunFromForLater }: ProjectInsightsTabsProps) => (
  <>
    {activeTab === "ai-insights-history" && (
      <ProjectAiInsightsHistoryPage project={project} modelOptions={modelOptions} defaultModelId={defaultModelId} onGenerateInsight={onGenerateInsight} onSelectRun={onSelectRun} />
    )}
    {activeTab === "for-later" && (
      <ProjectForLaterTab runs={project.forLaterRuns} onSelectRun={onSelectRun} onRestoreRunFromForLater={onRestoreRunFromForLater} />
    )}
  </>
);

const pickDefaultModelId = (modelOptions: ProjectPageProps["modelOptions"], runModelId: string): string =>
  modelOptions.some((option) => option.id === runModelId) ? runModelId : (modelOptions[0]?.id ?? "");

export const ProjectPage = ({
  project,
  runOrganization,
  activeTab,
  modelOptions,
  configuredIdeKinds,
  availableBranches,
  currentProjectBranch,
  runMode,
  runWorkspaceType,
  runBaseBranch,
  runModelId,
  runWorktreeModelIds,
  runModelConfigurations = {},
  submitShortcut,
  projectRunStats,
  busy,
  onSubmitRun,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onAutomationsChanged,
  onStartTask,
  onGenerateInsight,
  onSetRunForLater,
  onDeleteRuns,
  onRestoreRunFromForLater,
  reasoningEffort,
  anthropicEffort,
  executionMode,
  yoloMode,
  verificationCommands,
  maxRunMinutes,
  maxRunTokens,
  mcpServers,
  delegationEnabled,
  delegationAvailable,
  onReasoningEffortChange,
  onAnthropicEffortChange,
  onExecutionModeChange,
  onYoloModeChange,
  onVerificationCommandsChange,
  onMaxRunMinutesChange,
  onMaxRunTokensChange,
  onMcpServersChange,
  onDelegationEnabledChange,
  onSelectRun,
  onRunModeChange,
  onRunWorkspaceTypeChange,
  onRunBaseBranchChange,
  onProjectBaseBranchChange,
  onRunModelChange,
  onRunWorktreeModelIdsChange,
  onRunModelConfigurationsChange,
  availableIntegratedSkills,
  activeIntegratedSkillIds,
  onActiveIntegratedSkillIdsChange,
  labSettings,
  onLabSettingsChange,
  onRunProjectLab,
  onDeleteProjectLabThread,
  onOpenProjectLabImplementation,
  loopAvailability,
  onOpenLoopRun,
  onLoopsChanged,
  onBranchesChanged,
  onForgeTokenChanged,
  onDeleteProject,
  onOpenProjectSettings,
  reviewRequestTarget = null,
  chats = NO_CHATS,
  issuePreferences = EMPTY_PROJECT_FORGE_ISSUE_PREFERENCES,
  onSaveIssuePreferences = unavailableIssueAction,
  onStartIssueRuns = unavailableIssueAction,
  onAskIssue = unavailableIssueAction,
  onOpenChat = ignoreIssueNavigation,
  onOpenTaskBoard = ignoreIssueNavigation,
}: ProjectPageProps) => {
  useIdlePreload(PRELOADED_TABS, useOptionalBuildWardenClient()?.capabilities.platform === "electron");
  const defaultTaskModelId = useMemo(() => pickDefaultModelId(modelOptions, runModelId), [modelOptions, runModelId]);
  // Runs moved to For Later still belong to the issue they were started for.
  const issueRuns = useMemo(() => [...project.runs, ...project.forLaterRuns], [project.forLaterRuns, project.runs]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          // Overview, Reviews, and Loops manage their own internal scrolling (Overview scrolls its run history, Loops pins its explainer footer).
          activeTab === "overview" || activeTab === "tasks" || activeTab === "automations" || activeTab === "reviews" || activeTab === "loops" ? "overflow-hidden" : "overflow-y-auto",
        )}
      >
      {/* Keyed by tab: a tab that failed to load does not block the others. */}
      <LazyPanelErrorBoundary key={activeTab} label="project tab">
      <Suspense fallback={<ProjectTabFallback />}>
      {activeTab === "overview" ? (
        <ProjectOverviewTab
          runOrganization={runOrganization}
          projectId={project.project.id}
          projectName={project.project.name}
          repoPath={project.project.repoPath}
          projectKind={project.project.kind}
          runs={project.runs}
          knownPrimaryRuns={[...project.runs, ...project.forLaterRuns]}
          orchestratedRuns={project.orchestratedRuns}
          modelOptions={modelOptions}
          configuredIdeKinds={configuredIdeKinds}
          availableBranches={availableBranches}
          currentProjectBranch={currentProjectBranch}
          runMode={runMode}
          runWorkspaceType={runWorkspaceType}
          runBaseBranch={runBaseBranch}
          runModelId={runModelId}
          runWorktreeModelIds={runWorktreeModelIds}
          runModelConfigurations={runModelConfigurations}
          submitShortcut={submitShortcut}
          projectRunStats={projectRunStats}
          busy={busy}
          reasoningEffort={reasoningEffort}
          anthropicEffort={anthropicEffort}
          executionMode={executionMode}
          yoloMode={yoloMode}
          delegationEnabled={delegationEnabled}
          delegationAvailable={delegationAvailable}
          onSubmitRun={onSubmitRun}
          onSetRunForLater={onSetRunForLater}
          onDeleteRuns={onDeleteRuns}
          onSelectRun={onSelectRun}
          onRunModeChange={onRunModeChange}
          onRunWorkspaceTypeChange={onRunWorkspaceTypeChange}
          onRunBaseBranchChange={onRunBaseBranchChange}
          onRunModelChange={onRunModelChange}
          onRunWorktreeModelIdsChange={onRunWorktreeModelIdsChange}
          onRunModelConfigurationsChange={onRunModelConfigurationsChange}
          onReasoningEffortChange={onReasoningEffortChange}
          onAnthropicEffortChange={onAnthropicEffortChange}
          onExecutionModeChange={onExecutionModeChange}
          onYoloModeChange={onYoloModeChange}
          onDelegationEnabledChange={onDelegationEnabledChange}
        />
      ) : null}

      {activeTab === "tasks" ? (
        <ProjectTasksTab
          projectId={project.project.id}
          tasks={project.tasks}
          modelOptions={modelOptions}
          defaultTaskModelId={defaultTaskModelId}
          busy={busy}
          onCreateTask={onCreateTask}
          onUpdateTask={onUpdateTask}
          onDeleteTask={onDeleteTask}
          onStartTask={onStartTask}
          onOpenRun={onSelectRun}
        />
      ) : null}

      {activeTab === "automations" ? (
        <ProjectAutomationsPage
          projectId={project.project.id}
          projectKind={project.project.kind}
          automations={project.automations ?? []}
          modelOptions={modelOptions}
          defaultModelId={defaultTaskModelId}
          availableBranches={availableBranches}
          projectBaseBranch={project.project.baseBranch}
          onOpenRun={onSelectRun}
          onChanged={onAutomationsChanged}
        />
      ) : null}

      {activeTab === "branches" && project.project.kind === "git" ? (
        <ProjectBranchesPage
          projectId={project.project.id}
          repoPath={project.project.repoPath}
          baseBranch={project.project.baseBranch}
          currentBranch={currentProjectBranch}
          branches={availableBranches}
          busy={busy}
          onBranchesChanged={onBranchesChanged}
          onProjectBaseBranchChange={onProjectBaseBranchChange}
        />
      ) : null}

      {activeTab === "lab" ? (
        <ProjectLabTab
          project={project}
          modelOptions={modelOptions}
          settings={labSettings}
          busy={busy}
          branchOptions={availableBranches}
          selectedBaseBranch={runBaseBranch}
          onBaseBranchChange={onRunBaseBranchChange}
          onSettingsChange={onLabSettingsChange}
          onRunProjectLab={onRunProjectLab}
          onDeleteThread={onDeleteProjectLabThread}
          onOpenImplementationRun={onOpenProjectLabImplementation}
        />
      ) : null}

      {activeTab === "loops" && project.project.kind === "git" ? (
        <ProjectLoopsTab
          project={project}
          modelOptions={modelOptions}
          branchOptions={availableBranches}
          busy={busy}
          availability={loopAvailability}
          onOpenRun={onOpenLoopRun}
          onLoopsChanged={onLoopsChanged}
        />
      ) : null}

      {activeTab === "reviews" && project.project.kind === "git" ? (
        <ProjectForgeTab
          key={project.project.id}
          projectId={project.project.id}
          baseBranch={project.project.baseBranch}
          runs={issueRuns}
          tasks={project.tasks}
          chats={chats}
          modelOptions={modelOptions}
          defaultModelId={defaultTaskModelId}
          preferences={issuePreferences}
          initialRequest={reviewRequestTarget}
          onOpenProjectSettings={onOpenProjectSettings}
          onSavePreferences={onSaveIssuePreferences}
          onStartIssueRuns={onStartIssueRuns}
          onAskIssue={onAskIssue}
          onWorkChanged={onAutomationsChanged}
          onSelectRun={onSelectRun}
          onOpenChat={onOpenChat}
          onOpenTaskBoard={onOpenTaskBoard}
        />
      ) : null}

      <ProjectInsightsTabs
        activeTab={activeTab}
        project={project}
        modelOptions={modelOptions}
        defaultModelId={defaultTaskModelId}
        onGenerateInsight={onGenerateInsight}
        onSelectRun={onSelectRun}
        onRestoreRunFromForLater={onRestoreRunFromForLater}
      />

      {activeTab === "settings" ? (
        <ProjectSettingsPage
          project={project}
          modelOptions={modelOptions}
          availableBranches={availableBranches}
          currentProjectBranch={currentProjectBranch}
          runMode={runMode}
          runWorkspaceType={runWorkspaceType}
          runModelId={runModelId}
          runWorktreeModelIds={runWorktreeModelIds}
          projectRunStats={projectRunStats}
          reasoningEffort={reasoningEffort}
          anthropicEffort={anthropicEffort}
          executionMode={executionMode}
          yoloMode={yoloMode}
          verificationCommands={verificationCommands}
          maxRunMinutes={maxRunMinutes}
          maxRunTokens={maxRunTokens}
          mcpServers={mcpServers}
          busy={busy}
          availableIntegratedSkills={availableIntegratedSkills}
          activeIntegratedSkillIds={activeIntegratedSkillIds}
          onRunModeChange={onRunModeChange}
          onRunWorkspaceTypeChange={onRunWorkspaceTypeChange}
          onProjectBaseBranchChange={onProjectBaseBranchChange}
          onRunModelChange={onRunModelChange}
          onRunWorktreeModelIdsChange={onRunWorktreeModelIdsChange}
          onReasoningEffortChange={onReasoningEffortChange}
          onAnthropicEffortChange={onAnthropicEffortChange}
          onExecutionModeChange={onExecutionModeChange}
          onYoloModeChange={onYoloModeChange}
          onVerificationCommandsChange={onVerificationCommandsChange}
          onMaxRunMinutesChange={onMaxRunMinutesChange}
          onMaxRunTokensChange={onMaxRunTokensChange}
          onMcpServersChange={onMcpServersChange}
          onActiveIntegratedSkillIdsChange={onActiveIntegratedSkillIdsChange}
          onForgeTokenChanged={onForgeTokenChanged}
          onDeleteProject={onDeleteProject}
        />
      ) : null}
      </Suspense>
      </LazyPanelErrorBoundary>
      </div>
    </div>
  );
};
