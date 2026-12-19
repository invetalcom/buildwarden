import { type SessionTitleSettingsProps } from "./SessionTitleSettings";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type {
  AttentionInboxSettings,
  AppLogDirectorySizeInfo,
  AppSnapshot,
  DesignScheme,
  HomeLayout,
  IntegratedSkillMetadata,
  NetworkProxySettingsInput,
  NetworkProxySettingsSnapshot,
  ProviderCapabilityRecheckResult,
  ProviderType,
  RemoteAccessPairingGrant,
  RemoteAccessPairingInput,
  RemoteAccessSession,
  SidebarRunEntrySize,
  IdePathConfig,
  SupportedIdeKind,
  UnifiedProviderFamily,
} from "@buildwarden/shared";
import {
  DEFAULT_RECENT_RUN_DAYS,
  MAX_RECENT_RUN_DAYS,
  MIN_RECENT_RUN_DAYS,
  parseRecentRunDaysSetting,
  parseIdePathConfig,
  serializeIdePathConfig,
  type FollowUpDelivery,
  type KeyboardShortcutId,
} from "@buildwarden/shared";
import { ArrowLeft, Cpu, Database, FolderGit2, Globe, Palette, Settings2, UsersRound } from "lucide-react";
import { APP_VERSION, APP_VERSION_DATE } from "../../lib/app-build-meta";
import {
  emptyModelPresetsByGroup,
  getAiSdkProviderFamilyFromConfigJson,
  getModelPresetsByGroupForProvider,
  getModelPresetsForProvider,
} from "../../lib/openai-model-presets";
import type { AvailableProviderModelsState } from "../../lib/available-provider-models";
import { Button } from "../ui/button";
import { TabList, TabPanel } from "../ui/tabs";
import type { NetworkProxyDraft } from "./settings-network-tab";
import { UserSettingsTab } from "./settings-user-tab";
import { Spinner } from "../ui/motion";
import { LazyPanelErrorBoundary } from "./lazy-panel-error-boundary";
import { HomeLayoutSettingsSection } from "./settings-home-section";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { InstanceTargetSelector, useInstanceContext } from "../../lib/instance-context";

// The User tab opens first; the other tabs load the first time they are opened.
const DesignSchemeEditor = lazy(() => import("./DesignSchemeEditor").then((m) => ({ default: m.DesignSchemeEditor })));
const ProviderModelsSettingsTab = lazy(() => import("./settings-provider-models-tab").then((m) => ({ default: m.ProviderModelsSettingsTab })));
const GitWorkspaceSettingsTab = lazy(() => import("./settings-git-workspace-tab").then((m) => ({ default: m.GitWorkspaceSettingsTab })));
const NetworkSettingsTab = lazy(() => import("./settings-network-tab").then((m) => ({ default: m.NetworkSettingsTab })));
const SkillsSettingsTab = lazy(() => import("./settings-skills-tab").then((m) => ({ default: m.SkillsSettingsTab })));
const OrchestrationSettingsTab = lazy(() => import("./settings-orchestration-tab").then((m) => ({ default: m.OrchestrationSettingsTab })));

const SettingsTabFallback = () => (
  <div className="flex min-h-24 items-center justify-center gap-2 text-xs text-[var(--ec-muted)]">
    <Spinner className="h-4 w-4 text-[var(--ec-accent)]" aria-hidden />
    Loading…
  </div>
);

type SettingsTab = "provider-models" | "orchestration" | "git-workspace" | "skills" | "network" | "appearance" | "user";

interface SettingsPageProps {
  busy: boolean;
  projects: AppSnapshot["projects"];
  projectName: string;
  projectPath: string;
  projectFolderGitWarning: string | null;
  providerLabel: string;
  providerType: ProviderType;
  providerFamily: UnifiedProviderFamily;
  apiKey: string;
  codexBinaryPath: string;
  codexHomePath: string;
  detectedCodexBinaryPath: string | null;
  claudeBinaryPath: string;
  claudeLaunchArgs: string;
  claudeAutoCompactWindow: string;
  detectedClaudeBinaryPath: string | null;
  cursorBinaryPath: string;
  cursorApiEndpoint: string;
  acpCommand: string;
  acpEnv: string;
  detectedCursorBinaryPath: string | null;
  detectedCursorMessage: string | null;
  providerBaseUrl: string;
  providerConfigJson: string;
  providerAzureApiVersion: string;
  selectedProviderId: string;
  modelId: string;
  modelDisplayName: string;
  modelBaseUrl: string;
  autoCheckoutRunBranchOnOpen: boolean;
  autoReleaseRunBranchOnLeave: boolean;
  worktreeStartFromRemoteBase: boolean;
  sessionTitleSettings?: SessionTitleSettingsProps;
  dataRetentionCleanupEnabled: boolean;
  dataRetentionCleanupDays: number;
  pastedTextAttachmentThreshold: number;
  consecutiveToolCallCollapseThreshold: number;
  recentRunDays: number;
  designScheme: DesignScheme;
  /** Design that was active before an agent last changed it, for the undo control. */
  previousDesignScheme?: DesignScheme | null;
  sidebarContrastStrength: number;
  sidebarRunEntrySize: SidebarRunEntrySize;
  sidebarGroupRunsByProject: boolean;
  sidebarHideActiveRuns: boolean;
  sidebarUncategorizedFirst: boolean;
  sidebarUncategorizedSection: boolean;
  attentionInboxSettings: AttentionInboxSettings;
  onAttentionInboxSettingsChange: (value: AttentionInboxSettings) => void;
  homeLayout: HomeLayout;
  onHomeLayoutChange: (layout: HomeLayout) => void | Promise<void>;
  worktreeRootOverrideSettingValue: string;
  enableDevMode: boolean;
  appLogDirPath: string;
  appLogDirectorySize: AppLogDirectorySizeInfo;
  networkProxySettings: NetworkProxySettingsSnapshot;
  remoteAccessEnabled: boolean;
  usageCostTrackingEnabled: boolean;
  providerAccounts: AppSnapshot["providerAccounts"];
  models: AppSnapshot["models"];
  orchestrationTeamSetting: string;
  councilSetting?: string;
  availableModelsByProviderId: Record<string, AvailableProviderModelsState>;
  onBack: () => void;
  onChooseDirectory: () => void;
  onPickDirectory: () => Promise<string | null>;
  onSubmitProject: () => void;
  onSubmitProvider: () => void;
  onSubmitModel: () => void;
  onEnsureAvailableModels: (providerAccountId: string) => void;
  onDeleteProject: (projectId: string) => void;
  onDeleteProviderAccount: (providerAccountId: string) => void;
  onRecheckProviderCapabilities?: (providerAccountId: string) => Promise<ProviderCapabilityRecheckResult>;
  onDeleteModel: (modelId: string) => void;
  onAutoCheckoutRunBranchOnOpenChange: (value: boolean) => void;
  onAutoReleaseRunBranchOnLeaveChange: (value: boolean) => void;
  onWorktreeStartFromRemoteBaseChange: (value: boolean) => void;
  onDataRetentionCleanupEnabledChange: (value: boolean) => void;
  onDataRetentionCleanupDaysChange: (value: number) => void | Promise<void>;
  onPastedTextAttachmentThresholdChange: (value: number) => void | Promise<void>;
  onConsecutiveToolCallCollapseThresholdChange: (value: number) => void | Promise<void>;
  onRecentRunDaysChange: (value: number) => void | Promise<void>;
  onDesignSchemeChange: (scheme: DesignScheme) => void | Promise<void>;
  onSidebarContrastStrengthChange: (value: number) => void;
  onSidebarContrastStrengthCommit: (value: number) => void;
  onSidebarRunEntrySizeChange: (value: SidebarRunEntrySize) => void;
  onSidebarGroupRunsByProjectChange: (value: boolean) => void;
  onSidebarHideActiveRunsChange: (value: boolean) => void;
  onSidebarUncategorizedFirstChange: (value: boolean) => void;
  onSidebarUncategorizedSectionChange: (value: boolean) => void;
  onSaveWorktreeRootOverride: (value: string) => void | Promise<void>;
  onEnableDevModeChange: (value: boolean) => void;
  onProjectNameChange: (value: string) => void;
  onProjectPathChange: (value: string) => void;
  onProviderLabelChange: (value: string) => void;
  onProviderTypeChange: (value: ProviderType) => void;
  onProviderFamilyChange: (value: UnifiedProviderFamily) => void;
  onApiKeyChange: (value: string) => void;
  onCodexBinaryPathChange: (value: string) => void;
  onCodexHomePathChange: (value: string) => void;
  onClaudeBinaryPathChange: (value: string) => void;
  onClaudeLaunchArgsChange: (value: string) => void;
  onClaudeAutoCompactWindowChange: (value: string) => void;
  onCursorBinaryPathChange: (value: string) => void;
  onCursorApiEndpointChange: (value: string) => void;
  onAcpCommandChange: (value: string) => void;
  onAcpEnvChange: (value: string) => void;
  onProviderBaseUrlChange: (value: string) => void;
  onProviderConfigJsonChange: (value: string) => void;
  onProviderAzureApiVersionChange: (value: string) => void;
  onSelectedProviderIdChange: (value: string) => void;
  onModelIdChange: (value: string) => void;
  onModelDisplayNameChange: (value: string) => void;
  onModelBaseUrlChange: (value: string) => void;
  keyboardShortcuts: Record<KeyboardShortcutId, string>;
  onKeyboardShortcutChange: (id: KeyboardShortcutId, value: string) => void;
  followUpDelivery: FollowUpDelivery;
  onFollowUpDeliveryChange: (value: FollowUpDelivery) => void;
  builtInShellAllowlistPatterns: readonly string[];
  shellAllowlistExtraText: string;
  onShellAllowlistExtraSave: (text: string) => void | Promise<void>;
  onOpenAppLogDirectory: () => void | Promise<void>;
  onResetDatabase: () => void | Promise<void>;
  onSaveNetworkProxySettings: (input: NetworkProxySettingsInput) => Promise<NetworkProxySettingsSnapshot>;
  onRemoteAccessEnabledChange: (enabled: boolean) => Promise<void>;
  onUsageCostTrackingEnabledChange: (enabled: boolean) => Promise<void>;
  onCreateRemoteAccessPairing: (input?: RemoteAccessPairingInput) => Promise<RemoteAccessPairingGrant>;
  onListRemoteAccessSessions: () => Promise<RemoteAccessSession[]>;
  onRevokeRemoteAccessSession: (sessionId: string) => Promise<void>;
  idePathsSettingValue: string;
  onSaveIdePaths: (serialized: string) => void | Promise<void>;
  detectedIdePaths: IdePathConfig;
  onPickIdeExecutable: () => Promise<string | null>;
  integratedSkills: IntegratedSkillMetadata[];
  globallyDisabledIntegratedSkillIds: string[];
  onGloballyDisabledIntegratedSkillIdsChange: (skillIds: string[]) => void | Promise<void>;
  onSaveOrchestrationTeam: (serialized: string) => void | Promise<void>;
}

const TAB_CONFIG: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
  { id: "provider-models", label: "Provider & Models", icon: <Cpu className="h-4 w-4" /> },
  { id: "orchestration", label: "Orchestration", icon: <UsersRound className="h-4 w-4" /> },
  { id: "git-workspace", label: "Projects & Workspace", icon: <FolderGit2 className="h-4 w-4" /> },
  { id: "skills", label: "Skills", icon: <Database className="h-4 w-4" /> },
  { id: "network", label: "Network", icon: <Globe className="h-4 w-4" /> },
  { id: "appearance", label: "Appearance", icon: <Palette className="h-4 w-4" /> },
  { id: "user", label: "User Settings", icon: <Settings2 className="h-4 w-4" /> },
];

const userShellLinesFromSavedText = (text: string): string[] =>
  text.split("\n").map((line) => line.trim()).filter(Boolean);

export const SettingsPage = ({
  busy,
  projects,
  projectName,
  projectPath,
  projectFolderGitWarning,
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
  autoCheckoutRunBranchOnOpen,
  autoReleaseRunBranchOnLeave,
  worktreeStartFromRemoteBase,
  sessionTitleSettings,
  dataRetentionCleanupEnabled,
  dataRetentionCleanupDays,
  pastedTextAttachmentThreshold,
  consecutiveToolCallCollapseThreshold,
  recentRunDays,
  designScheme,
  previousDesignScheme = null,
  sidebarContrastStrength,
  sidebarRunEntrySize,
  sidebarGroupRunsByProject,
  sidebarHideActiveRuns,
  sidebarUncategorizedFirst,
  sidebarUncategorizedSection,
  attentionInboxSettings,
  onAttentionInboxSettingsChange,
  homeLayout,
  onHomeLayoutChange,
  worktreeRootOverrideSettingValue,
  enableDevMode,
  appLogDirPath,
  appLogDirectorySize,
  networkProxySettings,
  remoteAccessEnabled,
  usageCostTrackingEnabled,
  providerAccounts,
  models,
  orchestrationTeamSetting,
  councilSetting = "",
  availableModelsByProviderId,
  onBack,
  onChooseDirectory,
  onPickDirectory,
  onSubmitProject,
  onSubmitProvider,
  onSubmitModel,
  onEnsureAvailableModels,
  onDeleteProject,
  onDeleteProviderAccount,
  onRecheckProviderCapabilities,
  onDeleteModel,
  onAutoCheckoutRunBranchOnOpenChange,
  onAutoReleaseRunBranchOnLeaveChange,
  onWorktreeStartFromRemoteBaseChange,
  onDataRetentionCleanupEnabledChange,
  onDataRetentionCleanupDaysChange,
  onPastedTextAttachmentThresholdChange,
  onConsecutiveToolCallCollapseThresholdChange,
  onRecentRunDaysChange,
  onDesignSchemeChange,
  onSidebarContrastStrengthChange,
  onSidebarContrastStrengthCommit,
  onSidebarRunEntrySizeChange,
  onSidebarGroupRunsByProjectChange,
  onSidebarHideActiveRunsChange,
  onSidebarUncategorizedFirstChange,
  onSidebarUncategorizedSectionChange,
  onSaveWorktreeRootOverride,
  onEnableDevModeChange,
  onProjectNameChange,
  onProjectPathChange,
  onProviderLabelChange,
  onProviderTypeChange,
  onProviderFamilyChange,
  onApiKeyChange,
  onCodexBinaryPathChange,
  onCodexHomePathChange,
  onClaudeBinaryPathChange,
  onClaudeLaunchArgsChange,
  onClaudeAutoCompactWindowChange,
  onCursorBinaryPathChange,
  onCursorApiEndpointChange,
  onAcpCommandChange,
  onAcpEnvChange,
  onProviderBaseUrlChange,
  onProviderConfigJsonChange,
  onProviderAzureApiVersionChange,
  onSelectedProviderIdChange,
  onModelIdChange,
  onModelDisplayNameChange,
  onModelBaseUrlChange,
  keyboardShortcuts,
  onKeyboardShortcutChange,
  followUpDelivery,
  onFollowUpDeliveryChange,
  builtInShellAllowlistPatterns,
  shellAllowlistExtraText,
  onShellAllowlistExtraSave,
  onOpenAppLogDirectory,
  onResetDatabase,
  onSaveNetworkProxySettings,
  onRemoteAccessEnabledChange,
  onUsageCostTrackingEnabledChange,
  onCreateRemoteAccessPairing,
  onListRemoteAccessSessions,
  onRevokeRemoteAccessSession,
  idePathsSettingValue,
  onSaveIdePaths,
  detectedIdePaths,
  onPickIdeExecutable,
  integratedSkills,
  globallyDisabledIntegratedSkillIds,
  onGloballyDisabledIntegratedSkillIdsChange,
  onSaveOrchestrationTeam,
}: SettingsPageProps) => {
  const buildwarden = useBuildWardenClient();
  const nativeActions = buildwarden.capabilities.platform === "electron";
  const instanceContext = useInstanceContext();
  const [activeTab, setActiveTab] = useState<SettingsTab>("user");
  const [openAiPresetUserChoseCustom, setOpenAiPresetUserChoseCustom] = useState(false);
  const [userShellPatternsDraft, setUserShellPatternsDraft] = useState(() => userShellLinesFromSavedText(shellAllowlistExtraText));
  const [shellAllowlistSaving, setShellAllowlistSaving] = useState(false);
  const [ideDraft, setIdeDraft] = useState(() => parseIdePathConfig(idePathsSettingValue));
  const [idePathsSaving, setIdePathsSaving] = useState(false);
  const [worktreeRootDraft, setWorktreeRootDraft] = useState(worktreeRootOverrideSettingValue);
  const [worktreeRootSaving, setWorktreeRootSaving] = useState(false);
  const [recentRunDaysDraft, setRecentRunDaysDraft] = useState(() => String(recentRunDays));
  const [networkProxyDraft, setNetworkProxyDraft] = useState<NetworkProxyDraft>({
    ...networkProxySettings,
    password: "",
    clearSavedPassword: false,
  });
  const previousNetworkProxySettingsRef = useRef(networkProxySettings);
  const [networkProxySaving, setNetworkProxySaving] = useState(false);

  const selectedProviderAccount = providerAccounts.find((provider) => provider.id === selectedProviderId) ?? null;
  let selectedProviderFamily: ReturnType<typeof getAiSdkProviderFamilyFromConfigJson> | undefined;
  if (selectedProviderAccount?.providerType === "ai-sdk") {
    selectedProviderFamily = getAiSdkProviderFamilyFromConfigJson(selectedProviderAccount.configJson);
  }
  const openAiPresetsGrouped = selectedProviderAccount
    ? getModelPresetsByGroupForProvider(
        selectedProviderAccount.providerType,
        selectedProviderFamily,
      )
    : emptyModelPresetsByGroup();
  const availableModelsState = selectedProviderId ? availableModelsByProviderId[selectedProviderId] : undefined;

  useEffect(() => {
    setOpenAiPresetUserChoseCustom(false);
  }, [selectedProviderId]);

  useEffect(() => {
    if (!selectedProviderAccount) return;
    const fam =
      selectedProviderAccount.providerType === "ai-sdk"
        ? getAiSdkProviderFamilyFromConfigJson(selectedProviderAccount.configJson)
        : undefined;
    const list = getModelPresetsForProvider(selectedProviderAccount.providerType, fam);
    if (list.length === 0) return;
    const stillValid = list.some(
      (preset) => preset.modelId === modelId.trim() && preset.displayName === modelDisplayName.trim(),
    );
    if (!stillValid) {
      const first = list[0]!;
      onModelIdChange(first.modelId);
      onModelDisplayNameChange(first.displayName);
    }
    // intentionally omit modelId / modelDisplayName and stable callbacks: revalidate only when the selected connection (or its config) changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProviderId, selectedProviderAccount?.id, selectedProviderAccount?.configJson, selectedProviderAccount?.providerType]);

  useEffect(() => {
    setUserShellPatternsDraft(userShellLinesFromSavedText(shellAllowlistExtraText));
  }, [shellAllowlistExtraText]);

  useEffect(() => {
    setIdeDraft(parseIdePathConfig(idePathsSettingValue));
  }, [idePathsSettingValue]);

  useEffect(() => {
    setWorktreeRootDraft(worktreeRootOverrideSettingValue);
  }, [worktreeRootOverrideSettingValue]);

  useEffect(() => {
    setRecentRunDaysDraft(String(recentRunDays));
  }, [recentRunDays]);

  useEffect(() => {
    const previous = previousNetworkProxySettingsRef.current;
    previousNetworkProxySettingsRef.current = networkProxySettings;
    setNetworkProxyDraft((current) => {
      // Preserve in-progress user edits if a deferred network-proxy load resolves mid-edit.
      const isDirtyAgainstPrevious =
        current.enabled !== previous.enabled
        || current.protocol !== previous.protocol
        || current.host.trim() !== previous.host
        || current.port.trim() !== previous.port
        || current.username.trim() !== previous.username
        || current.password.length > 0
        || current.clearSavedPassword;
      if (isDirtyAgainstPrevious) {
        return current.hasPassword === networkProxySettings.hasPassword
          ? current
          : { ...current, hasPassword: networkProxySettings.hasPassword };
      }
      return {
        ...networkProxySettings,
        password: "",
        clearSavedPassword: false,
      };
    });
  }, [networkProxySettings]);

  const normalizedSavedIdePaths = serializeIdePathConfig(parseIdePathConfig(idePathsSettingValue));
  const normalizedIdeDraft = serializeIdePathConfig(ideDraft);
  const idePathsDirty = normalizedIdeDraft !== normalizedSavedIdePaths;
  const normalizedSavedWorktreeRoot = worktreeRootOverrideSettingValue.trim();
  const normalizedWorktreeRootDraft = worktreeRootDraft.trim();
  const worktreeRootDirty = normalizedWorktreeRootDraft !== normalizedSavedWorktreeRoot;
  const recentRunDaysDraftNumber = Number(recentRunDaysDraft);
  const recentRunDaysInvalid =
    !recentRunDaysDraft.trim() ||
    !Number.isFinite(recentRunDaysDraftNumber) ||
    !Number.isInteger(recentRunDaysDraftNumber) ||
    recentRunDaysDraftNumber < MIN_RECENT_RUN_DAYS ||
    recentRunDaysDraftNumber > MAX_RECENT_RUN_DAYS;
  const normalizedRecentRunDaysDraft = recentRunDaysInvalid ? recentRunDays : parseRecentRunDaysSetting(recentRunDaysDraftNumber);
  const savedUserShellLines = userShellLinesFromSavedText(shellAllowlistExtraText);
  const shellAllowlistDirty = JSON.stringify(userShellPatternsDraft) !== JSON.stringify(savedUserShellLines);
  const networkProxyDirty =
    networkProxyDraft.enabled !== networkProxySettings.enabled ||
    networkProxyDraft.protocol !== networkProxySettings.protocol ||
    networkProxyDraft.host.trim() !== networkProxySettings.host ||
    networkProxyDraft.port.trim() !== networkProxySettings.port ||
    networkProxyDraft.username.trim() !== networkProxySettings.username ||
    networkProxyDraft.password.length > 0 ||
    networkProxyDraft.clearSavedPassword;

  const browseIdeExecutable = async (kind: SupportedIdeKind) => {
    try {
      const picked = await onPickIdeExecutable();
      if (picked) {
        setIdeDraft((prev) => ({ ...prev, [kind]: picked }));
      }
    } catch {
      /* App may surface errors */
    }
  };

  const browseWorktreeRootDirectory = async () => {
    try {
      const picked = await onPickDirectory();
      if (picked) {
        setWorktreeRootDraft(picked);
      }
    } catch {
      /* App may surface errors */
    }
  };

  useEffect(() => {
    if (recentRunDaysInvalid || normalizedRecentRunDaysDraft === recentRunDays) {
      return;
    }

    const timeout = window.setTimeout(() => {
      void onRecentRunDaysChange(normalizedRecentRunDaysDraft);
    }, 350);

    return () => window.clearTimeout(timeout);
  }, [normalizedRecentRunDaysDraft, onRecentRunDaysChange, recentRunDays, recentRunDaysInvalid]);

  return (
    <div data-ui="settings-page" data-tab-page="" className="flex h-full min-h-0 flex-col">
      {/* Title and tabs sit on the window backdrop; the tab panel below is the page sheet. */}
      <div data-ui="page-header" className="flex shrink-0 items-center gap-1.5 px-2 pb-2 pt-2 sm:px-2.5 sm:pt-2.5">
        <Button variant="ghost" size="icon" onClick={onBack} className="size-7" aria-label="Back" title="Back">
          <ArrowLeft className="size-4" />
        </Button>
        <h1 className="text-[15px] font-semibold text-[var(--ec-text)]">Settings</h1>
      </div>
      <TabList
        label="Settings sections"
        idBase="settings"
        items={TAB_CONFIG.map((tab) => ({ value: tab.id, label: tab.label, icon: tab.icon }))}
        value={activeTab}
        onChange={setActiveTab}
      />

      {/* The sheet and the tab panel are separate layers: the panel is transparent unless a theme fills it. */}
      <div data-ui="page-sheet">
      <TabPanel id={`settings-panel-${activeTab}`} labelledBy={`settings-tab-${activeTab}`} className="app-scrollbar flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto max-w-5xl">
        <InstanceTargetSelector />
        {instanceContext && <p className="my-2 text-xs text-[var(--ec-muted)]">Appearance and layout apply to this browser across all instances. Provider, workspace, execution, and network settings apply only to the instance above.{!buildwarden.capabilities.settings ? " This instance is read-only." : ""}</p>}
      {/* The boundary stays outside the read-only fieldset, so its reload button works there too. */}
      <LazyPanelErrorBoundary key={activeTab} label="settings tab">
      <fieldset disabled={Boolean(instanceContext && activeTab !== "user" && activeTab !== "appearance" && !buildwarden.capabilities.settings)} className="min-w-0 border-0 p-0">
      <Suspense fallback={<SettingsTabFallback />}>
      {activeTab === "provider-models" ? (
        <ProviderModelsSettingsTab
          busy={busy}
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
          providerAccounts={providerAccounts}
          projects={projects}
          models={models}
          openAiPresetUserChoseCustom={openAiPresetUserChoseCustom}
          openAiPresetsGrouped={openAiPresetsGrouped}
          availableModelsState={availableModelsState}
          onSubmitProvider={onSubmitProvider}
          onSubmitModel={onSubmitModel}
          onEnsureAvailableModels={onEnsureAvailableModels}
          onDeleteProviderAccount={onDeleteProviderAccount}
          {...(onRecheckProviderCapabilities ? { onRecheckProviderCapabilities } : {})}
          onDeleteModel={onDeleteModel}
          onProviderLabelChange={onProviderLabelChange}
          onProviderTypeChange={onProviderTypeChange}
          onProviderFamilyChange={onProviderFamilyChange}
          onApiKeyChange={onApiKeyChange}
          onCodexBinaryPathChange={onCodexBinaryPathChange}
          onCodexHomePathChange={onCodexHomePathChange}
          onClaudeBinaryPathChange={onClaudeBinaryPathChange}
          onClaudeLaunchArgsChange={onClaudeLaunchArgsChange}
          onClaudeAutoCompactWindowChange={onClaudeAutoCompactWindowChange}
          onCursorBinaryPathChange={onCursorBinaryPathChange}
          onCursorApiEndpointChange={onCursorApiEndpointChange}
          onAcpCommandChange={onAcpCommandChange}
          onAcpEnvChange={onAcpEnvChange}
          onProviderBaseUrlChange={onProviderBaseUrlChange}
          onProviderConfigJsonChange={onProviderConfigJsonChange}
          onProviderAzureApiVersionChange={onProviderAzureApiVersionChange}
          onSelectedProviderIdChange={onSelectedProviderIdChange}
          onModelIdChange={onModelIdChange}
          onModelDisplayNameChange={onModelDisplayNameChange}
          onModelBaseUrlChange={onModelBaseUrlChange}
          onSetOpenAiPresetUserChoseCustom={setOpenAiPresetUserChoseCustom}
        />
      ) : null}

      {activeTab === "orchestration" ? (
        <OrchestrationSettingsTab
          models={models}
          providerAccounts={providerAccounts}
          serializedValue={orchestrationTeamSetting}
          councilSerializedValue={councilSetting}
          canEdit={buildwarden.capabilities.orchestrationSettings}
          onSave={onSaveOrchestrationTeam}
        />
      ) : null}

      {activeTab === "git-workspace" ? (
        <GitWorkspaceSettingsTab
          busy={busy}
          projects={projects}
          projectName={projectName}
          projectPath={projectPath}
          projectFolderGitWarning={projectFolderGitWarning}
          autoCheckoutRunBranchOnOpen={autoCheckoutRunBranchOnOpen}
          autoReleaseRunBranchOnLeave={autoReleaseRunBranchOnLeave}
          worktreeStartFromRemoteBase={worktreeStartFromRemoteBase}
          sessionTitleSettings={sessionTitleSettings}
          dataRetentionCleanupEnabled={dataRetentionCleanupEnabled}
          dataRetentionCleanupDays={dataRetentionCleanupDays}
          pastedTextAttachmentThreshold={pastedTextAttachmentThreshold}
          consecutiveToolCallCollapseThreshold={consecutiveToolCallCollapseThreshold}
          worktreeRootDraft={worktreeRootDraft}
          worktreeRootOverrideSettingValue={worktreeRootOverrideSettingValue}
          worktreeRootDirty={worktreeRootDirty}
          worktreeRootSaving={worktreeRootSaving}
          builtInShellAllowlistPatterns={builtInShellAllowlistPatterns}
          userShellPatternsDraft={userShellPatternsDraft}
          shellAllowlistDirty={shellAllowlistDirty}
          shellAllowlistSaving={shellAllowlistSaving}
          onChooseDirectory={onChooseDirectory}
          onBrowseWorktreeRootDirectory={browseWorktreeRootDirectory}
          onSubmitProject={onSubmitProject}
          onDeleteProject={onDeleteProject}
          onAutoCheckoutRunBranchOnOpenChange={onAutoCheckoutRunBranchOnOpenChange}
          onAutoReleaseRunBranchOnLeaveChange={onAutoReleaseRunBranchOnLeaveChange}
          onWorktreeStartFromRemoteBaseChange={onWorktreeStartFromRemoteBaseChange}
          onDataRetentionCleanupEnabledChange={onDataRetentionCleanupEnabledChange}
          onDataRetentionCleanupDaysChange={onDataRetentionCleanupDaysChange}
          onPastedTextAttachmentThresholdChange={onPastedTextAttachmentThresholdChange}
          onConsecutiveToolCallCollapseThresholdChange={onConsecutiveToolCallCollapseThresholdChange}
          onProjectNameChange={onProjectNameChange}
          onProjectPathChange={onProjectPathChange}
          onWorktreeRootDraftChange={setWorktreeRootDraft}
          onSaveWorktreeRootOverride={async () => {
            setWorktreeRootSaving(true);
            try {
              await onSaveWorktreeRootOverride(worktreeRootDraft);
            } finally {
              setWorktreeRootSaving(false);
            }
          }}
          onResetWorktreeRootDraft={() => setWorktreeRootDraft(worktreeRootOverrideSettingValue)}
          onUseDefaultWorktreeRoot={() => setWorktreeRootDraft("")}
          onUserShellPatternsDraftChange={setUserShellPatternsDraft}
          onShellAllowlistExtraSave={async () => {
            setShellAllowlistSaving(true);
            try {
              await onShellAllowlistExtraSave(userShellPatternsDraft.join("\n"));
            } finally {
              setShellAllowlistSaving(false);
            }
          }}
          onResetShellAllowlistDraft={() => setUserShellPatternsDraft([...savedUserShellLines])}
          canBrowseHostPaths={buildwarden.capabilities.directoryPicker}
        />
      ) : null}

      {activeTab === "appearance" ? (
        <DesignSchemeEditor
          scheme={designScheme}
          busy={busy}
          onChange={onDesignSchemeChange}
          previousScheme={previousDesignScheme}
          {...(buildwarden.capabilities.platform === "electron" ? { backgroundImageStore: {
            get: () => buildwarden.getDesignBackgroundImage(),
            set: (image) => buildwarden.setDesignBackgroundImage(image),
          } } : {})}
        />
      ) : null}

      {activeTab === "user" ? (
        <UserSettingsTab
          busy={busy}
          sidebarContrastStrength={sidebarContrastStrength}
          sidebarRunEntrySize={sidebarRunEntrySize}
          sidebarGroupRunsByProject={sidebarGroupRunsByProject}
          sidebarHideActiveRuns={sidebarHideActiveRuns}
          sidebarUncategorizedFirst={sidebarUncategorizedFirst}
          sidebarUncategorizedSection={sidebarUncategorizedSection}
          attentionInboxSettings={attentionInboxSettings}
          onAttentionInboxSettingsChange={onAttentionInboxSettingsChange}
          homeSettings={<HomeLayoutSettingsSection layout={homeLayout} busy={busy} costTrackingEnabled={usageCostTrackingEnabled} onChange={onHomeLayoutChange} />}
          recentRunDaysDraft={recentRunDaysDraft}
          recentRunDaysInvalid={recentRunDaysInvalid}
          recentRunDaysMin={MIN_RECENT_RUN_DAYS}
          recentRunDaysMax={MAX_RECENT_RUN_DAYS}
          recentRunDaysDefault={DEFAULT_RECENT_RUN_DAYS}
          enableDevMode={enableDevMode}
          appLogDirPath={appLogDirPath}
          appLogDirectorySize={appLogDirectorySize}
          ideDraft={ideDraft}
          detectedIdePaths={detectedIdePaths}
          idePathsDirty={idePathsDirty}
          idePathsSaving={idePathsSaving}
          keyboardShortcuts={keyboardShortcuts}
          followUpDelivery={followUpDelivery}
          onFollowUpDeliveryChange={onFollowUpDeliveryChange}
          onSidebarContrastStrengthChange={onSidebarContrastStrengthChange}
          onSidebarContrastStrengthCommit={onSidebarContrastStrengthCommit}
          onSidebarRunEntrySizeChange={onSidebarRunEntrySizeChange}
          onSidebarGroupRunsByProjectChange={onSidebarGroupRunsByProjectChange}
          onSidebarHideActiveRunsChange={onSidebarHideActiveRunsChange}
          onSidebarUncategorizedFirstChange={onSidebarUncategorizedFirstChange}
          onSidebarUncategorizedSectionChange={onSidebarUncategorizedSectionChange}
          onRecentRunDaysDraftChange={setRecentRunDaysDraft}
          onEnableDevModeChange={onEnableDevModeChange}
          onKeyboardShortcutChange={onKeyboardShortcutChange}
          onOpenAppLogDirectory={onOpenAppLogDirectory}
          onExportDataBackup={(password) => buildwarden.exportDataBackup({ password })}
          onSelectDataBackupForImport={() => buildwarden.selectDataBackupForImport()}
          onImportDataBackup={(input) => buildwarden.importDataBackup(input)}
          onResetDatabase={onResetDatabase}
          onLoadDatabaseStorageInfo={() => buildwarden.getDatabaseStorageInfo()}
          onCompactDatabase={() => buildwarden.compactDatabase()}
          onIdeDraftChange={setIdeDraft}
          onSaveIdePaths={async () => {
            setIdePathsSaving(true);
            try {
              await onSaveIdePaths(serializeIdePathConfig(ideDraft));
            } finally {
              setIdePathsSaving(false);
            }
          }}
          onResetIdeDraft={() => setIdeDraft(parseIdePathConfig(idePathsSettingValue))}
          onPickIdeExecutable={browseIdeExecutable}
          nativeActions={nativeActions}
        />
      ) : null}

      {activeTab === "skills" ? (
        <SkillsSettingsTab
          skills={integratedSkills}
          globallyDisabledSkillIds={globallyDisabledIntegratedSkillIds}
          onDisabledSkillIdsChange={onGloballyDisabledIntegratedSkillIdsChange}
        />
      ) : null}

      {activeTab === "network" ? (
        <NetworkSettingsTab
          draft={networkProxyDraft}
          dirty={networkProxyDirty}
          saving={networkProxySaving}
          onDraftChange={setNetworkProxyDraft}
          onSave={async () => {
            setNetworkProxySaving(true);
            try {
              const saved = await onSaveNetworkProxySettings({
                enabled: networkProxyDraft.enabled,
                protocol: networkProxyDraft.protocol,
                host: networkProxyDraft.host,
                port: networkProxyDraft.port,
                username: networkProxyDraft.username,
                ...(networkProxyDraft.password ? { password: networkProxyDraft.password } : {}),
                clearSavedPassword: networkProxyDraft.clearSavedPassword,
              });
              setNetworkProxyDraft({
                ...saved,
                password: "",
                clearSavedPassword: false,
              });
            } finally {
              setNetworkProxySaving(false);
            }
          }}
          onReset={() =>
            setNetworkProxyDraft({
              ...networkProxySettings,
              password: "",
              clearSavedPassword: false,
            })
          }
          remoteAccessEnabled={remoteAccessEnabled}
          onRemoteAccessEnabledChange={onRemoteAccessEnabledChange}
          onCreateRemoteAccessPairing={onCreateRemoteAccessPairing}
          onListRemoteAccessSessions={onListRemoteAccessSessions}
          onRevokeRemoteAccessSession={onRevokeRemoteAccessSession}
          showRemoteAccess={nativeActions}
          usageCostTrackingEnabled={usageCostTrackingEnabled}
          onUsageCostTrackingEnabledChange={onUsageCostTrackingEnabledChange}
        />
      ) : null}
      </Suspense>
      </fieldset>
      </LazyPanelErrorBoundary>
      <footer className="mt-8 overflow-x-auto border-t border-[var(--ec-border)] pt-4 pb-1 text-center text-[11px] text-[var(--ec-muted)]">
        <p className="whitespace-nowrap">
          <span className="font-medium text-[var(--ec-muted)]">
            BuildWarden <span className="tabular-nums">v{APP_VERSION}</span>
            {APP_VERSION_DATE && APP_VERSION_DATE !== "—" ? (
              <>
                {" "}
                - <span className="tabular-nums">{APP_VERSION_DATE}</span>
              </>
            ) : null}
          </span>
          <span className="text-[var(--ec-faint)]"> - </span>
          <span>invetalcom</span>
          <span className="text-[var(--ec-faint)]"> - </span>
          <a
            href="mailto:ai-support@r-kellner.de"
            className="text-[var(--ec-accent)] underline decoration-[var(--ec-accent-ring)] underline-offset-2 transition hover:text-[var(--ec-accent-strong)]"
          >
            ai-support@r-kellner.de
          </a>
        </p>
      </footer>
        </div>
      </TabPanel>
      </div>
    </div>
  );
};
