import { isAttachmentBlobId, isAutomationScheduleKind, isSkillImportInput, isSkillSelection } from "@buildwarden/shared";
import { configureMcpStdioRelay } from "@buildwarden/agent-runtime";
import { OutsideAgentMcp } from "./outside-agent-mcp";
import { registerUserInputRemoteOperations } from "./user-input-remote";
import { startAttachmentStorageMaintenance } from "./attachment-storage-maintenance";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { remoteSnapshotUpdate } from "./remote-snapshot";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, protocol } from "electron";
import { ActiveWorkPower } from "./active-work-power";
import { getDefaultDatabasePath, BuildWardenDatabase } from "@buildwarden/db";
import { disposeContextTokenizerWorker } from "./context-tokenizer-worker-client";
import { disposeWorktreeDiffWorker } from "./run-worktree-diff-worker";
import { isQueueFollowUpRemoteArgs, isUpdateFollowUpQueueRemoteArgs, omittedRemoteArg } from "./follow-up-queue-remote-args";
import {
  RemoteAccessServer,
  RemoteAuthService,
  RemoteOperationRegistry,
  defineRemoteArgsValidator,
  validateNoRemoteArgs,
  type RemoteHostEventSource,
} from "@buildwarden/remote-server";
import {
  APP_SETTING_KEYS,
  DESIGN_SCHEME_PRESETS,
  IPC_CHANNELS,
  PROJECT_INSIGHT_KINDS,
  isAnswerAutomationQuestionInput,
  isAttentionAcknowledgementBatch,
  isManageOwnedProcessesInput,
  isOwnedProcessOutputCursor,
  isOwnedProcessOwner,
  isProviderCliUpdateProviderType,
  isRunSectionName,
  isRunSectionColor,
  isUpdateRunOrganizationInput,
  type UpdateRunOrganizationInput,
  getDefaultDesignScheme,
  isUiTheme,
  parseSupportedIdeKind,
  parseRemoteAccessEnabledSetting,
  parseRemoteAccessExposure,
  parseRemoteAccessPortSetting,
  parseRemoteAccessWebOriginsSetting,
  remoteAccessAlternativePorts,
  normalizeRemoteAccessWebOrigin,
  parseDesignScheme,
  parseDesignSchemeJson,
  serializeDesignScheme,
  uiThemeToLegacyDarkMode,
  WINDOWS_TITLEBAR_OVERLAY_HEIGHT,
  type AppMenuSection,
  type ChatInput,
  type DataBackupExportInput,
  type DataBackupImportInput,
  type DesignScheme,
  type ListAvailableProviderModelsInput,
  type ModelInput,
  type NetworkProxySettingsInput,
  type ProjectInput,
  type ProjectActivityQueryInput,
  type ProjectForgePrMonitorConfig,
  type ProjectForgeRequestNotificationPayload,
  type ProviderAccountInput,
  type RemoteAccessPairingGrant,
  type RemoteAccessPairingInput,
  type RemoteAccessStatus,
  type RendererLogPayload,
  type RunChatInput,
  type RunInput,
  type AcpAgentSessionImportInput,
  type RemoteAccessAgentToken,
  type LinkedHostInput,
  REMOTE_ACCESS_MCP_PATH,
  type UsageCostReportInput,
  type SubscriptionLimitsInput,
  type SubscriptionResetInput,
  type UserAnchoredHistoryPageRequest,
  type RunWorkspaceFileInput,
  designTitlebarColor,
} from "@buildwarden/shared";
import { AppController } from "./app-controller";
import { DesignThemeService } from "./design-theme-service";
import { DEV_DB_FILE_NAME, DEV_SECRETS_FILE_NAME, PROD_DB_FILE_NAME, PROD_SECRETS_FILE_NAME } from "./development-data";
import { registerAttentionInboxIpc } from "./attention-inbox-ipc";
import { flushAppLogger, flushAppLoggerSync, getAppLogDirPath, initializeAppLogger, logError, logInfo, logWarn } from "./logger";
import { createMainProcessErrorHandlers } from "./main-process-errors";
import { loadRemoteAuthKey } from "./remote-auth-key";
import { ElectronSecretStore } from "./secret-store";
import { registerRunTerminalIpc } from "./run-terminal-ipc";
import { reconcileCriticalStartupState, reconcileDeferredStartupState } from "./startup-reconciliation";
import type { DesktopPlatformServices } from "./desktop-platform-services";
import { ElectronDesktopPlatformServices, isSafeExternalUrl } from "./electron-desktop-platform";
import { isAppNavigationUrl, routeLeavingNavigation } from "./main-window-navigation";
import { isAllowedEmbeddedFrameUrl } from "./embedded-frame-navigation";
import { HostEventBus } from "./host-events";
import { registerHostEventIpc } from "./host-events-ipc";
import { isManageOwnedProcessesRemoteArgs, isOwnedProcessesRemoteArgs, isOwnedProcessOutputRemoteArgs } from "./owned-processes/remote-args";
import { HostTerminalService, terminalRunId } from "./host-terminal-service";
import { TailscaleServeService } from "./tailscale-serve-service";
import { HostDirectoryService } from "./host-directory-service";
import { HostBrowserService } from "./host-browser-service";
import { DeepLinkHandler, deepLinkSchemeFor, registerDeepLinkProtocol } from "./deep-link-handler";
import { takeEarlyOpenUrls } from "./early-open-url";
import { createHostControlHandlers } from "./headless/control-handlers";
import { controlSocketPath } from "./headless/control-protocol";
import { HostControlServer } from "./headless/control-server";
import { HeadlessPlatformServices } from "./headless/headless-platform";
import { currentLaunch, HOST_CHILD_ENV, isHeadlessHost } from "./headless/launch";
import { RESTART_EXIT_CODE, SUPERVISED_ENV } from "./headless/systemd-unit";
import { SecretKeyFile } from "./secret-key-file";
import { createRendererCrashRecovery } from "./renderer-crash-recovery";
import { createRendererRequestHandler, RENDERER_INDEX_URL, RENDERER_SCHEME } from "./renderer-protocol";
import { migrateFileOriginRendererStorage } from "./renderer-storage-migration";
import {
  applyPendingDataRestore,
  DataBackupService,
  writePendingDataRestore,
} from "./data-backup-service";

const mainDir = dirname(fileURLToPath(import.meta.url));
// ACP agents without HTTP MCP reach BuildWarden's tools through this stdio relay. It is this
// executable run as Node, so it needs no separate runtime; workers inherit the setting.
configureMcpStdioRelay({ command: process.execPath, args: [join(mainDir, "mcp-stdio-relay.js")], env: { ELECTRON_RUN_AS_NODE: "1" } });
let mainWindow: BrowserWindow | null = null;
/** Set once bootstrap creates the first window; links before that wait for the renderer to collect them. */
let mainWindowBootstrapped = false;
let activeHostBrowser: HostBrowserService | null = null;
const USE_CUSTOM_WINDOWS_TITLEBAR = process.platform === "win32";
/** Time the renderer gets to draw its first snapshot before optional startup work begins. */
const FIRST_CONTENT_SETTLE_MS = 300;
/** Starts optional startup work anyway when the renderer never asks for a snapshot. */
const FIRST_CONTENT_FALLBACK_MS = 5_000;
let currentDesignScheme: DesignScheme = getDefaultDesignScheme("dark");

/** This process serves remote clients only: it never opens a window, a dialog or a menu. */
const headless = isHeadlessHost();
if (headless) process.env[HOST_CHILD_ENV] = "1";
/** Exit status of the next quit; a service manager restarts the host on anything but 0. */
let quitExitCode = 0;

const quitWith = (exitCode: number): void => {
  quitExitCode = exitCode;
  app.quit();
};
// Electron always exits with 0 after app.quit(); every shutdown step has run by now.
app.on("quit", () => {
  if (quitExitCode !== 0) process.exit(quitExitCode);
});

/** A supervised host leaves the restart to its service manager, which would lose track of a relaunched process. */
const restartApp = (): void => {
  if (headless && process.env[SUPERVISED_ENV] === "1") {
    quitWith(RESTART_EXIT_CODE);
    return;
  }
  app.relaunch();
  app.quit();
};

const focusMainWindow = (): void => {
  if (headless) return;
  if (!mainWindow) {
    createMainWindow(currentDesignScheme);
  }
  if (!mainWindow) {
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
};

const hostEvents = new HostEventBus();
const desktopPlatform: DesktopPlatformServices = headless
  ? new HeadlessPlatformServices()
  : new ElectronDesktopPlatformServices(() => mainWindow, focusMainWindow);

/**
 * `buildwarden://` links. bootstrap.ts holds the single-instance lock, so links from a second
 * launch arrive here through `second-instance`; macOS delivers them through `open-url`, which can
 * fire before the app is ready and must be registered at load time.
 */
const deepLinks = new DeepLinkHandler({
  scheme: deepLinkSchemeFor(app.isPackaged),
  // Until bootstrap creates the window (it may still be restoring data after ready), the link stays
  // pending and the renderer collects it on mount; creating a window here would open a second one.
  focusWindow: () => {
    if (mainWindowBootstrapped) focusMainWindow();
  },
  notifyRenderer: () => {
    const webContents = mainWindow?.webContents;
    if (webContents && !webContents.isDestroyed()) webContents.send(IPC_CHANNELS.deepLinkReceived);
  },
  log: (message, metadata) => logInfo(message, metadata),
});
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (!deepLinks.handleUrl(url)) logWarn("Ignored an unrecognized link.", { scheme: url.split(":", 1)[0] });
});
app.on("second-instance", (_event, argv) => {
  // A plain second launch carries no link; it still brings the existing window forward.
  if (!deepLinks.handleArgv(argv) && mainWindowBootstrapped) focusMainWindow();
});
ipcMain.handle(IPC_CHANNELS.consumePendingDeepLink, () => deepLinks.consumePending());
// The window loads while bootstrap still registers handlers. A preload call that arrives too early
// waits on this instead of polling; it settles when the last handler is registered.
let markHandlersReady: () => void = () => undefined;
const handlersReady = new Promise<void>((resolve) => {
  markHandlersReady = resolve;
});
ipcMain.handle(IPC_CHANNELS.handlersReady, () => handlersReady);

const isStepContentArgs = (args: unknown[]): args is ["run" | "chat", string] =>
  args.length === 2 && (args[0] === "run" || args[0] === "chat") && typeof args[1] === "string" && args[1].length > 0 &&
  args[1].length <= 200;

const publishProjectForgeRequestOpen = (payload: { projectId: string; prUrl: string }): void => {
  focusMainWindow();
  const publish = () => hostEvents.publish("forgeRequestOpen", payload);
  if (mainWindow?.webContents.isLoading()) {
    mainWindow.webContents.once("did-finish-load", publish);
    return;
  }
  publish();
};

type ProjectForgeMonitorState = {
  /** What the monitor was last resolved to. Every check reads it, so the timer never works from an older copy. */
  config: ProjectForgePrMonitorConfig;
  timer: ReturnType<typeof setInterval>;
  seenRequestKeys: Set<string>;
  baselineComplete: boolean;
  inFlight: boolean;
};

const projectForgeMonitorStates = new Map<string, ProjectForgeMonitorState>();

const projectForgeRequestKey = (item: { provider: string; number: number }): string => `${item.provider}:${String(item.number)}`;

const runProjectForgeMonitorCheck = async (
  controller: AppController,
  projectId: string,
): Promise<void> => {
  const state = projectForgeMonitorStates.get(projectId);
  if (!state || state.inFlight) {
    return;
  }
  const config = state.config;
  /** False once the monitor was restarted for another repository or interval. A retired check announces nothing more. */
  const isCurrent = (): boolean => projectForgeMonitorStates.get(projectId) === state;
  /** Asked again after every wait: the monitor is still this one and background checks are still on. */
  const stillWanted = (): boolean => isCurrent() &&
    controller.shouldRunProjectForgeBackgroundCheck(config.projectId, !state.baselineComplete);

  if (!stillWanted()) return;

  state.inFlight = true;
  try {
    const result = await controller.listProjectForgeRequests(config.projectId, { state: "open" });
    if (!stillWanted()) return;
    try {
      const changedTasks = await controller.syncProjectTaskPullRequestStatuses(config.projectId, true);
      for (const task of changedTasks) {
        hostEvents.publish("task", {
          projectId: task.projectId,
          taskId: task.id,
          status: task.status,
        });
      }
    } catch (error) {
      logWarn("Failed to reconcile task statuses; continuing PR/MR notification check.", {
        projectId: config.projectId,
        projectName: config.projectName,
        provider: config.provider,
        error,
      });
    }
    if (!stillWanted()) return;
    try {
      // Issues share the PR/MR check interval; their first check only records a baseline.
      const issueNotifications = await controller.collectProjectForgeIssueNotifications(config);
      // Collecting already recorded these as seen, so only a retired monitor may drop them.
      if (!isCurrent()) return;
      for (const payload of issueNotifications) {
        hostEvents.publish("forgeRequestNotification", payload);
        desktopPlatform.showProjectForgeRequestNotification({
          payload,
          onOpen: () => publishProjectForgeRequestOpen(payload),
        });
      }
    } catch (error) {
      logWarn("Failed to check Git hosting for issue updates; continuing PR/MR notification check.", {
        projectId: config.projectId,
        projectName: config.projectName,
        provider: config.provider,
        error,
      });
    }
    if (!stillWanted()) return;
    const openRequests = result.items.filter((item) => item.state === "open" || item.state === "opened");
    const currentKeys = new Set(openRequests.map(projectForgeRequestKey));

    if (!state.baselineComplete) {
      state.seenRequestKeys = currentKeys;
      state.baselineComplete = true;
      return;
    }

    const newRequests = openRequests.filter((item) => !state.seenRequestKeys.has(projectForgeRequestKey(item)));
    state.seenRequestKeys = new Set([...state.seenRequestKeys, ...currentKeys]);

    for (const item of newRequests) {
      const payload: ProjectForgeRequestNotificationPayload = {
        projectId: config.projectId,
        prUrl: item.url,
        projectName: config.projectName,
        repoLabel: config.repoLabel,
        title: item.title,
        author: item.author,
        providerLabel: config.provider === "gitlab" ? "MR" : "PR",
      };
      hostEvents.publish("forgeRequestNotification", payload);
      desktopPlatform.showProjectForgeRequestNotification({
        payload,
        onOpen: () => publishProjectForgeRequestOpen(payload),
      });
    }
  } catch (error) {
    logWarn("Failed to check Git hosting for new open PRs/MRs.", {
      projectId: config.projectId,
      projectName: config.projectName,
      provider: config.provider,
      error,
    });
  } finally {
    // Only this check's own state: a monitor restarted meanwhile tracks its own check.
    state.inFlight = false;
  }
};

/**
 * A different interval or repository starts the monitor over. Requests of another repository must
 * become the new baseline instead of being announced as new.
 */
const isSameProjectForgeMonitor = (left: ProjectForgePrMonitorConfig, right: ProjectForgePrMonitorConfig): boolean =>
  left.intervalMinutes === right.intervalMinutes && left.provider === right.provider && left.repoLabel === right.repoLabel;

const refreshProjectForgePrMonitors = async (controller: AppController): Promise<void> => {
  const configs = await controller.listProjectForgePrMonitorConfigs();
  const activeProjectIds = new Set(configs.map((config) => config.projectId));

  for (const [projectId, state] of projectForgeMonitorStates) {
    if (!activeProjectIds.has(projectId)) {
      clearInterval(state.timer);
      projectForgeMonitorStates.delete(projectId);
    }
  }

  for (const config of configs) {
    const current = projectForgeMonitorStates.get(config.projectId);
    if (current && isSameProjectForgeMonitor(current.config, config)) {
      current.config = config;
      continue;
    }
    if (current) {
      clearInterval(current.timer);
    }

    const timer = setInterval(() => {
      void runProjectForgeMonitorCheck(controller, config.projectId);
    }, config.intervalMinutes * 60_000);

    projectForgeMonitorStates.set(config.projectId, {
      config,
      timer,
      seenRequestKeys: new Set(),
      baselineComplete: false,
      inFlight: false,
    });

    void runProjectForgeMonitorCheck(controller, config.projectId);
  }
};

const getAppIconPath = (): string | undefined => {
  const iconFile = process.platform === "win32" ? "icon.ico" : "icon.png";
  const candidate = app.isPackaged ? join(process.resourcesPath, "icons", iconFile) : join(mainDir, "../../build", iconFile);
  return existsSync(candidate) ? candidate : undefined;
};

try {
  app.setAppLogsPath();
  initializeAppLogger(app.getPath("logs"));
} catch (error) {
  console.error("[buildwarden:error] Failed to set Electron logs path", error);
}

/** Interface size a theme asks for. The page is zoomed by it; 1 leaves the window as it is. */
const interfaceScale = (scheme: DesignScheme): number => scheme.customization?.layout?.scale ?? 1;

const getWindowThemeColors = (scheme: DesignScheme) => {
  return {
    backgroundColor: designTitlebarColor(scheme),
    titleBarOverlay: {
      color: designTitlebarColor(scheme),
      symbolColor: scheme.colors.text,
      // The title bar is part of the zoomed page, so the strip for the window buttons grows with it.
      height: Math.round(WINDOWS_TITLEBAR_OVERLAY_HEIGHT * interfaceScale(scheme)),
    },
  };
};

const applyWindowTheme = (scheme: DesignScheme) => {
  if (!mainWindow) {
    return;
  }

  const colors = getWindowThemeColors(scheme);
  mainWindow.setBackgroundColor(colors.backgroundColor);
  if (USE_CUSTOM_WINDOWS_TITLEBAR) {
    mainWindow.setTitleBarOverlay(colors.titleBarOverlay);
  }
  const scale = interfaceScale(scheme);
  if (Math.abs(mainWindow.webContents.getZoomFactor() - scale) > 0.001) mainWindow.webContents.setZoomFactor(scale);
};

/**
 * Last applied theme, cached outside the database so the window can be created
 * with the right chrome immediately at boot, before the database has loaded.
 */
const themeCachePath = (): string => join(app.getPath("userData"), "window-theme.json");

const readCachedDesignScheme = (): DesignScheme => {
  try {
    const rawText = readFileSync(themeCachePath(), "utf8");
    const raw = JSON.parse(rawText) as { uiTheme?: unknown; designScheme?: unknown };
    const scheme = parseDesignSchemeJson(typeof raw.designScheme === "string" ? raw.designScheme : JSON.stringify(raw.designScheme));
    if (scheme) return scheme;
    return getDefaultDesignScheme(isUiTheme(raw.uiTheme) ? raw.uiTheme : "dark");
  } catch {
    return getDefaultDesignScheme("dark");
  }
};

const writeCachedDesignScheme = (scheme: DesignScheme): void => {
  try {
    writeFileSync(themeCachePath(), JSON.stringify({ uiTheme: scheme.mode, designScheme: scheme }));
  } catch {
    // Best-effort cache; boot falls back to dark when missing.
  }
};

const designSchemesForMenu = (activeScheme: DesignScheme): readonly DesignScheme[] =>
  DESIGN_SCHEME_PRESETS.some((scheme) => scheme.id === activeScheme.id)
    ? DESIGN_SCHEME_PRESETS
    : [...DESIGN_SCHEME_PRESETS, activeScheme];

const bootstrap = async (): Promise<void> => {
  const bootStartedAt = Date.now();
  const userDataPath = app.getPath("userData");
  const logDirPath = app.getPath("logs");
  const isDevelopmentDataMode = !app.isPackaged;
  const dataDirPath = join(userDataPath, "data");
  const databaseFileName = isDevelopmentDataMode ? DEV_DB_FILE_NAME : PROD_DB_FILE_NAME;
  const secretsFileName = isDevelopmentDataMode ? DEV_SECRETS_FILE_NAME : PROD_SECRETS_FILE_NAME;
  const pendingRestoreMarkerPath = join(userDataPath, "pending-data-restore.json");
  initializeAppLogger(logDirPath);
  logInfo("Bootstrapping BuildWarden main process.", {
    userDataPath,
    logDirPath,
    dataMode: isDevelopmentDataMode ? "development" : "production",
    databaseFileName,
    secretsFileName,
    platform: process.platform,
    version: app.getVersion(),
    processUptimeMs: Math.round(process.uptime() * 1000),
  });

  try {
    const restored = await applyPendingDataRestore({
      markerPath: pendingRestoreMarkerPath,
      dataDirectory: dataDirPath,
      databaseFileName,
      secretsFileName,
    });
    if (restored) logInfo("Applied a pending BuildWarden data restore.");
  } catch (error) {
    logError("Failed to apply a pending BuildWarden data restore; the previous data was retained where possible.", { error });
    if (!headless) {
      dialog.showErrorBox(
        "BuildWarden could not restore the backup",
        `${error instanceof Error ? error.message : String(error)}\n\nThe previous data was retained where possible.`,
      );
    }
  }

  // Show the window and start loading the renderer immediately; the database
  // and controller initialize in parallel. The preload bridge retries briefly
  // when an IPC handler has not been registered yet.
  currentDesignScheme = readCachedDesignScheme();
  if (!headless) {
    registerRendererProtocol();
    // The main window exists first, so the short-lived migration window can neither be taken for
    // the first application window nor close the last one.
    createMainWindow(currentDesignScheme, process.env.ELECTRON_RENDERER_URL ? undefined : migrateRendererStorage);
    mainWindowBootstrapped = true;
  }
  const windowCreatedAt = Date.now();
  let firstPaintAfterMs: number | null = null;
  mainWindow?.once("ready-to-show", () => {
    firstPaintAfterMs = Date.now() - bootStartedAt;
  });

  const db = new BuildWardenDatabase(getDefaultDatabasePath(dataDirPath, databaseFileName));
  await db.init();
  const hostTerminal = new HostTerminalService(undefined, () => db.getTerminalDefaultShell());
  const dbReadyAt = Date.now();

  const secretStore = new ElectronSecretStore(join(dataDirPath, secretsFileName), {
    keyFile: SecretKeyFile.forDataDirectory(userDataPath),
    ignoreKeyring: headless,
  });
  secretStore.protectPlaintextEntries();
  const dataBackupService = new DataBackupService({
    database: db,
    secretStore,
    dataDirectory: dataDirPath,
    appVersion: app.getVersion(),
  });
  const hostDirectory = new HostDirectoryService();
  const controllerRef: { current: AppController | null } = { current: null };
  const hostBrowser = new HostBrowserService({
    getMainWindow: () => mainWindow,
    headless,
    resolveRunProjectId: async (runId) => {
      if (!controllerRef.current) throw new Error("The application controller is still starting.");
      return (await controllerRef.current.getRunDetail(runId)).run.projectId;
    },
  });
  activeHostBrowser = hostBrowser;
  const activeWorkPower = new ActiveWorkPower(powerSaveBlocker);
  // The menu refresh is defined after the controller; agents can only change the design once the app runs.
  const designChanged: { notify: () => void } = { notify: () => undefined };
  const designTheme = new DesignThemeService({
    dataDirPath,
    getSettings: () => db.getSettings(),
    setSetting: (key, value) => db.setSetting(key, value),
    onDesignChanged: () => designChanged.notify(),
  });
  app.once("will-quit", () => {
    activeWorkPower.dispose();
    flushAppLoggerSync();
  });
  const controller = new AppController(
    db,
    secretStore,
    logDirPath,
    desktopPlatform,
    hostTerminal,
    hostEvents,
    {
      onAgentActivityChanged: (active) => activeWorkPower.setActive(active),
      onRunDeleted: (runId) => hostBrowser.disposeRun(runId),
      // A headless host is watched through its clients at any time, so its background checks stay on.
      isAppVisible: () => headless || Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()),
      executeBrowserTool: (runId, callId, args) => hostBrowser.executeAgentTool(runId, callId, args),
      executeThemeTool: (callId, toolName, args, options) => designTheme.executeTool(callId, toolName, args, options),
      onRunBrowserActive: (runId, active) => hostBrowser.setAgentActive(runId, active),
      onProviderCliUpdateAvailable: (status) => desktopPlatform.showProviderCliUpdateNotification(status),
    },
  );
  controllerRef.current = controller;
  hostBrowser.onEvent((event) => {
    if (event.type === "frame") return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.runBrowserEvent, event);
    }
  });
  // Settles shortly after the first snapshot is served, so the renderer can draw it before optional
  // startup work (orchestration/loop reconciliation, Tailscale CLI, pull request checks) competes for CPU.
  let markFirstSnapshotServed: () => void = () => undefined;
  let firstSnapshotServedAfterMs: number | null = null;
  const afterFirstContent = headless ? Promise.resolve() : new Promise<void>((resolve) => {
    const fallback = setTimeout(resolve, FIRST_CONTENT_FALLBACK_MS);
    markFirstSnapshotServed = () => {
      markFirstSnapshotServed = () => undefined;
      firstSnapshotServedAfterMs = Date.now() - bootStartedAt;
      clearTimeout(fallback);
      setTimeout(resolve, FIRST_CONTENT_SETTLE_MS);
    };
  });
  // Only critical orphan-status reconciliation blocks the first snapshot; heavier orchestration,
  // WAL checkpoint, backfill, council, and loop recovery run after first content is served.
  const criticalStartupReconciliation = reconcileCriticalStartupState(controller, logError);
  let orchestrationStartupReconciliation: Promise<void> | null = null;
  const ensureOrchestrationStartupReconciliation = (runsReconciled: boolean): Promise<void> => {
    if (!runsReconciled) return Promise.resolve();
    if (!orchestrationStartupReconciliation) {
      orchestrationStartupReconciliation = Promise.resolve()
        .then(() => controller.reconcileOrchestrationsAfterRestart())
        .catch((error: unknown) => {
          logError("Failed to reconcile orchestrations during startup.", { error });
        });
    }
    return orchestrationStartupReconciliation;
  };
  const waitForOrchestrationStartupReconciliation = async (): Promise<void> => {
    const runsReconciled = await criticalStartupReconciliation;
    await ensureOrchestrationStartupReconciliation(runsReconciled);
  };
  void Promise.all([criticalStartupReconciliation, afterFirstContent])
    .then(([runsReconciled]) =>
      reconcileDeferredStartupState(
        {
          migrateProjectBaseBranches: () => controller.migrateProjectBaseBranches(),
          reconcileOrphanedActiveSessions: () => controller.reconcileOrphanedActiveSessions(),
          reconcileOrchestrationsAfterRestart: () => ensureOrchestrationStartupReconciliation(runsReconciled),
          startHistorySearchBackfill: () => controller.startHistorySearchBackfill(),
          reconcileCouncilAfterRestart: () => controller.reconcileCouncilAfterRestart(),
          resumeActiveProjectLoops: () => controller.resumeActiveProjectLoops(),
        },
        logError,
        runsReconciled,
      ),
    )
    .finally(() => {
      controller.startAutomationScheduler();
      if (currentLaunch.kind === "serve") {
        controller.resolveStartupAutomationsUnattended(currentLaunch.runMissed).catch((error: unknown) =>
          logError("Could not resolve missed automations at startup.", { error }));
      }
      controller.startProviderCliUpdateChecks();
      controller.startRunForgeDiscovery();
      const stopAttachmentMaintenance = startAttachmentStorageMaintenance(db, {
        isIdle: () => {
          const active = controller.getActiveSessionCounts();
          return active.runs === 0 && active.chats === 0;
        },
      });
      app.once("will-quit", stopAttachmentMaintenance);
    });

  const applySelectedDesignScheme = async (schemeId: string) => {
    if (schemeId === currentDesignScheme.id) return;
    const nextScheme = DESIGN_SCHEME_PRESETS.find((scheme) => scheme.id === schemeId);
    if (!nextScheme) return;
    await controller.setAppSetting(APP_SETTING_KEYS.designScheme, serializeDesignScheme(nextScheme));
    await controller.setAppSetting(APP_SETTING_KEYS.uiTheme, nextScheme.mode);
    await controller.setAppSetting(APP_SETTING_KEYS.darkMode, uiThemeToLegacyDarkMode(nextScheme.mode));
    currentDesignScheme = parseDesignScheme(db.getSettings());
    writeCachedDesignScheme(currentDesignScheme);
    desktopPlatform.installApplicationMenu({
      logDirPath,
      designSchemeId: currentDesignScheme.id,
      designSchemes: designSchemesForMenu(currentDesignScheme),
      onCommand: (command) => hostEvents.publish("appMenuCommand", command),
      onDesignSchemeChange: (schemeId) => void applySelectedDesignScheme(schemeId),
    });
    applyWindowTheme(currentDesignScheme);
    hostEvents.publish("appSettingsChanged", undefined);
  };

  const DESIGN_MENU_SETTING_KEYS = new Set<string>([
    APP_SETTING_KEYS.designScheme,
    APP_SETTING_KEYS.uiTheme,
    APP_SETTING_KEYS.darkMode,
  ]);
  const refreshAppMenu = () => {
    currentDesignScheme = parseDesignScheme(db.getSettings());
    writeCachedDesignScheme(currentDesignScheme);
    desktopPlatform.installApplicationMenu({
      logDirPath,
      designSchemeId: currentDesignScheme.id,
      designSchemes: designSchemesForMenu(currentDesignScheme),
      onCommand: (command) => hostEvents.publish("appMenuCommand", command),
      onDesignSchemeChange: (schemeId) => void applySelectedDesignScheme(schemeId),
    });
    applyWindowTheme(currentDesignScheme);
  };
  const refreshAppMenuIfNeeded = (key: string) => {
    if (DESIGN_MENU_SETTING_KEYS.has(key)) {
      refreshAppMenu();
    }
  };
  refreshAppMenu();
  designChanged.notify = () => {
    refreshAppMenu();
    hostEvents.publish("appSettingsChanged", undefined);
  };

  const remoteOperations = new RemoteOperationRegistry(({ method, requestId, error }) => {
    if ([
      "ensureRunBrowser",
      "getRunBrowserPreview",
      "navigateRunBrowser",
      "runBrowserAction",
      "setRunBrowserViewport",
      "getRunBrowserElementCapture",
    ].includes(method)) {
      // Navigation errors can include sensitive target URLs. Browser artifacts
      // and input are deliberately excluded from persistent logs.
      logError("Remote browser operation failed.", { method, requestId });
      return;
    }
    logError("Remote operation failed.", { method, requestId, error });
  }, db);
  remoteOperations.register("getSnapshot", async () => {
    await criticalStartupReconciliation;
    const snapshot = await controller.getSnapshot();
    markFirstSnapshotServed();
    return snapshot;
  }, validateNoRemoteArgs);
  remoteOperations.register("refreshSnapshot", async () => {
    await criticalStartupReconciliation;
    const snapshot = await controller.refreshSnapshot();
    markFirstSnapshotServed();
    return snapshot;
  }, validateNoRemoteArgs);
  remoteOperations.register("refreshSnapshotIfChanged", async (knownRevision) => {
    await criticalStartupReconciliation;
    const update = remoteSnapshotUpdate(await controller.refreshSnapshot(), knownRevision);
    markFirstSnapshotServed();
    return update;
  }, (args): args is [string | null] => args.length === 1 && (args[0] === null || (typeof args[0] === "string" && args[0].length <= 128)));

  const validateSingleRemoteStringArg = (args: unknown[]): args is [string] =>
    args.length === 1 && typeof args[0] === "string";
  const validateHistoryPageArgs = (args: unknown[]): args is [string, UserAnchoredHistoryPageRequest] => {
    const request = args[1];
    return args.length === 2 && typeof args[0] === "string" && request != null && typeof request === "object" &&
      !Array.isArray(request) && typeof (request as Record<string, unknown>).beforeCursor === "string" &&
      typeof (request as Record<string, unknown>).snapshotRevision === "string";
  };
  const validateRunWorkspaceFileRemoteArgs = (args: unknown[]): args is [RunWorkspaceFileInput] => {
    const input = args[0];
    return args.length === 1 && input != null && typeof input === "object" && !Array.isArray(input) &&
      typeof (input as Record<string, unknown>).runId === "string" &&
      typeof (input as Record<string, unknown>).path === "string";
  };
  const validateRemoteStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");
  remoteOperations.register("getProjectBranches", (projectId) => controller.getProjectBranches(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectCurrentBranch", (projectId) => controller.getProjectCurrentBranch(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getRunVerification", (runId) => controller.getRunVerification(runId), validateSingleRemoteStringArg);
  remoteOperations.register("verifyRunRevision", (runId) => controller.verifyRunRevision(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("getCouncilRounds", (runId) => controller.getCouncilRounds(runId), validateSingleRemoteStringArg);
  remoteOperations.register("startCouncil", async (runId) => {
    await criticalStartupReconciliation;
    return controller.startCouncil(runId);
  }, validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("cancelCouncil", async (roundId) => {
    await criticalStartupReconciliation;
    return controller.cancelCouncil(roundId);
  }, validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register(
    "applyCouncilFindings",
    async (roundId, groupIds) => {
      await criticalStartupReconciliation;
      return controller.applyCouncilFindings(roundId, groupIds);
    },
    (args): args is [string, string[]] => args.length === 2 && typeof args[0] === "string" && validateRemoteStringArray(args[1]),
    "run:operate",
    true,
  );
  remoteOperations.register("cancelRunVerification", (runId) => controller.cancelRunVerification(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("getRunDetail", (runId) => controller.getRunDetail(runId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "getEarlierRunHistory",
    (runId, request) => controller.getEarlierRunHistory(runId, request),
    validateHistoryPageArgs,
  );
  remoteOperations.register("searchRunUserInput", (query) => controller.searchRunUserInput(query), validateSingleRemoteStringArg);
  remoteOperations.register(
    "getOrchestrationDetail",
    (coordinatorRunId) => controller.getOrchestrationDetail(coordinatorRunId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register(
    "getOrchestrationTaskDetail",
    (taskId) => controller.getOrchestrationTaskDetail(taskId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register(
    "getOrchestrationAdoptionPreview",
    (taskId) => controller.getOrchestrationAdoptionPreview(taskId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register(
    "getRunDeletionImpact",
    (runId) => controller.getRunDeletionImpact(runId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register(
    "getModelDeletionImpact",
    (modelId) => controller.getModelDeletionImpact(modelId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register("getRunWorktreeDiff", (runId) => controller.getRunWorktreeDiff(runId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "getRunWorktreeDiffSummary",
    (runId) => controller.getRunWorktreeDiffSummary(runId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register("getRunWorkspaceFile", (input) => controller.getRunWorkspaceFile(input), validateRunWorkspaceFileRemoteArgs);
  remoteOperations.register("getProjectLoopUiReviewImage", (reviewId) => controller.getProjectLoopUiReviewImage(reviewId), validateSingleRemoteStringArg);
  remoteOperations.register("getRunChat", (runId) => controller.getRunChat(runId), validateSingleRemoteStringArg);
  remoteOperations.register("getChatDetail", (chatId) => controller.getChatDetail(chatId), validateSingleRemoteStringArg);
  remoteOperations.register("getAttachmentBlob", (blobId) => controller.getAttachmentBlob(blobId),
    (args): args is [string] => args.length === 1 && isAttachmentBlobId(args[0]));
  remoteOperations.register("getStepContent", (kind, stepId) => controller.getStepContent(kind, stepId), isStepContentArgs);
  remoteOperations.register(
    "countContextTokens",
    (prompt, history) => controller.countContextTokens(prompt, history),
    (args): args is [string, string] => args.length === 2 && typeof args[0] === "string" && typeof args[1] === "string",
  );
  remoteOperations.register("getVisualReplyFrame", (runId, stepId) => controller.getVisualReplyFrameUrl(runId, stepId),
    defineRemoteArgsValidator<"getVisualReplyFrame">((args) => args.length === 2 && args.every((value) => typeof value === "string")));
  remoteOperations.register(
    "getEarlierChatHistory",
    (chatId, request) => controller.getEarlierChatHistory(chatId, request),
    validateHistoryPageArgs,
  );
  remoteOperations.register("listChats", () => controller.listChats(), validateNoRemoteArgs);
  remoteOperations.register("listChatsWithSteps", () => controller.listChatsWithSteps(), validateNoRemoteArgs);
  remoteOperations.register("getBookmarksWithSteps", () => controller.getBookmarksWithSteps(), validateNoRemoteArgs);
  remoteOperations.register("getChatBookmarksWithSteps", () => controller.getChatBookmarksWithSteps(), validateNoRemoteArgs);
  remoteOperations.register("listBookmarkEntries", () => controller.listBookmarkEntries(), validateNoRemoteArgs);
  remoteOperations.register("getBookmarkWithSteps", (bookmarkId) => controller.getBookmarkWithSteps(bookmarkId), validateSingleRemoteStringArg);
  remoteOperations.register("searchBookmarks", (query) => controller.searchBookmarks(query), validateSingleRemoteStringArg);
  remoteOperations.register("searchChats", (query) => controller.searchChats(query), validateSingleRemoteStringArg);

  const isRemoteRecord = (value: unknown): value is Record<string, unknown> =>
    value != null && typeof value === "object" && !Array.isArray(value);
  const hasRemoteStringFields = (value: unknown, fields: string[]): boolean =>
    isRemoteRecord(value) && fields.every((field) => typeof value[field] === "string");
  const optionalRemoteRecord = (value: unknown): boolean => value === undefined || isRemoteRecord(value);
  const validateTwoRemoteStrings = defineRemoteArgsValidator<"commitRun">(
    (args) => args.length === 2 && args.every((value) => typeof value === "string"),
  );
  const validateRunInput = defineRemoteArgsValidator<"createRun">(
    (args) => args.length === 1 && hasRemoteStringFields(
      args[0],
      ["projectId", "providerAccountId", "modelId", "harnessType", "mode", "workspaceType", "prompt"],
    ),
  );
  const validateContinueRunInput = defineRemoteArgsValidator<"continueRun">(
    (args) => args.length === 1 && hasRemoteStringFields(
      args[0],
      ["sourceRunId", "providerAccountId", "modelId", "harnessType", "mode", "prompt"],
    ),
  );
  const validateFollowUpRun = defineRemoteArgsValidator<"followUpRun">(
    (args) => (args.length === 2 || args.length === 3) && typeof args[0] === "string" &&
      typeof args[1] === "string" && optionalRemoteRecord(args[2]),
  );
  const validateFollowUpChat = defineRemoteArgsValidator<"followUpChat">(
    (args) => (args.length === 2 || args.length === 3) && typeof args[0] === "string" &&
      typeof args[1] === "string" && optionalRemoteRecord(args[2]),
  );
  const validateQueueRunFollowUp = defineRemoteArgsValidator<"queueRunFollowUp">(isQueueFollowUpRemoteArgs);
  const validateQueueChatFollowUp = defineRemoteArgsValidator<"queueChatFollowUp">(isQueueFollowUpRemoteArgs);
  const validateUpdateRunFollowUpQueue = defineRemoteArgsValidator<"updateRunFollowUpQueue">(isUpdateFollowUpQueueRemoteArgs);
  const validateUpdateChatFollowUpQueue = defineRemoteArgsValidator<"updateChatFollowUpQueue">(isUpdateFollowUpQueueRemoteArgs);
  const validateShellApproval = defineRemoteArgsValidator<"respondToShellApproval">((args) => {
    // Persistent allowlist changes remain a trusted desktop-only operation.
    const decisions = new Set(["allow-once", "allow-for-run", "deny"]);
    return (args.length === 3 || args.length === 4) && typeof args[0] === "string" &&
      typeof args[1] === "string" && typeof args[2] === "string" && decisions.has(args[2]) && optionalRemoteRecord(args[3]);
  });
  const validateChatInput = defineRemoteArgsValidator<"createChat">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerAccountId", "modelId", "prompt"]),
  );
  const validateRunChatInput = defineRemoteArgsValidator<"createRunChat">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["modelId", "prompt"]),
  );
  const validateRunNoteCreate = defineRemoteArgsValidator<"addRunNote">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["content"]),
  );
  const validateRunNoteUpdate = defineRemoteArgsValidator<"updateRunNote">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !isRemoteRecord(args[1])) return false;
    const input = args[1];
    return Object.keys(input).length > 0 && Object.keys(input).every((field) => field === "content" || field === "status") &&
      (input.content === undefined || typeof input.content === "string") &&
      (input.status === undefined || input.status === "open" || input.status === "closed");
  });
  const validateSuggestPullRequestDescription = defineRemoteArgsValidator<"suggestRunPullRequestDescription">(
    (args) => args.length === 3 && args.every((value) => typeof value === "string"),
  );
  const validateSuggestPullRequestDraft = defineRemoteArgsValidator<"suggestRunPullRequestDraft">(
    (args) => args.length === 2 && args.every((value) => typeof value === "string"),
  );
  // Hosts before 0.7.4 accept the run id only; clients send the capture time once a host has returned one.
  const validateBrowserPreviewArgs = defineRemoteArgsValidator<"getRunBrowserPreview">(
    (args) => (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
      (args[1] == null || (typeof args[1] === "number" && Number.isFinite(args[1]))),
  );
  const validateOptionalSecondString = defineRemoteArgsValidator<"publishRunBranch">(
    (args) => (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
      (args[1] === undefined || typeof args[1] === "string"),
  );
  const validatePullRequest = defineRemoteArgsValidator<"createRunPullRequest">(
    (args) => args.length >= 3 && args.length <= 6 && args.slice(0, 3).every((value) => typeof value === "string") &&
      args.slice(3).every((value) => value == null || typeof value === "string"),
  );
  const validateProjectInput = defineRemoteArgsValidator<"addProject">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["repoPath"]) &&
      (!isRemoteRecord(args[0]) || args[0].name === undefined || typeof args[0].name === "string"),
  );
  const validateHostDirectoryInput = defineRemoteArgsValidator<"listHostDirectories">(
    (args) => args.length === 0 || (args.length === 1 && (args[0] === undefined ||
      (isRemoteRecord(args[0]) && (args[0].path === undefined || typeof args[0].path === "string")))),
  );
  const validateProjectAndBranchInput = <Method extends
    "createProjectBranch" | "renameProjectBranch" | "deleteProjectBranch" | "pushProjectBranch" | "getProjectBranchDeleteImpact" |
    "rebaseProjectBranch" | "deleteProjectRemoteBranch">(
    fields: string[],
  ) => defineRemoteArgsValidator<Method>(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], fields),
  );
  const validatePullProjectBranch = defineRemoteArgsValidator<"pullProjectBranch">(
    (args) => typeof args[0] === "string" && (args.length === 1 || (args.length === 2 && (args[1] === undefined ||
      (isRemoteRecord(args[1]) && (args[1].branchName === undefined || typeof args[1].branchName === "string"))))),
  );
  const validateMergeProjectBranch = defineRemoteArgsValidator<"mergeProjectBranch">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["branchName"]) &&
      isRemoteRecord(args[1]) && (args[1].mode === undefined || ["default", "no-ff", "ff-only"].includes(String(args[1].mode))),
  );
  const validateTerminalStart = defineRemoteArgsValidator<"runTerminalStart">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["sessionId", "cwd"]) && isRemoteRecord(args[0]) &&
      (args[0].runId === undefined || typeof args[0].runId === "string") &&
      (args[0].restart === undefined || typeof args[0].restart === "boolean") &&
      (args[0].shell === undefined || ["auto", "pwsh", "powershell", "cmd", "bash", "zsh", "sh"].includes(String(args[0].shell))),
  );
  const validateRunBrowserEnsure = defineRemoteArgsValidator<"ensureRunBrowser">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0]) || typeof args[0].runId !== "string" || !isRemoteRecord(args[0].viewport)) return false;
    const viewport = args[0].viewport;
    return typeof viewport.width === "number" && Number.isFinite(viewport.width) && viewport.width >= 1 && viewport.width <= 4_096 &&
      typeof viewport.height === "number" && Number.isFinite(viewport.height) && viewport.height >= 1 && viewport.height <= 4_096 &&
      (args[0].initialUrl === undefined || typeof args[0].initialUrl === "string");
  });
  const validateRunBrowserNavigate = defineRemoteArgsValidator<"navigateRunBrowser">((args) =>
    args.length === 1 && hasRemoteStringFields(args[0], ["runId", "url"]));
  const validateRunBrowserAction = defineRemoteArgsValidator<"runBrowserAction">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0]) || typeof args[0].runId !== "string") return false;
    const action = String(args[0].action);
    if (!["take-control", "release-control", "back", "forward", "reload", "stop", "start-inspect", "cancel-inspect", "remove-annotation", "clear-annotations"].includes(action)) {
      return false;
    }
    if (action === "remove-annotation") return typeof args[0].captureId === "string";
    if (action === "start-inspect" && args[0].annotationStartNumber !== undefined) {
      return Number.isInteger(args[0].annotationStartNumber) && Number(args[0].annotationStartNumber) >= 1 && Number(args[0].annotationStartNumber) <= 1_000;
    }
    return true;
  });
  const validateRunBrowserViewport = defineRemoteArgsValidator<"setRunBrowserViewport">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0]) || typeof args[0].runId !== "string" || !isRemoteRecord(args[0].viewport)) return false;
    const viewport = args[0].viewport;
    return typeof viewport.width === "number" && Number.isFinite(viewport.width) && viewport.width >= 1 && viewport.width <= 4_096 &&
      typeof viewport.height === "number" && Number.isFinite(viewport.height) && viewport.height >= 1 && viewport.height <= 4_096;
  });
  const validateRunBrowserCapture = defineRemoteArgsValidator<"getRunBrowserElementCapture">((args) =>
    args.length === 1 && hasRemoteStringFields(args[0], ["runId", "captureId"]));
  const validateTerminalWrite = defineRemoteArgsValidator<"runTerminalWrite">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["sessionId", "data"]) &&
      isRemoteRecord(args[0]) && String(args[0].data).length <= 65_536,
  );
  const validateTerminalResize = defineRemoteArgsValidator<"runTerminalResize">(
    (args) => args.length === 1 && isRemoteRecord(args[0]) && typeof args[0].sessionId === "string" &&
      Number.isInteger(args[0].cols) && Number.isInteger(args[0].rows) && Number(args[0].cols) >= 10 &&
      Number(args[0].cols) <= 500 && Number(args[0].rows) >= 2 && Number(args[0].rows) <= 300,
  );
  const validateProjectTaskCreate = defineRemoteArgsValidator<"createProjectTask">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["title", "prompt"]) &&
      isRemoteRecord(args[1]) && (args[1].attachments === undefined || Array.isArray(args[1].attachments)),
  );
  const validateProjectTaskUpdate = defineRemoteArgsValidator<"updateProjectTask">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !isRemoteRecord(args[1])) return false;
    const input = args[1];
    const statuses = new Set(["open", "in_progress", "in_review", "done"]);
    return (input.title === undefined || typeof input.title === "string") &&
      (input.prompt === undefined || typeof input.prompt === "string") &&
      (input.attachments === undefined || Array.isArray(input.attachments)) &&
      (input.status === undefined || (typeof input.status === "string" && statuses.has(input.status)));
  });
  const validateProjectTaskPrompt = defineRemoteArgsValidator<"generateProjectTaskRunPrompt">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["projectId", "title", "notes", "modelId"]),
  );
  const hasValidProjectAutomationFields = (input: Record<string, unknown>, partial: boolean): boolean => {
    const allowedFields = new Set([
      "name", "prompt", "attachments", "scheduleKind", "cronExpression", "runAtLocal", "timeZone", "modelId", "effort", "executionOptions",
      "workspaceType", "baseBranch", "onlyIfPreviousFinished", "enabled",
    ]);
    if (!Object.keys(input).every((field) => allowedFields.has(field))) return false;
    if (!partial && !["name", "prompt", "cronExpression", "modelId", "workspaceType"]
      .every((field) => typeof input[field] === "string")) return false;
    return ["name", "prompt", "cronExpression", "runAtLocal", "timeZone", "modelId", "effort"]
      .every((field) => input[field] === undefined || typeof input[field] === "string") &&
      (input.scheduleKind === undefined || isAutomationScheduleKind(input.scheduleKind)) &&
      (input.attachments === undefined || Array.isArray(input.attachments)) &&
      (input.executionOptions === undefined || isRemoteRecord(input.executionOptions)) &&
      (input.workspaceType === undefined || input.workspaceType === "worktree" || input.workspaceType === "copy") &&
      (input.baseBranch === undefined || input.baseBranch === null || typeof input.baseBranch === "string") &&
      ["onlyIfPreviousFinished", "enabled"].every((field) => input[field] === undefined || typeof input[field] === "boolean");
  };
  const validateProjectAutomationCreate = defineRemoteArgsValidator<"createProjectAutomation">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    hasValidProjectAutomationFields(args[1], false));
  const validateProjectAutomationUpdate = defineRemoteArgsValidator<"updateProjectAutomation">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    Object.keys(args[1]).length > 0 && hasValidProjectAutomationFields(args[1], true));
  const validateProjectInsight = defineRemoteArgsValidator<"generateProjectInsight">((args) => {
    if (args.length !== 1 || !hasRemoteStringFields(args[0], ["projectId", "kind"])) return false;
    const input = args[0] as Record<string, unknown>;
    const kinds = new Set<string>(PROJECT_INSIGHT_KINDS);
    return kinds.has(String(input.kind)) && (input.modelId === undefined || typeof input.modelId === "string");
  });
  const validateProjectActivityQuery = defineRemoteArgsValidator<"queryProjectActivity">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0])) return false;
    const input = args[0];
    const groupByValues = new Set(["day", "week", "month", "contributor", "module"]);
    return typeof input.projectId === "string" && typeof input.groupBy === "string" && groupByValues.has(input.groupBy) &&
      ["contributorKey", "modulePath", "dateFrom", "dateTo"].every((field) => input[field] === undefined || typeof input[field] === "string") &&
      (input.weekday === undefined || (Number.isInteger(input.weekday) && Number(input.weekday) >= 0 && Number(input.weekday) <= 6));
  });
  const validateProjectLabRun = defineRemoteArgsValidator<"runProjectLab">((args) => {
    if (args.length !== 1 || !hasRemoteStringFields(args[0], ["projectId"])) return false;
    const input = args[0] as Record<string, unknown>;
    return (input.mode === undefined || ["new-feature", "bugfix", "refactoring", "rfc-only"].includes(String(input.mode))) &&
      (input.origin === undefined || ["manual", "idle", "task"].includes(String(input.origin))) &&
      ["baseBranch", "topic", "implementationModelId", "reviewModelId"].every((field) =>
        input[field] === undefined || input[field] === null || typeof input[field] === "string");
  });
  const validateProjectLoopCreate = defineRemoteArgsValidator<"createProjectLoop">((args) => {
    if (args.length !== 1 || !hasRemoteStringFields(
      args[0], ["projectId", "name", "prompt", "runnerModelId", "mergePolicy", "uiChangePolicy"],
    )) return false;
    const input = args[0] as Record<string, unknown>;
    return ["auto-merge", "wait-for-approval"].includes(String(input.mergePolicy)) &&
      ["auto", "manual-approval", "ai-review"].includes(String(input.uiChangePolicy)) &&
      (input.prReviewPolicy === undefined || ["none", "ai-review"].includes(String(input.prReviewPolicy))) &&
      ["reviewModelId", "uiReviewInstructions", "baseBranch"].every((field) =>
        input[field] === undefined || input[field] === null || typeof input[field] === "string");
  });
  const validateLoopUiReview = defineRemoteArgsValidator<"respondToProjectLoopUiReview">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    (args[1].decision === "approve" || args[1].decision === "request-changes") &&
    (args[1].feedback === undefined || typeof args[1].feedback === "string"));
  const validateForgeRequestDetails = defineRemoteArgsValidator<"getProjectForgeRequestDetails">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl"]),
  );
  const validateRunForgeRequestDetails = defineRemoteArgsValidator<"getRunForgeRequestDetails">((args) =>
    (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
    (args[1] === undefined || (isRemoteRecord(args[1]) &&
      (args[1].refresh === undefined || typeof args[1].refresh === "boolean"))));
  const validateRunForgeRefresh = defineRemoteArgsValidator<"refreshRunForgeRequest">((args) =>
    (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
    (args[1] === undefined || (isRemoteRecord(args[1]) &&
      (args[1].automatic === undefined || typeof args[1].automatic === "boolean") &&
      (args[1].onOpen === undefined || typeof args[1].onOpen === "boolean"))));
  const validateUpdateRunForgeRequest = defineRemoteArgsValidator<"updateRunForgeRequest">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    ["mark-draft", "mark-ready", "close", "reopen"].includes(String(args[1].action)) &&
    (args[1].expectedHeadSha === undefined || typeof args[1].expectedHeadSha === "string"));
  const validateMergeRunForgeRequest = defineRemoteArgsValidator<"mergeRunForgeRequest">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["method", "expectedHeadSha"]) &&
    isRemoteRecord(args[1]) && String(args[1].expectedHeadSha).trim().length > 0 &&
    ["merge", "squash", "rebase"].includes(String(args[1].method)));
  const validateSetRunForgeLink = defineRemoteArgsValidator<"setRunForgeLink">((args) =>
    args.length === 2 && typeof args[0] === "string" && (args[1] === null || typeof args[1] === "string"));
  const validateStartPrWatch = defineRemoteArgsValidator<"startPrWatch">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !hasRemoteStringFields(args[1], ["prUrl"]) || !isRemoteRecord(args[1])) return false;
    const { options, takeOver } = args[1];
    return (takeOver === undefined || typeof takeOver === "boolean") && (options === undefined || (isRemoteRecord(options) &&
      ["checks", "feedback", "conflicts"].every((key) => options[key] === undefined || typeof options[key] === "boolean")));
  });
  const validateUpdateProjectForgeRequest =defineRemoteArgsValidator<"updateProjectForgeRequest">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "action"]) &&
    isRemoteRecord(args[1]) && ["mark-draft", "mark-ready", "close", "reopen"].includes(String(args[1].action)) &&
    (args[1].expectedHeadSha === undefined || typeof args[1].expectedHeadSha === "string"));
  const validateMergeProjectForgeRequest = defineRemoteArgsValidator<"mergeProjectForgeRequest">((args) =>
    args.length === 2 && typeof args[0] === "string" &&
    hasRemoteStringFields(args[1], ["prUrl", "method", "expectedHeadSha"]) && isRemoteRecord(args[1]) &&
    String(args[1].expectedHeadSha).trim().length > 0 && ["merge", "squash", "rebase"].includes(String(args[1].method)));
  const validateFetchForgeDiff = defineRemoteArgsValidator<"fetchProjectPrMrDiff">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !hasRemoteStringFields(args[1], ["prUrl"]) ||
      !isRemoteRecord(args[1])) return false;
    const input = args[1];
    return ["baseBranch", "commitSha"].every((field) => input[field] === undefined || typeof input[field] === "string");
  });
  const validateAnalyzeForgeDiff = defineRemoteArgsValidator<"analyzeProjectPrMrDiff">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "diff"]) &&
    isRemoteRecord(args[1]) && (args[1].modelId === undefined || typeof args[1].modelId === "string"));
  const validateListForgeRequests = defineRemoteArgsValidator<"listProjectForgeRequests">(
    (args) => (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
      (args[1] === undefined || (isRemoteRecord(args[1]) &&
        (args[1].state === undefined || ["open", "closed", "merged", "all"].includes(String(args[1].state))) &&
        (args[1].sourceBranch === undefined || typeof args[1].sourceBranch === "string") &&
        (args[1].sourceRepository === undefined || typeof args[1].sourceRepository === "string"))),
  );
  const validatePostForgeReview = defineRemoteArgsValidator<"postProjectPrMrReview">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "body", "event"]) &&
    isRemoteRecord(args[1]) && (args[1].event === "comment" || args[1].event === "approve"));
  const validateSubmitForgeComments = defineRemoteArgsValidator<"submitProjectPrMrComments">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !hasRemoteStringFields(args[1], ["prUrl"]) ||
      !isRemoteRecord(args[1]) || !Array.isArray(args[1].comments)) return false;
    const input = args[1];
    const comments = input.comments;
    const validLineNumber = (value: unknown) => value === null || Number.isInteger(value);
    return (input.body === undefined || typeof input.body === "string") &&
      (input.mode === undefined || input.mode === "review" || input.mode === "single") &&
      Array.isArray(comments) && comments.length <= 500 && comments.every((comment: unknown) =>
        hasRemoteStringFields(comment, ["oldPath", "newPath", "side", "changeType", "body"]) && isRemoteRecord(comment) &&
        (comment.side === "old" || comment.side === "new") &&
        ["insert", "delete", "normal"].includes(String(comment.changeType)) &&
        validLineNumber(comment.oldLineNumber) && validLineNumber(comment.newLineNumber));
  });
  const validateResolveForgeThread = defineRemoteArgsValidator<"resolveProjectPrMrReviewThread">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "threadId"]) &&
    isRemoteRecord(args[1]) && typeof args[1].resolved === "boolean");
  const validateReplyForgeThread = defineRemoteArgsValidator<"replyProjectPrMrReviewThread">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "threadId", "body"]) &&
    isRemoteRecord(args[1]) && (args[1].replyToCommentId === undefined || args[1].replyToCommentId === null ||
      typeof args[1].replyToCommentId === "string"));
  const isRemoteIssueNumber = (value: unknown): boolean => Number.isInteger(value) && Number(value) > 0;
  const isRemoteStringList = (value: unknown, limit: number): boolean =>
    Array.isArray(value) && value.length <= limit && value.every((entry) => typeof entry === "string" && entry.length <= 200);
  const optionalRemoteString = (value: unknown, limit: number): boolean =>
    value === undefined || (typeof value === "string" && value.length <= limit);
  const validateListForgeIssues = defineRemoteArgsValidator<"listProjectForgeIssues">((args) => {
    if ((args.length !== 1 && args.length !== 2) || typeof args[0] !== "string") return false;
    if (args[1] === undefined) return true;
    if (!isRemoteRecord(args[1])) return false;
    const input = args[1];
    return (input.state === undefined || ["open", "closed", "all"].includes(String(input.state))) &&
      (input.sort === undefined || ["updated", "created", "comments"].includes(String(input.sort))) &&
      (input.labels === undefined || isRemoteStringList(input.labels, 20)) &&
      ["assignee", "author", "milestone"].every((field) => optionalRemoteString(input[field], 200)) &&
      (input.page === undefined || (Number.isInteger(input.page) && Number(input.page) >= 1 && Number(input.page) <= 1_000)) &&
      (input.refresh === undefined || typeof input.refresh === "boolean");
  });
  const validateForgeIssueDetails = defineRemoteArgsValidator<"getProjectForgeIssueDetails">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) && isRemoteIssueNumber(args[1].issueNumber) &&
    (args[1].refresh === undefined || typeof args[1].refresh === "boolean"));
  const validateForgeIssueImage = defineRemoteArgsValidator<"getProjectForgeIssueImage">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["url"]) && isRemoteRecord(args[1]) &&
    String(args[1].url).length <= 2_000 && (args[1].issueNumber === undefined || isRemoteIssueNumber(args[1].issueNumber)));
  const hasValidForgeIssueFields = (input: Record<string, unknown>): boolean =>
    optionalRemoteString(input.title, 1_000) && optionalRemoteString(input.body, 200_000) &&
    (input.labels === undefined || isRemoteStringList(input.labels, 50)) &&
    (input.assignees === undefined || isRemoteStringList(input.assignees, 20)) &&
    (input.milestone === undefined || input.milestone === null || Number.isInteger(input.milestone));
  const validateCreateForgeIssue = defineRemoteArgsValidator<"createProjectForgeIssue">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["title", "body"]) &&
    isRemoteRecord(args[1]) && hasValidForgeIssueFields(args[1]) &&
    (args[1].confidential === undefined || typeof args[1].confidential === "boolean"));
  const validateUpdateForgeIssue = defineRemoteArgsValidator<"updateProjectForgeIssue">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) && isRemoteIssueNumber(args[1].issueNumber) &&
    hasValidForgeIssueFields(args[1]) &&
    (args[1].state === undefined || args[1].state === "open" || args[1].state === "closed") &&
    (args[1].closeReason === undefined || args[1].closeReason === "completed" || args[1].closeReason === "not_planned"));
  const validateCommentForgeIssue = defineRemoteArgsValidator<"commentProjectForgeIssue">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["body"]) &&
    isRemoteRecord(args[1]) && isRemoteIssueNumber(args[1].issueNumber) && String(args[1].body).length <= 200_000);
  const validateAssistForgeIssue = defineRemoteArgsValidator<"assistProjectForgeIssue">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["kind", "modelId"]) &&
    isRemoteRecord(args[1]) && isRemoteIssueNumber(args[1].issueNumber) &&
    ["summary", "triage", "reply"].includes(String(args[1].kind)) &&
    optionalRemoteString(args[1].instructions, 4_000) && optionalRemoteString(args[1].runId, 200));
  const validateStringArrayArg = defineRemoteArgsValidator<"reorderProjects">(
    (args) => args.length === 1 && validateRemoteStringArray(args[0]),
  );
  const validateProviderAccount = defineRemoteArgsValidator<"addProviderAccount">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerType", "label", "apiKey"]) &&
      isRemoteRecord(args[0]) && ["ai-sdk", "openrouter", "azure-legacy", "codex-cli", "claude-code", "cursor-agent", "acp"].includes(String(args[0].providerType)) &&
      (args[0].apiBaseUrl === undefined || args[0].apiBaseUrl === null || typeof args[0].apiBaseUrl === "string") &&
      (args[0].config === undefined || isRemoteRecord(args[0].config)),
  );
  const validateModel = defineRemoteArgsValidator<"addModel">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerAccountId", "modelId", "displayName"]) &&
      isRemoteRecord(args[0]) &&
      (args[0].baseUrlOverride === undefined || args[0].baseUrlOverride === null || typeof args[0].baseUrlOverride === "string") &&
      (args[0].config === undefined || isRemoteRecord(args[0].config)) &&
      (args[0].capabilities === undefined || isRemoteRecord(args[0].capabilities)) &&
      (args[0].enabled === undefined || typeof args[0].enabled === "boolean"),
  );
  const validateAvailableProviderModels = defineRemoteArgsValidator<"listAvailableProviderModels">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerAccountId"]),
  );
  const remoteAppSettingKeys = new Set<string>(Object.values(APP_SETTING_KEYS).filter((key) =>
    !key.startsWith("remoteAccess.")));
  const validateAppSetting = defineRemoteArgsValidator<"setAppSetting">(
    (args) => args.length === 2 && typeof args[0] === "string" && remoteAppSettingKeys.has(args[0]) &&
      typeof args[1] === "string" && args[1].length <= 1_000_000,
  );
  const validateProviderCliUpdateArgs = defineRemoteArgsValidator<"runProviderCliUpdate">(
    (args) => args.length === 1 && isProviderCliUpdateProviderType(args[0]),
  );
  const validateNetworkProxySettings = defineRemoteArgsValidator<"saveNetworkProxySettings">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0])) return false;
    const input = args[0];
    return typeof input.enabled === "boolean" && (input.protocol === "http" || input.protocol === "https") &&
      ["host", "port", "username"].every((field) => typeof input[field] === "string") &&
      (input.password === undefined || typeof input.password === "string") &&
      (input.clearSavedPassword === undefined || typeof input.clearSavedPassword === "boolean");
  });
  const validateForgeMonitorSettings = defineRemoteArgsValidator<"saveProjectForgePrMonitorSettings">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    Number.isFinite(args[1].intervalMinutes) && Number(args[1].intervalMinutes) >= 0);
  const validateOrchestrationTaskMessage = defineRemoteArgsValidator<"sendOrchestrationTaskMessage">((args) =>
    args.length === 1 && hasRemoteStringFields(args[0], ["taskId", "content"]));
  const validateOrchestrationAdoption = defineRemoteArgsValidator<"decideOrchestrationAdoption">((args) =>
    args.length === 1 && hasRemoteStringFields(args[0], ["taskId", "decision"]) &&
    isRemoteRecord(args[0]) && ["approve", "reject", "undo"].includes(String(args[0].decision)) &&
    (args[0].resultId === undefined || typeof args[0].resultId === "string"));

  remoteOperations.register("getRunPublishOptions", (runId) => controller.getRunPublishOptions(runId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectBranchOverview", (projectId) => controller.getProjectBranchOverview(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectForgeAuthStatus", (projectId) => controller.getProjectForgeAuthStatus(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getNetworkProxySettings", () => controller.getNetworkProxySettings(), validateNoRemoteArgs, "admin");
  const validateUsageCostReportInput = defineRemoteArgsValidator<"getUsageCostReport">((args) =>
    args.length === 1 && isRemoteRecord(args[0]) &&
    (args[0].rangeDays === null || (typeof args[0].rangeDays === "number" && Number.isFinite(args[0].rangeDays))) &&
    (args[0].scope === undefined || args[0].scope === "buildwarden" || args[0].scope === "account") &&
    (args[0].refreshPricing === undefined || typeof args[0].refreshPricing === "boolean"));
  // A read: it only reports recorded usage. Turning tracking on and editing prices stay admin-only settings.
  remoteOperations.register("getUsageCostReport", (input) => controller.getUsageCostReport(input), validateUsageCostReportInput);
  remoteOperations.register("getSubscriptionLimits", (input) => controller.getSubscriptionLimits(input), defineRemoteArgsValidator<"getSubscriptionLimits">((args) =>
    args.length === 1 && isRemoteRecord(args[0]) && (args[0].refresh === undefined || typeof args[0].refresh === "boolean")));
  remoteOperations.register("getSubscriptionLimitsAvailability", () => controller.getSubscriptionLimitsAvailability(), validateNoRemoteArgs);
  remoteOperations.register("useSubscriptionReset", (input) => controller.useSubscriptionReset(input), defineRemoteArgsValidator<"useSubscriptionReset">((args) =>
    args.length === 1 && isRemoteRecord(args[0]) && typeof args[0].accountId === "string" && args[0].accountId.length > 0 && typeof args[0].actionToken === "string" && /^[\da-f-]{36}$/i.test(args[0].actionToken)), "admin", true);
  // Updating a CLI runs an installer on the host; admin sessions can already change settings and use the terminal.
  remoteOperations.register("getProviderCliUpdates", () => controller.getProviderCliUpdates(), validateNoRemoteArgs, "admin");
  remoteOperations.register("checkProviderCliUpdates", () => controller.checkProviderCliUpdates(), validateNoRemoteArgs, "admin", true);
  remoteOperations.register("runProviderCliUpdate", (providerType) => controller.runProviderCliUpdate(providerType), validateProviderCliUpdateArgs, "admin", true);
  // Processes are read with the session's state scope; acting on them needs the owner's operate scope.
  remoteOperations.register("getOwnedProcesses", (owner) => controller.getOwnedProcesses(owner),
    defineRemoteArgsValidator<"getOwnedProcesses">(isOwnedProcessesRemoteArgs));
  remoteOperations.register("getOwnedProcessOutput", (owner, processId, cursor) => controller.getOwnedProcessOutput(owner, processId, cursor),
    defineRemoteArgsValidator<"getOwnedProcessOutput">(isOwnedProcessOutputRemoteArgs));
  remoteOperations.register("manageRunOwnedProcesses", (input) => controller.manageOwnedProcesses(input),
    defineRemoteArgsValidator<"manageRunOwnedProcesses">(isManageOwnedProcessesRemoteArgs("run")), "run:operate", true);
  remoteOperations.register("manageChatOwnedProcesses", (input) => controller.manageOwnedProcesses(input),
    defineRemoteArgsValidator<"manageChatOwnedProcesses">(isManageOwnedProcessesRemoteArgs("chat")), "chat:operate", true);
  remoteOperations.register("checkProjectFolderGitStatus", (repoPath) => controller.checkProjectFolderGitStatus(repoPath), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("getProjectLoopDetail", (loopId) => controller.getProjectLoopDetail(loopId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("getProjectLabThreadDetail", (threadId) => controller.getProjectLabThreadDetail(threadId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectInsights", (projectId) => controller.getProjectInsights(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectLoopAvailability", (projectId) => controller.getProjectLoopAvailability(projectId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("getProjectForgePrMonitorSettings", (projectId) => controller.getProjectForgePrMonitorSettings(projectId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("listProjectForgeRequests", (projectId, input) => controller.listProjectForgeRequests(projectId, input), validateListForgeRequests, "git:write");
  remoteOperations.register(
    "getProjectForgeRequestDetails",
    (projectId, input) => controller.getProjectForgeRequestDetails(projectId, input),
    validateForgeRequestDetails,
    "git:write",
  );
  remoteOperations.register(
    "getProjectForgeRequestStatus",
    (projectId, input) => controller.getProjectForgeRequestStatus(projectId, input),
    validateForgeRequestDetails,
    "git:write",
  );
  remoteOperations.register("getProjectCodeMap", (projectId) => controller.getProjectCodeMap(projectId), validateSingleRemoteStringArg, "git:write");
  remoteOperations.register("listProjectForgeIssues", (projectId, input) => controller.listProjectForgeIssues(projectId, input), validateListForgeIssues, "git:write");
  remoteOperations.register("getProjectForgeIssueDetails", (projectId, input) => controller.getProjectForgeIssueDetails(projectId, input), validateForgeIssueDetails, "git:write");
  remoteOperations.register("getProjectForgeIssueImage", (projectId, input) => controller.getProjectForgeIssueImage(projectId, input), validateForgeIssueImage, "git:write");
  remoteOperations.register("getProjectForgeIssueMetadata", (projectId) => controller.getProjectForgeIssueMetadata(projectId), validateSingleRemoteStringArg, "git:write");
  remoteOperations.register("createProjectForgeIssue", (projectId, input) => controller.createProjectForgeIssue(projectId, input), validateCreateForgeIssue, "git:write", true);
  remoteOperations.register("updateProjectForgeIssue", (projectId, input) => controller.updateProjectForgeIssue(projectId, input), validateUpdateForgeIssue, "git:write", true);
  remoteOperations.register("commentProjectForgeIssue", (projectId, input) => controller.commentProjectForgeIssue(projectId, input), validateCommentForgeIssue, "git:write", true);
  remoteOperations.register("assistProjectForgeIssue", (projectId, input) => controller.assistProjectForgeIssue(projectId, input), validateAssistForgeIssue, "git:write", true);
  remoteOperations.register("getRunForgeRequestDetails", (runId, options) => controller.getRunForgeRequestDetails(runId, options), validateRunForgeRequestDetails);
  remoteOperations.register("refreshRunForgeRequest", (runId, options) => controller.refreshRunForgeRequest(runId, options), validateRunForgeRefresh);
  remoteOperations.register("getRunForgeRequestDiff", (runId) => controller.getRunForgeRequestDiff(runId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "fetchProjectPrMrDiff",
    (projectId, input) => controller.fetchProjectPrMrDiff(projectId, input),
    validateFetchForgeDiff,
    "git:write",
    true,
  );
  remoteOperations.register("listAvailableProviderModels", (input) => controller.listAvailableProviderModels(input), validateAvailableProviderModels, "admin");
  remoteOperations.register("getAppPaths", () => controller.getAppPaths(), validateNoRemoteArgs, "admin");
  remoteOperations.register("getDetectedCodexInstallation", () => controller.getDetectedCodexInstallation(), validateNoRemoteArgs, "admin");
  remoteOperations.register("getDetectedClaudeInstallation", () => controller.getDetectedClaudeInstallation(), validateNoRemoteArgs, "admin");
  remoteOperations.register("getDetectedCursorInstallation", () => controller.getDetectedCursorInstallation(), validateNoRemoteArgs, "admin");
  remoteOperations.register("importSkill", (input) => controller.importSkill(input), defineRemoteArgsValidator<"importSkill">((args) => args.length === 1 && isSkillImportInput(args[0])), "admin", true);
  remoteOperations.register("removeImportedSkill", (id) => controller.removeImportedSkill(id), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("getSessionSkills", (kind, id) => controller.getSessionSkills(kind, id), defineRemoteArgsValidator<"getSessionSkills">((args) => args.length === 2 && (args[0] === "run" || args[0] === "chat") && typeof args[1] === "string"));
  remoteOperations.register("setSessionSkills", (kind, id, ids) => controller.setSessionSkills(kind, id, ids), defineRemoteArgsValidator<"setSessionSkills">((args) => args.length === 3 && (args[0] === "run" || args[0] === "chat") && typeof args[1] === "string" && isSkillSelection(args[2])), "admin", true);
  remoteOperations.register("listIntegratedSkills", () => controller.listIntegratedSkills(), validateNoRemoteArgs, "admin");
  remoteOperations.register("getIntegratedSkillContent", (skillId) => controller.getIntegratedSkillContent(skillId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("checkProjectGitConversion", (projectId) => controller.checkProjectGitConversion(projectId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "getProjectBranchDeleteImpact",
    (projectId, input) => controller.getProjectBranchDeleteImpact(projectId, input),
    validateProjectAndBranchInput<"getProjectBranchDeleteImpact">(["branchName"]),
  );
  remoteOperations.register("listHostDirectories", (input) => hostDirectory.list(input), validateHostDirectoryInput, "admin");

  remoteOperations.register("createRun", (input) => controller.createRun(input), validateRunInput, "run:operate", true);
  remoteOperations.register("continueRun", (input) => controller.continueRun(input), validateContinueRunInput, "run:operate", true);
  remoteOperations.register("followUpRun", (runId, prompt, options) => controller.followUpRun(runId, prompt, options), validateFollowUpRun, "run:operate", true);
  remoteOperations.register("queueRunFollowUp", (runId, prompt, options, delivery) =>
    controller.queueRunFollowUp(runId, prompt, omittedRemoteArg(options), omittedRemoteArg(delivery)), validateQueueRunFollowUp, "run:operate", true);
  remoteOperations.register("updateRunFollowUpQueue", (runId, action) => controller.updateRunFollowUpQueue(runId, action), validateUpdateRunFollowUpQueue, "run:operate", true);
  remoteOperations.register("cancelRun", (runId) => controller.cancelRun(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("cancelRunShell", (runId, toolCallId) => controller.cancelRunShell(runId, toolCallId), validateTwoRemoteStrings, "run:operate", true);
  remoteOperations.register("resumeRunFromCheckpoint", (runId) => controller.resumeRunFromCheckpoint(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("recoverInterruptedRun", (runId) => controller.recoverInterruptedRun(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("getRunRewindHistory", (runId) => controller.getRunRewindHistory(runId), validateSingleRemoteStringArg);
  remoteOperations.register("rewindRun", (input) => controller.rewindRun(input), defineRemoteArgsValidator<"rewindRun">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["runId", "restorePointId"]) && isRemoteRecord(args[0]) &&
      ["conversation", "conversation-and-files"].includes(String(args[0].mode))), ["run:operate", "git:write"], true);
  remoteOperations.register("forkRun", (input) => controller.forkRun(input), defineRemoteArgsValidator<"forkRun">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["runId", "stepId"])), ["run:operate", "git:write"], true);
  remoteOperations.register("undoRunToLastPrompt", (runId) => controller.undoRunToLastPrompt(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("deleteRun", (runId) => controller.deleteRun(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register(
    "pauseOrchestration",
    (coordinatorRunId) => controller.pauseOrchestration(coordinatorRunId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "resumeOrchestration",
    (coordinatorRunId) => controller.resumeOrchestration(coordinatorRunId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "cancelOrchestration",
    (coordinatorRunId) => controller.cancelOrchestration(coordinatorRunId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "finishOrchestration",
    (coordinatorRunId) => controller.finishOrchestration(coordinatorRunId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "sendOrchestrationTaskMessage",
    (input) => controller.sendOrchestrationTaskMessage(input),
    validateOrchestrationTaskMessage,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "retryOrchestrationTask",
    (taskId) => controller.retryOrchestrationTask(taskId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "decideOrchestrationAdoption",
    async (input) => {
      await waitForOrchestrationStartupReconciliation();
      return controller.decideOrchestrationAdoption(input);
    },
    validateOrchestrationAdoption,
    ["run:operate", "git:write"],
    true,
  );
  remoteOperations.register(
    "refreshOrchestrationTeam",
    (coordinatorRunId) => controller.refreshOrchestrationTeam(coordinatorRunId),
    validateSingleRemoteStringArg,
    ["run:operate", "admin"],
    true,
  );
  remoteOperations.register(
    "setRunListVisibility",
    (runId, visibility) => controller.setRunListVisibility(runId, visibility),
    defineRemoteArgsValidator<"setRunListVisibility">((args) =>
      args.length === 2 && typeof args[0] === "string" && (args[1] === "default" || args[1] === "for-later")),
    "run:operate",
    true,
  );
  remoteOperations.register("createRunSection", (name, color) => controller.createRunSection(name, color),
    defineRemoteArgsValidator<"createRunSection">((args) => (args.length === 1 || args.length === 2 && isRunSectionColor(args[1])) && isRunSectionName(args[0])), "run:operate", true);
  remoteOperations.register("setRunSectionColor", (id, color) => controller.setRunSectionColor(id, color),
    defineRemoteArgsValidator<"setRunSectionColor">((args) => args.length === 2 && typeof args[0] === "string" && isRunSectionColor(args[1])), "run:operate", true);
  remoteOperations.register("renameRunSection", (id, name) => controller.renameRunSection(id, name),
    defineRemoteArgsValidator<"renameRunSection">((args) => args.length === 2 && typeof args[0] === "string" && isRunSectionName(args[1])), "run:operate", true);
  remoteOperations.register("deleteRunSection", (id) => controller.deleteRunSection(id), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("reorderRunSections", (ids) => controller.reorderRunSections(ids),
    defineRemoteArgsValidator<"reorderRunSections">((args) => args.length === 1 && Array.isArray(args[0]) &&
      args[0].length <= 100 && args[0].every((id) => typeof id === "string")), "run:operate", true);
  remoteOperations.register("updateRunOrganization", (id, input) => controller.updateRunOrganization(id, input),
    defineRemoteArgsValidator<"updateRunOrganization">((args) => args.length === 2 && typeof args[0] === "string" &&
      isUpdateRunOrganizationInput(args[1])), "run:operate", true);
  for (const method of ["addBookmark", "removeBookmark", "removeBookmarkById"] as const) {
    remoteOperations.register(method, (id) => controller[method](id), validateSingleRemoteStringArg, "run:operate", true);
  }
  remoteOperations.register("addRunNote", (runId, input) => controller.addRunNote(runId, input), validateRunNoteCreate, "run:operate", true);
  remoteOperations.register("updateRunNote", (noteId, input) => controller.updateRunNote(noteId, input), validateRunNoteUpdate, "run:operate", true);
  remoteOperations.register("deleteRunNote", (noteId) => controller.deleteRunNote(noteId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register(
    "respondToShellApproval",
    (runId, requestId, decision, options) => controller.respondToShellApproval(runId, requestId, decision, options),
    validateShellApproval,
    "approval:respond",
    true,
  );
  registerUserInputRemoteOperations(remoteOperations, controller);
  remoteOperations.register("createChat", (input) => controller.createChat(input), validateChatInput, "chat:operate", true);
  remoteOperations.register("createRunChat", (runId, input) => controller.createRunChat(runId, input), validateRunChatInput, "chat:operate", true);
  remoteOperations.register("followUpChat", (chatId, prompt, options) => controller.followUpChat(chatId, prompt, options), validateFollowUpChat, "chat:operate", true);
  remoteOperations.register("queueChatFollowUp", (chatId, prompt, options, delivery) =>
    controller.queueChatFollowUp(chatId, prompt, omittedRemoteArg(options), omittedRemoteArg(delivery)), validateQueueChatFollowUp, "chat:operate", true);
  remoteOperations.register("updateChatFollowUpQueue", (chatId, action) => controller.updateChatFollowUpQueue(chatId, action), validateUpdateChatFollowUpQueue, "chat:operate", true);
  remoteOperations.register("cancelChat", (chatId) => controller.cancelChat(chatId), validateSingleRemoteStringArg, "chat:operate", true);
  remoteOperations.register("deleteChat", (chatId) => controller.deleteChat(chatId), validateSingleRemoteStringArg, "chat:operate", true);
  for (const method of ["addChatBookmark", "removeChatBookmark", "removeChatBookmarkById"] as const) {
    remoteOperations.register(method, (id) => controller[method](id), validateSingleRemoteStringArg, "chat:operate", true);
  }

  remoteOperations.register("createProjectTask", (projectId, input) => controller.createProjectTask(projectId, input), validateProjectTaskCreate, "admin", true);
  remoteOperations.register("getProjectTask", (taskId) => controller.getProjectTask(taskId), validateSingleRemoteStringArg);
  remoteOperations.register("updateProjectTask", (taskId, input) => controller.updateProjectTask(taskId, input), validateProjectTaskUpdate, "admin", true);
  remoteOperations.register("deleteProjectTask", (taskId) => controller.deleteProjectTask(taskId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("generateProjectTaskRunPrompt", (input) => controller.generateProjectTaskRunPrompt(input), validateProjectTaskPrompt, "admin", true);
  remoteOperations.register("getProjectAutomation", (automationId) => controller.getProjectAutomation(automationId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "createProjectAutomation",
    (projectId, input) => controller.createProjectAutomation(projectId, input),
    validateProjectAutomationCreate,
    "admin",
    true,
  );
  remoteOperations.register(
    "updateProjectAutomation",
    (automationId, input) => controller.updateProjectAutomation(automationId, input),
    validateProjectAutomationUpdate,
    "admin",
    true,
  );
  remoteOperations.register("deleteProjectAutomation", (automationId) => controller.deleteProjectAutomation(automationId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("runProjectAutomationNow", (automationId) => controller.runProjectAutomationNow(automationId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register(
    "answerAutomationQuestion",
    (input) => controller.answerAutomationQuestion(input),
    defineRemoteArgsValidator<"answerAutomationQuestion">((args) => args.length === 1 && isAnswerAutomationQuestionInput(args[0])),
    "approval:respond",
    true,
  );
  remoteOperations.register("retryAutomationWorkflowRun", (workflowRunId) => controller.retryAutomationWorkflowRun(workflowRunId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("cancelAutomationWorkflowRun", (workflowRunId) => controller.cancelAutomationWorkflowRun(workflowRunId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("generateProjectInsight", (input) => controller.generateProjectInsight(input), validateProjectInsight, "admin", true);
  remoteOperations.register("queryProjectActivity", (input) => controller.queryProjectActivity(input), validateProjectActivityQuery);
  remoteOperations.register("runProjectLab", (input) => controller.runProjectLab(input), validateProjectLabRun, "admin", true);
  remoteOperations.register("deleteProjectLabThread", (threadId) => controller.deleteProjectLabThread(threadId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("createProjectLoop", (input) => controller.createProjectLoop(input), validateProjectLoopCreate, "admin", true);
  remoteOperations.register("cancelProjectLoop", (loopId) => controller.cancelProjectLoop(loopId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("resumeProjectLoop", (loopId) => controller.resumeProjectLoop(loopId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("deleteProjectLoop", (loopId) => controller.deleteProjectLoop(loopId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register(
    "respondToProjectLoopUiReview",
    (reviewId, input) => controller.respondToProjectLoopUiReview(reviewId, input),
    validateLoopUiReview,
    "admin",
    true,
  );
  remoteOperations.register(
    "analyzeProjectPrMrDiff",
    (projectId, input) => controller.analyzeProjectPrMrDiff(projectId, input),
    validateAnalyzeForgeDiff,
    "git:write",
    true,
  );
  remoteOperations.register(
    "postProjectPrMrReview",
    (projectId, input) => controller.postProjectPrMrReview(projectId, input),
    validatePostForgeReview,
    "git:write",
    true,
  );
  remoteOperations.register(
    "submitProjectPrMrComments",
    (projectId, input) => controller.submitProjectPrMrComments(projectId, input),
    validateSubmitForgeComments,
    "git:write",
    true,
  );
  remoteOperations.register(
    "replyProjectPrMrReviewThread",
    (projectId, input) => controller.replyProjectPrMrReviewThread(projectId, input),
    validateReplyForgeThread,
    "git:write",
    true,
  );
  remoteOperations.register(
    "resolveProjectPrMrReviewThread",
    (projectId, input) => controller.resolveProjectPrMrReviewThread(projectId, input),
    validateResolveForgeThread,
    "git:write",
    true,
  );
  remoteOperations.register("updateRunForgeRequest", (runId, input) => controller.updateRunForgeRequest(runId, input), validateUpdateRunForgeRequest, "git:write", true);
  remoteOperations.register("mergeRunForgeRequest", (runId, input) => controller.mergeRunForgeRequest(runId, input), validateMergeRunForgeRequest, "git:write", true);
  remoteOperations.register("getRunPrWatchCandidates", (runId) => controller.getRunPrWatchCandidates(runId), validateSingleRemoteStringArg);
  remoteOperations.register("setRunForgeLink", (runId, prUrl) => controller.setRunForgeLink(runId, prUrl), validateSetRunForgeLink, "git:write", true);
  remoteOperations.register("startPrWatch", (runId, input) => controller.startPrWatch(runId, input), validateStartPrWatch, ["run:operate", "git:write"], true);
  remoteOperations.register("stopPrWatch", (runId) => controller.stopPrWatch(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("resumePrWatch", (runId) => controller.resumePrWatch(runId), validateSingleRemoteStringArg, ["run:operate", "git:write"], true);
  remoteOperations.register("getProjectPrWatchInstructions", (projectId) => controller.getProjectPrWatchInstructions(projectId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("saveProjectPrWatchInstructions", (projectId, instructions) => controller.saveProjectPrWatchInstructions(projectId, instructions), validateTwoRemoteStrings, "admin", true);
  remoteOperations.register("updateProjectForgeRequest", (projectId, input) => controller.updateProjectForgeRequest(projectId, input), validateUpdateProjectForgeRequest, "git:write", true);
  remoteOperations.register("mergeProjectForgeRequest", (projectId, input) => controller.mergeProjectForgeRequest(projectId, input), validateMergeProjectForgeRequest, "git:write", true);

  remoteOperations.register("commitRun", (runId, message) => controller.commitRun(runId, message), validateTwoRemoteStrings, "git:write", true);
  remoteOperations.register("suggestCommitMessage", (runId) => controller.suggestCommitMessage(runId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register("createRunLocalBranch", (runId, branchName) => controller.createRunLocalBranch(runId, branchName), validateTwoRemoteStrings, "git:write", true);
  remoteOperations.register("renameRunTitle", (id, title) => controller.renameRunTitle(id, title), validateTwoRemoteStrings, "run:operate", true);
  remoteOperations.register("regenerateRunTitle", (id) => controller.regenerateRunTitle(id), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("renameChatTitle", (id, title) => controller.renameChatTitle(id, title), validateTwoRemoteStrings, "chat:operate", true);
  remoteOperations.register("regenerateChatTitle", (id) => controller.regenerateChatTitle(id), validateSingleRemoteStringArg, "chat:operate", true);
  remoteOperations.register("suggestRunBranchName", (runId) => controller.suggestRunBranchName(runId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register("publishRunBranch", (runId, branchName) => controller.publishRunBranch(runId, branchName), validateOptionalSecondString, "git:write", true);
  remoteOperations.register(
    "createRunPullRequest",
    (runId, targetBranch, title, sourceBranchName, description, commitMessage) =>
      controller.createRunPullRequest(runId, targetBranch, title, sourceBranchName, description, commitMessage),
    validatePullRequest,
    "git:write",
    true,
  );
  remoteOperations.register(
    "suggestRunPullRequestDraft",
    (runId, targetBranch) => controller.suggestRunPullRequestDraft(runId, targetBranch),
    validateSuggestPullRequestDraft,
    "git:write",
    true,
  );
  remoteOperations.register(
    "suggestRunPullRequestDescription",
    (runId, targetBranch, title) => controller.suggestRunPullRequestDescription(runId, targetBranch, title),
    validateSuggestPullRequestDescription,
    "git:write",
    true,
  );
  remoteOperations.register("checkoutProjectBranch", (projectId, branchName) => controller.checkoutProjectBranch(projectId, branchName), validateTwoRemoteStrings, "git:write", true);
  remoteOperations.register("fetchProjectBranches", (projectId) => controller.fetchProjectBranches(projectId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register(
    "createProjectBranch",
    (projectId, input) => controller.createProjectBranch(projectId, input),
    validateProjectAndBranchInput<"createProjectBranch">(["branchName", "startPoint"]),
    "git:write",
    true,
  );
  remoteOperations.register(
    "renameProjectBranch",
    (projectId, input) => controller.renameProjectBranch(projectId, input),
    validateProjectAndBranchInput<"renameProjectBranch">(["oldName", "newName"]),
    "git:write",
    true,
  );
  remoteOperations.register(
    "deleteProjectBranch",
    (projectId, input) => controller.deleteProjectBranch(projectId, input),
    validateProjectAndBranchInput<"deleteProjectBranch">(["branchName"]),
    "git:write",
    true,
  );
  remoteOperations.register("pullProjectBranch", (projectId, input) => controller.pullProjectBranch(projectId, input), validatePullProjectBranch, "git:write", true);
  remoteOperations.register(
    "pushProjectBranch",
    (projectId, input) => controller.pushProjectBranch(projectId, input),
    validateProjectAndBranchInput<"pushProjectBranch">(["branchName"]),
    "git:write",
    true,
  );
  remoteOperations.register("mergeProjectBranch", (projectId, input) => controller.mergeProjectBranch(projectId, input), validateMergeProjectBranch, "git:write", true);
  remoteOperations.register(
    "rebaseProjectBranch",
    (projectId, input) => controller.rebaseProjectBranch(projectId, input),
    validateProjectAndBranchInput<"rebaseProjectBranch">(["onto"]),
    "git:write",
    true,
  );
  remoteOperations.register("abortProjectGitOperation", (projectId) => controller.abortProjectGitOperation(projectId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register(
    "deleteProjectRemoteBranch",
    (projectId, input) => controller.deleteProjectRemoteBranch(projectId, input),
    validateProjectAndBranchInput<"deleteProjectRemoteBranch">(["branchName"]),
    "git:write",
    true,
  );
  remoteOperations.register("convertProjectToGit", (projectId) => controller.convertProjectToGit(projectId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register(
    "updateProjectBaseBranch",
    (projectId, branchName) => controller.updateProjectBaseBranch(projectId, branchName),
    validateTwoRemoteStrings,
    "git:write",
    true,
  );
  remoteOperations.register("addProject", (input) => controller.addProject(input), validateProjectInput, "admin", true);
  remoteOperations.register("reorderProjects", (projectIds) => controller.reorderProjects(projectIds), validateStringArrayArg, "admin", true);
  remoteOperations.register("addProviderAccount", (input) => controller.addProviderAccount(input), validateProviderAccount, "admin", true);
  remoteOperations.register("addModel", (input) => controller.addModel(input), validateModel, "admin", true);
  remoteOperations.register("deleteProject", async (projectId) => {
    await controller.deleteProject(projectId);
    await refreshProjectForgePrMonitors(controller);
  }, validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("deleteProviderAccount", (providerAccountId) => controller.deleteProviderAccount(providerAccountId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("recheckProviderCapabilities", (providerAccountId) => controller.recheckProviderCapabilities(providerAccountId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("listAcpRegistryAgents", () => controller.listAcpRegistryAgents(), validateNoRemoteArgs, "admin");
  remoteOperations.register("listAcpAgentSessions", (providerAccountId, projectId) => controller.listAcpAgentSessions(providerAccountId, projectId),
    defineRemoteArgsValidator<"listAcpAgentSessions">((args) => args.length === 2 && args.every((value) => typeof value === "string")), "run:operate", true);
  remoteOperations.register("importAcpAgentSession", (input) => controller.importAcpAgentSession(input),
    defineRemoteArgsValidator<"importAcpAgentSession">((args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerAccountId", "projectId", "sessionId"])), "run:operate", true);
  remoteOperations.register("deleteModel", (modelId) => controller.deleteModel(modelId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("getAttentionInbox", () => controller.getAttentionInbox(), validateNoRemoteArgs);
  remoteOperations.register("acknowledgeAttentionItem", (itemId) => controller.acknowledgeAttentionItem(itemId), validateSingleRemoteStringArg, "run:operate", true);
  const validateAttentionIdsArg = defineRemoteArgsValidator<"acknowledgeAttentionItems">(
    (args) => args.length === 1 && isAttentionAcknowledgementBatch(args[0]),
  );
  remoteOperations.register("acknowledgeAttentionItems", (itemIds) => controller.acknowledgeAttentionItems(itemIds), validateAttentionIdsArg, "run:operate", true);
  remoteOperations.register("setProjectRevisionVerificationPolicy", (projectId, enabled) => controller.setProjectRevisionVerificationPolicy(projectId, enabled),
    defineRemoteArgsValidator<"setProjectRevisionVerificationPolicy">((args) => args.length === 2 && typeof args[0] === "string" && typeof args[1] === "boolean"), "admin", true);
  remoteOperations.register("setAppSetting", async (key, value) => {
    await controller.setAppSetting(key, value);
    refreshAppMenuIfNeeded(key);
  }, validateAppSetting, "admin", true);
  remoteOperations.register("saveNetworkProxySettings", (input) => controller.saveNetworkProxySettings(input), validateNetworkProxySettings, "admin", true);
  remoteOperations.register("saveProjectForgeAuthToken", async (projectId, token) => {
    const result = await controller.saveProjectForgeAuthToken(projectId, token);
    await refreshProjectForgePrMonitors(controller);
    return result;
  }, validateTwoRemoteStrings, "admin", true);
  remoteOperations.register("deleteProjectForgeAuthToken", async (projectId) => {
    const result = await controller.deleteProjectForgeAuthToken(projectId);
    await refreshProjectForgePrMonitors(controller);
    return result;
  }, validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("saveProjectForgePrMonitorSettings", async (projectId, input) => {
    const result = await controller.saveProjectForgePrMonitorSettings(projectId, input);
    await refreshProjectForgePrMonitors(controller);
    return result;
  }, validateForgeMonitorSettings, "admin", true);

  remoteOperations.register("getTerminalSettings", () => controller.getTerminalSettings(), validateNoRemoteArgs);
  remoteOperations.register("runTerminalList", async (runId) => {
    db.getRun(runId);
    return hostTerminal.list(runId);
  }, validateSingleRemoteStringArg, "terminal:operate");
  remoteOperations.register("runTerminalStart", async (input) => {
    let runId: string;
    try { runId = terminalRunId(input); } catch (error) { return { ok: false, error: String(error) }; }
    if (!runId) return { ok: false, error: "Invalid remote terminal session." };
    const detail = await controller.getRunDetail(runId);
    return hostTerminal.start({ ...input, cwd: detail.workspacePath ?? "" });
  }, validateTerminalStart, "terminal:operate", true);
  remoteOperations.register("runTerminalWrite", async (input) => hostTerminal.write(input), validateTerminalWrite, "terminal:operate", true);
  remoteOperations.register("runTerminalResize", async (input) => hostTerminal.resize(input), validateTerminalResize, "terminal:operate", true);
  remoteOperations.register("runTerminalKill", async (sessionId) => hostTerminal.kill(sessionId), validateSingleRemoteStringArg, "terminal:operate", true);
  remoteOperations.register("ensureRunBrowser", (input) => hostBrowser.ensure(input), validateRunBrowserEnsure, "browser:operate");
  remoteOperations.register("getRunBrowserPreview", (runId, knownCapturedAt) => hostBrowser.getPreview(runId, knownCapturedAt ?? undefined), validateBrowserPreviewArgs, "browser:operate");
  remoteOperations.register("navigateRunBrowser", (input) => hostBrowser.navigate(input), validateRunBrowserNavigate, "browser:operate");
  remoteOperations.register("runBrowserAction", (input) => hostBrowser.action(input), validateRunBrowserAction, "browser:operate");
  remoteOperations.register("setRunBrowserViewport", async (input) => hostBrowser.setViewport(input), validateRunBrowserViewport, "browser:operate");
  remoteOperations.register("getRunBrowserElementCapture", async (input) => hostBrowser.getElementCapture(input), validateRunBrowserCapture, "browser:operate");

  const remoteEventSource: RemoteHostEventSource = {
    subscribe(listener) {
      const disposers = [
        hostEvents.subscribe("run", (payload) => listener({ event: "run", payload })),
        hostEvents.subscribe("chat", (payload) => listener({ event: "chat", payload })),
        hostEvents.subscribe("warning", (payload) => listener({ event: "warning", payload })),
        hostEvents.subscribe("loop", (payload) => listener({ event: "loop", payload })),
        hostEvents.subscribe("automation", (payload) => listener({ event: "automation", payload })),
        hostEvents.subscribe("task", (payload) => listener({ event: "task", payload })),
        hostEvents.subscribe("runOrganization", (payload) => listener({ event: "run-organization", payload })),
        hostEvents.subscribe("orchestration", (payload) => listener({ event: "orchestration", payload })),
        hostEvents.subscribe("forge", (payload) => listener({ event: "forge", payload })),
        hostEvents.subscribe("providerCliUpdates", (payload) => listener({ event: "provider-cli-updates", payload })),
        hostEvents.subscribe("ownedProcesses", (payload) => listener({ event: "owned-processes", payload })),
        hostTerminal.onData((payload) => listener({ event: "terminal-data", payload })),
        hostTerminal.onExit((payload) => listener({ event: "terminal-exit", payload })),
        hostBrowser.onEvent((payload) => listener({ event: "browser", payload })),
      ];
      return () => disposers.forEach((dispose) => dispose());
    },
  };

  const tailscaleServe = new TailscaleServeService({
    read: (key) => db.getSettings()[key],
    write: (key, value) => db.setSetting(key, value),
  });
  let remoteAuthService: RemoteAuthService | null = null;
  let remoteAuthServiceInitialization: Promise<RemoteAuthService> | null = null;
  const ensureRemoteAuthService = (): Promise<RemoteAuthService> => {
    if (remoteAuthService) {
      return Promise.resolve(remoteAuthService);
    }
    if (remoteAuthServiceInitialization) {
      return remoteAuthServiceInitialization;
    }

    const initialization = (async () => {
      remoteAuthService = new RemoteAuthService({ store: db, credentialKey: await loadRemoteAuthKey(secretStore) });
      return remoteAuthService;
    })();
    remoteAuthServiceInitialization = initialization;
    void initialization.then(
      () => {
        if (remoteAuthServiceInitialization === initialization) remoteAuthServiceInitialization = null;
      },
      () => {
        if (remoteAuthServiceInitialization === initialization) remoteAuthServiceInitialization = null;
      },
    );
    return initialization;
  };

  let remoteAccessServer: RemoteAccessServer | null = null;
  /** Why the server is not listening although remote access is on; shown in Settings → Network. */
  let remoteAccessServerError: string | null = null;
  let remoteAccessSync = Promise.resolve();
  let appShutdownStarted = false;
  let appShutdownComplete = false;
  /** Remote access is the only way to use a headless host, so its setting cannot turn it off there. */
  const isRemoteAccessEnabled = (): boolean =>
    headless || parseRemoteAccessEnabledSetting(db.getSettings()[APP_SETTING_KEYS.remoteAccessEnabled]);
  const syncRemoteAccessServer = (): Promise<void> => {
    if (appShutdownStarted) {
      return Promise.reject(new Error("Remote access is unavailable while BuildWarden is shutting down."));
    }
    remoteAccessSync = remoteAccessSync.catch(() => undefined).then(async () => {
      if (!isRemoteAccessEnabled()) {
        remoteAccessServerError = null;
        const tailscaleStatus = await tailscaleServe.disable(remoteAccessServer?.getInfo()?.port ?? null);
        if (tailscaleStatus.state === "error") {
          const loopbackServerBound = Boolean(remoteAccessServer?.getInfo());
          logWarn(loopbackServerBound
            ? "BuildWarden could not remove its Tailscale exposure; the authenticated loopback server will remain bound to protect its port."
            : "BuildWarden could not remove its Tailscale exposure; ownership was retained so cleanup can be retried.", {
            message: tailscaleStatus.message,
          });
          return;
        }
        if (remoteAccessServer?.getInfo()) {
          try {
            await remoteAccessServer.stop();
            remoteAccessServer = null;
            logInfo("Remote access server stopped.");
          } catch (error) {
            logWarn("Remote access server did not stop cleanly; standalone Electron mode remains available.", { error });
          }
        }
        return;
      }
      if (!remoteAccessServer?.getInfo()) {
        // `serve --port` is exact. Otherwise this data directory keeps the port it used last, and
        // takes the next free one when another program (often a second BuildWarden) holds it.
        const explicitPort = currentLaunch.kind === "serve" ? currentLaunch.port : null;
        const savedPort = db.getSettings()[APP_SETTING_KEYS.remoteAccessPort];
        const preferredPort = explicitPort ?? parseRemoteAccessPortSetting(savedPort);
        try {
          remoteAccessServer = new RemoteAccessServer({
            appVersion: app.getVersion(),
            port: preferredPort,
            alternativePorts: explicitPort === null ? remoteAccessAlternativePorts(preferredPort) : [],
            operations: remoteOperations,
            auth: await ensureRemoteAuthService(),
            staticRoot: join(app.getAppPath(), "out", "web"),
            events: remoteEventSource,
            onBrowserInput: (runId, input) => hostBrowser.sendInput({ runId, input }),
            onBrowserSubscriptionChange: (previousRunIds, nextRunIds) => hostBrowser.setRemoteSubscriptions(previousRunIds, nextRunIds),
            resolveVisualReplyFrame: (ticket) => controller.resolveVisualReplyFrameTicket(ticket),
            mcp: new OutsideAgentMcp(remoteOperations, { serverVersion: app.getVersion() }),
            trustedProxyHosts: () => {
              const host = tailscaleServe.getTrustedProxyAuthority();
              return host ? [host] : [];
            },
            trustedWebOrigins: () =>
              parseRemoteAccessWebOriginsSetting(db.getSettings()[APP_SETTING_KEYS.remoteAccessWebOrigins]),
            onServerError: (error) => logError("Remote access server request failed.", { error }),
          });
          const info = await remoteAccessServer.start();
          remoteAccessServerError = null;
          logInfo("Remote access server started in loopback-only mode.", {
            baseUrl: info.baseUrl,
            authentication: "session",
            ...(info.port !== preferredPort ? { preferredPortInUse: preferredPort } : {}),
          });
        } catch (error) {
          remoteAccessServerError = (error as NodeJS.ErrnoException).code === "EADDRINUSE"
            ? `Port ${String(preferredPort)} is already used by another program${explicitPort === null ? ", and no other port was free" : ""}.`
            : `The remote access server could not start: ${error instanceof Error ? error.message : String(error)}`;
          const tailscaleStatus = await tailscaleServe.disable(null);
          if (tailscaleStatus.state === "error") {
            logWarn("Remote access server startup failed and its previous Tailscale exposure could not be removed.", {
              message: tailscaleStatus.message,
            });
          }
          remoteAccessServer = null;
          if (headless) throw error;
          // Remote access is optional; a port conflict must never prevent the desktop app from starting.
          logWarn("Remote access server could not start; standalone Electron mode remains available.", { error });
        }
        // Outside the startup try: a failed save must not drop a server that is already listening.
        const boundPort = remoteAccessServer?.getInfo()?.port;
        if (explicitPort === null && boundPort !== undefined && savedPort !== String(boundPort)) {
          try {
            db.setSetting(APP_SETTING_KEYS.remoteAccessPort, String(boundPort));
          } catch (error) {
            logWarn("Could not save the remote access port; the next start may choose another one.", { error });
          }
        }
      }
      const serverInfo = remoteAccessServer?.getInfo();
      if (!serverInfo) return;
      const tailscaleDesired = parseRemoteAccessExposure(db.getSettings()) !== "local";
      const tailscaleStatus = tailscaleDesired
        ? await tailscaleServe.enable(serverInfo.port)
        : await tailscaleServe.disable(serverInfo.port);
      if (tailscaleStatus.verified) {
        logInfo("BuildWarden Tailscale exposure verified.", { endpoint: tailscaleStatus.endpoint });
      } else if (tailscaleStatus.state === "error" || (tailscaleDesired && tailscaleStatus.state !== "available")) {
        logWarn("BuildWarden Tailscale exposure is unavailable.", {
          state: tailscaleStatus.state,
          message: tailscaleStatus.message,
        });
      }
    });
    return remoteAccessSync;
  };
  ipcMain.handle(IPC_CHANNELS.getAttentionInbox, () => controller.getAttentionInbox());
  registerAttentionInboxIpc(ipcMain, controller);
  ipcMain.handle(IPC_CHANNELS.getSnapshot, () => remoteOperations.invoke("getSnapshot", []));
  const getLoopbackUrl = (): string | null => remoteAccessServer?.getInfo()?.baseUrl ?? null;
  const getRemoteAccessStatus = async (): Promise<RemoteAccessStatus> => {
    const info = remoteAccessServer?.getInfo() ?? null;
    return {
      enabled: isRemoteAccessEnabled(),
      loopbackUrl: getLoopbackUrl(),
      serverError: info ? null : remoteAccessServerError,
      tailscale: await tailscaleServe.getStatus(info?.port ?? null),
    };
  };
  ipcMain.handle(IPC_CHANNELS.getRemoteAccessStatus, getRemoteAccessStatus);
  ipcMain.handle(IPC_CHANNELS.listHostDirectories, (_, input) => hostDirectory.list(input));
  const createRemoteAccessPairing = async (input?: RemoteAccessPairingInput): Promise<RemoteAccessPairingGrant> => {
    if (!isRemoteAccessEnabled()) {
      throw new Error("Enable remote access before creating a pairing code.");
    }
    await syncRemoteAccessServer();
    if (!remoteAccessServer?.getInfo()) {
      throw new Error("Remote access could not be started.");
    }
    const info = remoteAccessServer.getInfo();
    const tailscaleStatus = await tailscaleServe.getStatus(info?.port ?? null);
    const requestedClientOrigin = input?.clientOrigin == null
      ? null
      : normalizeRemoteAccessWebOrigin(input.clientOrigin);
    if (input?.clientOrigin != null && !requestedClientOrigin) {
      throw new Error("The hosted website origin is invalid.");
    }
    if (requestedClientOrigin) {
      const trustedOrigins = parseRemoteAccessWebOriginsSetting(
        db.getSettings()[APP_SETTING_KEYS.remoteAccessWebOrigins],
      );
      if (!trustedOrigins.includes(requestedClientOrigin)) {
        throw new Error("Add this exact hosted website origin before creating a pairing code.");
      }
      if (!tailscaleStatus.verified || !tailscaleStatus.endpoint) {
        throw new Error("A verified Tailscale HTTPS endpoint is required for hosted website pairing.");
      }
    }
    const grant = (await ensureRemoteAuthService()).createPairingGrant({
      ...input,
      clientOrigin: requestedClientOrigin ?? undefined,
    });
    if (requestedClientOrigin && tailscaleStatus.endpoint) {
      const fragment = new URLSearchParams({
        host: tailscaleStatus.endpoint.replace(/\/$/, ""),
        pair: grant.code,
      });
      return {
        ...grant,
        pairingUrl: `${requestedClientOrigin}/#${fragment.toString()}`,
      };
    }
    const endpoint = tailscaleStatus.verified ? tailscaleStatus.endpoint : info?.baseUrl;
    return endpoint
      ? { ...grant, pairingUrl: `${endpoint.replace(/\/$/, "")}/#pair=${encodeURIComponent(grant.code)}` }
      : grant;
  };
  ipcMain.handle(IPC_CHANNELS.createRemoteAccessPairing, (_, input?: RemoteAccessPairingInput) => createRemoteAccessPairing(input));
  // A session for an outside MCP client, issued without a pairing step: only the host's own user asks for one.
  const createRemoteAccessAgentToken = async (input?: Pick<RemoteAccessPairingInput, "label" | "scopes">): Promise<RemoteAccessAgentToken> => {
    if (!isRemoteAccessEnabled()) throw new Error("Enable remote access before creating an agent token.");
    await syncRemoteAccessServer();
    const info = remoteAccessServer?.getInfo();
    if (!info) throw new Error("Remote access could not be started.");
    const auth = await ensureRemoteAuthService();
    const label = input?.label?.trim() || "Outside agent";
    const grant = auth.createPairingGrant({ label, ...(input?.scopes ? { scopes: input.scopes } : {}) });
    // An agent token is for the MCP tools only; the app's RPC API would let it do more than they offer.
    const issued = auth.exchangePairingCode(grant.code, label, null, null, { audience: "mcp" });
    if (!issued) throw new Error("The agent token could not be issued.");
    const tailscaleStatus = await tailscaleServe.getStatus(info.port);
    const endpoint = tailscaleStatus.verified && tailscaleStatus.endpoint ? tailscaleStatus.endpoint : info.baseUrl;
    return { session: issued.session, token: issued.token, mcpUrl: endpoint.replace(/\/$/, "") + REMOTE_ACCESS_MCP_PATH };
  };
  ipcMain.handle(IPC_CHANNELS.createRemoteAccessAgentToken, (_, input?: Pick<RemoteAccessPairingInput, "label" | "scopes">) => createRemoteAccessAgentToken(input));
  ipcMain.handle(IPC_CHANNELS.listRemoteAccessSessions, () => db.listRemoteAccessSessions());
  ipcMain.handle(IPC_CHANNELS.revokeRemoteAccessSession, async (_, sessionId: string) => {
    (await ensureRemoteAuthService()).revokeSession(sessionId);
  });
  ipcMain.handle(IPC_CHANNELS.getNetworkProxySettings, () => controller.getNetworkProxySettings());
  ipcMain.handle(IPC_CHANNELS.getUsageCostReport, (_event, input: UsageCostReportInput) => controller.getUsageCostReport(input));
  ipcMain.handle(IPC_CHANNELS.getSubscriptionLimits, (_event, input: SubscriptionLimitsInput) => controller.getSubscriptionLimits(input));
  ipcMain.handle(IPC_CHANNELS.getSubscriptionLimitsAvailability, () => controller.getSubscriptionLimitsAvailability());
  ipcMain.handle(IPC_CHANNELS.useSubscriptionReset, (_event, input: SubscriptionResetInput) => controller.useSubscriptionReset(input));
  ipcMain.handle(IPC_CHANNELS.getProviderCliUpdates, () => controller.getProviderCliUpdates());
  ipcMain.handle(IPC_CHANNELS.checkProviderCliUpdates, () => controller.checkProviderCliUpdates());
  ipcMain.handle(IPC_CHANNELS.runProviderCliUpdate, (_, providerType: unknown) => {
    if (!isProviderCliUpdateProviderType(providerType)) throw new Error("Invalid provider type.");
    return controller.runProviderCliUpdate(providerType);
  });
  ipcMain.handle(IPC_CHANNELS.getOwnedProcesses, (_, owner: unknown) => {
    if (!isOwnedProcessOwner(owner)) throw new Error("Invalid process owner.");
    return controller.getOwnedProcesses(owner);
  });
  ipcMain.handle(IPC_CHANNELS.manageOwnedProcesses, (_, input: unknown) => {
    if (!isManageOwnedProcessesInput(input)) throw new Error("Invalid process action.");
    return controller.manageOwnedProcesses(input);
  });
  ipcMain.handle(IPC_CHANNELS.getOwnedProcessOutput, (_, owner: unknown, processId: unknown, cursor: unknown) => {
    if (!isOwnedProcessOwner(owner) || typeof processId !== "string" || !processId) throw new Error("Invalid process.");
    if (cursor !== undefined && !isOwnedProcessOutputCursor(cursor)) throw new Error("Invalid output cursor.");
    return controller.getOwnedProcessOutput(owner, processId, cursor);
  });
  ipcMain.handle(IPC_CHANNELS.selectProject, (_, projectId: string) => controller.selectProject(projectId));
  ipcMain.handle(IPC_CHANNELS.reorderProjects, (_, projectIds: string[]) => controller.reorderProjects(projectIds));
  ipcMain.handle(IPC_CHANNELS.getProjectBranches, (_, projectId: string) => controller.getProjectBranches(projectId));
  ipcMain.handle(IPC_CHANNELS.getProjectCurrentBranch, (_, projectId: string) => controller.getProjectCurrentBranch(projectId));
  ipcMain.handle(IPC_CHANNELS.getProjectBranchOverview, (_, projectId: string) => controller.getProjectBranchOverview(projectId));
  ipcMain.handle(IPC_CHANNELS.checkProjectGitConversion, (_, projectId: string) => controller.checkProjectGitConversion(projectId));
  ipcMain.handle(IPC_CHANNELS.convertProjectToGit, (_, projectId: string) => controller.convertProjectToGit(projectId));
  ipcMain.handle(IPC_CHANNELS.updateProjectBaseBranch, (_, projectId: string, branchName: string) =>
    controller.updateProjectBaseBranch(projectId, branchName),
  );
  ipcMain.handle(IPC_CHANNELS.checkProjectFolderGitStatus, (_, repoPath: string) => controller.checkProjectFolderGitStatus(repoPath));
  ipcMain.handle(IPC_CHANNELS.checkoutProjectBranch, (_, projectId: string, branchName: string) =>
    controller.checkoutProjectBranch(projectId, branchName),
  );
  ipcMain.handle(IPC_CHANNELS.fetchProjectBranches, (_, projectId: string) => controller.fetchProjectBranches(projectId));
  ipcMain.handle(IPC_CHANNELS.createProjectBranch, (_, projectId: string, input) => controller.createProjectBranch(projectId, input));
  ipcMain.handle(IPC_CHANNELS.renameProjectBranch, (_, projectId: string, input) => controller.renameProjectBranch(projectId, input));
  ipcMain.handle(IPC_CHANNELS.getProjectBranchDeleteImpact, (_, projectId: string, input) =>
    controller.getProjectBranchDeleteImpact(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.deleteProjectBranch, (_, projectId: string, input) => controller.deleteProjectBranch(projectId, input));
  ipcMain.handle(IPC_CHANNELS.pullProjectBranch, (_, projectId: string, input) => controller.pullProjectBranch(projectId, input));
  ipcMain.handle(IPC_CHANNELS.pushProjectBranch, (_, projectId: string, input) => controller.pushProjectBranch(projectId, input));
  ipcMain.handle(IPC_CHANNELS.mergeProjectBranch, (_, projectId: string, input) => controller.mergeProjectBranch(projectId, input));
  ipcMain.handle(IPC_CHANNELS.rebaseProjectBranch, (_, projectId: string, input) => controller.rebaseProjectBranch(projectId, input));
  ipcMain.handle(IPC_CHANNELS.abortProjectGitOperation, (_, projectId: string) => controller.abortProjectGitOperation(projectId));
  ipcMain.handle(IPC_CHANNELS.deleteProjectRemoteBranch, (_, projectId: string, input) =>
    controller.deleteProjectRemoteBranch(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.refreshSnapshot, () => remoteOperations.invoke("refreshSnapshot", []));
  ipcMain.handle(IPC_CHANNELS.getAppPaths, () => controller.getAppPaths());
  ipcMain.handle(IPC_CHANNELS.getDetectedCodexInstallation, () => controller.getDetectedCodexInstallation());
  ipcMain.handle(IPC_CHANNELS.getDetectedClaudeInstallation, () => controller.getDetectedClaudeInstallation());
  ipcMain.handle(IPC_CHANNELS.getDetectedCursorInstallation, () => controller.getDetectedCursorInstallation());
  ipcMain.handle(IPC_CHANNELS.listIntegratedSkills, () => controller.listIntegratedSkills());
  ipcMain.handle(IPC_CHANNELS.importSkill, (_, input) => controller.importSkill(input));
  ipcMain.handle(IPC_CHANNELS.removeImportedSkill, (_, id: string) => controller.removeImportedSkill(id));
  ipcMain.handle(IPC_CHANNELS.getSessionSkills, (_, kind: "run" | "chat", id: string) => controller.getSessionSkills(kind, id));
  ipcMain.handle(IPC_CHANNELS.setSessionSkills, (_, kind: "run" | "chat", id: string, ids: string[] | null) => controller.setSessionSkills(kind, id, ids));
  ipcMain.handle(IPC_CHANNELS.getIntegratedSkillContent, (_, skillId: string) => controller.getIntegratedSkillContent(skillId));
  ipcMain.handle(IPC_CHANNELS.addProject, (_, input: ProjectInput) => controller.addProject(input));
  ipcMain.handle(IPC_CHANNELS.addProviderAccount, (_, input: ProviderAccountInput) => controller.addProviderAccount(input));
  ipcMain.handle(IPC_CHANNELS.addModel, (_, input: ModelInput) => controller.addModel(input));
  ipcMain.handle(IPC_CHANNELS.listAvailableProviderModels, (_, input: ListAvailableProviderModelsInput) =>
    controller.listAvailableProviderModels(input),
  );
  ipcMain.handle(IPC_CHANNELS.listComposerCommands, (_, input) => controller.listComposerCommands(input));
  ipcMain.handle(IPC_CHANNELS.activateRun, (_, runId: string) => controller.activateRun(runId));
  ipcMain.handle(IPC_CHANNELS.commitRun, (_, runId: string, message: string) => controller.commitRun(runId, message));
  ipcMain.handle(IPC_CHANNELS.suggestCommitMessage, (_, runId: string) => controller.suggestCommitMessage(runId));
  ipcMain.handle(IPC_CHANNELS.analyzeRunDiff, (_, runId: string, options) => controller.analyzeRunDiff(runId, options));
  ipcMain.handle(IPC_CHANNELS.startCouncil, async (_, runId: string) => {
    await criticalStartupReconciliation;
    return controller.startCouncil(runId);
  });
  ipcMain.handle(IPC_CHANNELS.getCouncilRounds, (_, runId: string) => controller.getCouncilRounds(runId));
  ipcMain.handle(IPC_CHANNELS.cancelCouncil, async (_, roundId: string) => {
    await criticalStartupReconciliation;
    return controller.cancelCouncil(roundId);
  });
  ipcMain.handle(IPC_CHANNELS.applyCouncilFindings, async (_, roundId: string, groupIds: string[]) => {
    await criticalStartupReconciliation;
    return controller.applyCouncilFindings(roundId, groupIds);
  });
  ipcMain.handle(IPC_CHANNELS.fetchProjectPrMrDiff, (_, projectId: string, input) => controller.fetchProjectPrMrDiff(projectId, input));
  ipcMain.handle(IPC_CHANNELS.analyzeProjectPrMrDiff, (_, projectId: string, input) =>
    controller.analyzeProjectPrMrDiff(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.getProjectForgeAuthStatus, (_, projectId: string) => controller.getProjectForgeAuthStatus(projectId));
  ipcMain.handle(IPC_CHANNELS.saveProjectForgeAuthToken, async (_, projectId: string, token: string) => {
    const result = await controller.saveProjectForgeAuthToken(projectId, token);
    await refreshProjectForgePrMonitors(controller);
    return result;
  });
  ipcMain.handle(IPC_CHANNELS.deleteProjectForgeAuthToken, async (_, projectId: string) => {
    const result = await controller.deleteProjectForgeAuthToken(projectId);
    await refreshProjectForgePrMonitors(controller);
    return result;
  });
  ipcMain.handle(IPC_CHANNELS.getProjectForgePrMonitorSettings, (_, projectId: string) =>
    controller.getProjectForgePrMonitorSettings(projectId),
  );
  ipcMain.handle(IPC_CHANNELS.saveProjectForgePrMonitorSettings, async (_, projectId: string, input) => {
    const result = await controller.saveProjectForgePrMonitorSettings(projectId, input);
    await refreshProjectForgePrMonitors(controller);
    return result;
  });
  ipcMain.handle(IPC_CHANNELS.listProjectForgeRequests, (_, projectId: string, input) =>
    controller.listProjectForgeRequests(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.getProjectForgeRequestDetails, (_, projectId: string, input) =>
    controller.getProjectForgeRequestDetails(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.getProjectCodeMap, (_, projectId: string) => controller.getProjectCodeMap(projectId));
  ipcMain.handle(IPC_CHANNELS.getProjectForgeRequestStatus, (_, projectId: string, input) =>
    controller.getProjectForgeRequestStatus(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.updateProjectForgeRequest, (_, projectId: string, input) =>
    controller.updateProjectForgeRequest(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.mergeProjectForgeRequest, (_, projectId: string, input) =>
    controller.mergeProjectForgeRequest(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.listProjectForgeIssues, (_, projectId: string, input) => controller.listProjectForgeIssues(projectId, input));
  ipcMain.handle(IPC_CHANNELS.getProjectForgeIssueDetails, (_, projectId: string, input) =>
    controller.getProjectForgeIssueDetails(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.getProjectForgeIssueMetadata, (_, projectId: string) => controller.getProjectForgeIssueMetadata(projectId));
  ipcMain.handle(IPC_CHANNELS.createProjectForgeIssue, (_, projectId: string, input) => controller.createProjectForgeIssue(projectId, input));
  ipcMain.handle(IPC_CHANNELS.updateProjectForgeIssue, (_, projectId: string, input) => controller.updateProjectForgeIssue(projectId, input));
  ipcMain.handle(IPC_CHANNELS.getProjectForgeIssueImage, (_, projectId: string, input) => controller.getProjectForgeIssueImage(projectId, input));
  ipcMain.handle(IPC_CHANNELS.getAttachmentBlob, (_, blobId: unknown) =>
    isAttachmentBlobId(blobId) ? controller.getAttachmentBlob(blobId) : null);
  ipcMain.handle(IPC_CHANNELS.getVisualReplyFrame, (_, runId: unknown, stepId: unknown) => {
    if (typeof runId !== "string" || typeof stepId !== "string") throw new Error("Invalid visual reply.");
    return controller.getVisualReplyFrame(runId, stepId);
  });
  ipcMain.handle(IPC_CHANNELS.getStepContent, (_, ...args: unknown[]) =>
    isStepContentArgs(args) ? controller.getStepContent(...args) : null);
  ipcMain.handle(IPC_CHANNELS.countContextTokens, (_, prompt: unknown, history: unknown) =>
    typeof prompt === "string" && typeof history === "string" ? controller.countContextTokens(prompt, history) : null);
  ipcMain.handle(IPC_CHANNELS.commentProjectForgeIssue, (_, projectId: string, input) => controller.commentProjectForgeIssue(projectId, input));
  ipcMain.handle(IPC_CHANNELS.assistProjectForgeIssue, (_, projectId: string, input) => controller.assistProjectForgeIssue(projectId, input));
  ipcMain.handle(IPC_CHANNELS.getRunForgeRequestDetails, (_, runId: string, options) =>
    controller.getRunForgeRequestDetails(runId, options));
  ipcMain.handle(IPC_CHANNELS.refreshRunForgeRequest, (_, runId: string, options) => controller.refreshRunForgeRequest(runId, options));
  ipcMain.handle(IPC_CHANNELS.getRunForgeRequestDiff, (_, runId: string) => controller.getRunForgeRequestDiff(runId));
  ipcMain.handle(IPC_CHANNELS.updateRunForgeRequest, (_, runId: string, input) => controller.updateRunForgeRequest(runId, input));
  ipcMain.handle(IPC_CHANNELS.mergeRunForgeRequest, (_, runId: string, input) => controller.mergeRunForgeRequest(runId, input));
  ipcMain.handle(IPC_CHANNELS.getRunPrWatchCandidates, (_, runId: string) => controller.getRunPrWatchCandidates(runId));
  ipcMain.handle(IPC_CHANNELS.setRunForgeLink, (_, runId: string, prUrl: string | null) => controller.setRunForgeLink(runId, prUrl));
  ipcMain.handle(IPC_CHANNELS.startPrWatch, (_, runId: string, input) => controller.startPrWatch(runId, input));
  ipcMain.handle(IPC_CHANNELS.stopPrWatch, (_, runId: string) => controller.stopPrWatch(runId));
  ipcMain.handle(IPC_CHANNELS.resumePrWatch, (_, runId: string) => controller.resumePrWatch(runId));
  ipcMain.handle(IPC_CHANNELS.getProjectPrWatchInstructions, (_, projectId: string) => controller.getProjectPrWatchInstructions(projectId));
  ipcMain.handle(IPC_CHANNELS.saveProjectPrWatchInstructions, (_, projectId: string, instructions: string) =>
    controller.saveProjectPrWatchInstructions(projectId, instructions));
  ipcMain.handle(IPC_CHANNELS.postProjectPrMrReview, (_, projectId: string, input) => controller.postProjectPrMrReview(projectId, input));
  ipcMain.handle(IPC_CHANNELS.submitProjectPrMrComments, (_, projectId: string, input) =>
    controller.submitProjectPrMrComments(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.replyProjectPrMrReviewThread, (_, projectId: string, input) =>
    controller.replyProjectPrMrReviewThread(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.resolveProjectPrMrReviewThread, (_, projectId: string, input) =>
    controller.resolveProjectPrMrReviewThread(projectId, input),
  );
  ipcMain.handle(IPC_CHANNELS.createProjectTask, (_, projectId: string, input) => controller.createProjectTask(projectId, input));
  ipcMain.handle(IPC_CHANNELS.getProjectTask, (_, taskId: string) => controller.getProjectTask(taskId));
  ipcMain.handle(IPC_CHANNELS.updateProjectTask, (_, taskId: string, input) => controller.updateProjectTask(taskId, input));
  ipcMain.handle(IPC_CHANNELS.deleteProjectTask, (_, taskId: string) => controller.deleteProjectTask(taskId));
  ipcMain.handle(IPC_CHANNELS.createProjectAutomation, (_, projectId: string, input) =>
    controller.createProjectAutomation(projectId, input));
  ipcMain.handle(IPC_CHANNELS.getProjectAutomation, (_, automationId: string) =>
    controller.getProjectAutomation(automationId));
  ipcMain.handle(IPC_CHANNELS.updateProjectAutomation, (_, automationId: string, input) =>
    controller.updateProjectAutomation(automationId, input));
  ipcMain.handle(IPC_CHANNELS.deleteProjectAutomation, (_, automationId: string) =>
    controller.deleteProjectAutomation(automationId));
  ipcMain.handle(IPC_CHANNELS.runProjectAutomationNow, (_, automationId: string) =>
    controller.runProjectAutomationNow(automationId));
  ipcMain.handle(IPC_CHANNELS.answerAutomationQuestion, (_, input: unknown) => {
    if (!isAnswerAutomationQuestionInput(input)) throw new Error("Invalid automation answer.");
    return controller.answerAutomationQuestion(input);
  });
  ipcMain.handle(IPC_CHANNELS.retryAutomationWorkflowRun, (_, workflowRunId: string) =>
    controller.retryAutomationWorkflowRun(workflowRunId));
  ipcMain.handle(IPC_CHANNELS.cancelAutomationWorkflowRun, (_, workflowRunId: string) =>
    controller.cancelAutomationWorkflowRun(workflowRunId));
  ipcMain.handle(IPC_CHANNELS.getStartupAutomationCatchUp, () => controller.getStartupAutomationCatchUp());
  ipcMain.handle(IPC_CHANNELS.resolveStartupAutomationCatchUp, (_, automationIds: string[]) =>
    controller.resolveStartupAutomationCatchUp(automationIds));
  ipcMain.handle(IPC_CHANNELS.runProjectLab, (_, input) => controller.runProjectLab(input));
  ipcMain.handle(IPC_CHANNELS.deleteProjectLabThread, (_, threadId: string) => controller.deleteProjectLabThread(threadId));
  ipcMain.handle(IPC_CHANNELS.createProjectLoop, (_, input) => controller.createProjectLoop(input));
  ipcMain.handle(IPC_CHANNELS.getProjectLoopDetail, (_, loopId: string) => controller.getProjectLoopDetail(loopId));
  ipcMain.handle(IPC_CHANNELS.getProjectLabThreadDetail, (_, threadId: string) => controller.getProjectLabThreadDetail(threadId));
  ipcMain.handle(IPC_CHANNELS.getProjectInsights, (_, projectId: string) => controller.getProjectInsights(projectId));
  ipcMain.handle(IPC_CHANNELS.cancelProjectLoop, (_, loopId: string) => controller.cancelProjectLoop(loopId));
  ipcMain.handle(IPC_CHANNELS.resumeProjectLoop, (_, loopId: string) => controller.resumeProjectLoop(loopId));
  ipcMain.handle(IPC_CHANNELS.deleteProjectLoop, (_, loopId: string) => controller.deleteProjectLoop(loopId));
  ipcMain.handle(IPC_CHANNELS.respondToProjectLoopUiReview, (_, reviewId: string, input) =>
    controller.respondToProjectLoopUiReview(reviewId, input),
  );
  ipcMain.handle(IPC_CHANNELS.getProjectLoopUiReviewImage, (_, reviewId: string) =>
    controller.getProjectLoopUiReviewImage(reviewId),
  );
  ipcMain.handle(IPC_CHANNELS.getProjectLoopAvailability, (_, projectId: string) =>
    controller.getProjectLoopAvailability(projectId),
  );
  ipcMain.handle(IPC_CHANNELS.generateProjectTaskRunPrompt, (_, input) => controller.generateProjectTaskRunPrompt(input));
  ipcMain.handle(IPC_CHANNELS.generateProjectInsight, (_, input) => controller.generateProjectInsight(input));
  ipcMain.handle(IPC_CHANNELS.queryProjectActivity, (_, input: ProjectActivityQueryInput) => controller.queryProjectActivity(input));
  ipcMain.handle(IPC_CHANNELS.createRun, (_, input: RunInput) => controller.createRun(input));
  ipcMain.handle(IPC_CHANNELS.continueRun, (_, input) => controller.continueRun(input));
  ipcMain.handle(
    IPC_CHANNELS.createRunPullRequest,
    (
      _,
      runId: string,
      targetBranch: string,
      title: string,
      sourceBranchName?: string,
      description?: string,
      commitMessage?: string,
    ) => controller.createRunPullRequest(runId, targetBranch, title, sourceBranchName, description, commitMessage),
  );
  ipcMain.handle(IPC_CHANNELS.suggestRunPullRequestDescription, (_, runId: string, targetBranch: string, title: string) =>
    controller.suggestRunPullRequestDescription(runId, targetBranch, title),
  );
  ipcMain.handle(IPC_CHANNELS.suggestRunPullRequestDraft, (_, runId: string, targetBranch: string) =>
    controller.suggestRunPullRequestDraft(runId, targetBranch),
  );
  ipcMain.handle(IPC_CHANNELS.createRunLocalBranch, (_, runId: string, branchName: string) =>
    controller.createRunLocalBranch(runId, branchName),
  );
  ipcMain.handle(IPC_CHANNELS.renameRunTitle, (_, id: string, title: string) => controller.renameRunTitle(id, title));
  ipcMain.handle(IPC_CHANNELS.regenerateRunTitle, (_, id: string) => controller.regenerateRunTitle(id));
  ipcMain.handle(IPC_CHANNELS.renameChatTitle, (_, id: string, title: string) => controller.renameChatTitle(id, title));
  ipcMain.handle(IPC_CHANNELS.regenerateChatTitle, (_, id: string) => controller.regenerateChatTitle(id));
  ipcMain.handle(IPC_CHANNELS.suggestRunBranchName, (_, runId: string) => controller.suggestRunBranchName(runId));
  ipcMain.handle(IPC_CHANNELS.followUpRun, (_, runId: string, prompt: string, options) => controller.followUpRun(runId, prompt, options));
  ipcMain.handle(IPC_CHANNELS.queueRunFollowUp, (_, runId: string, prompt: string, options, delivery) =>
    controller.queueRunFollowUp(runId, prompt, options, delivery));
  ipcMain.handle(IPC_CHANNELS.updateRunFollowUpQueue, (_, runId: string, action) => controller.updateRunFollowUpQueue(runId, action));
  ipcMain.handle(IPC_CHANNELS.publishRunBranch, (_, runId: string, branchName?: string) =>
    controller.publishRunBranch(runId, branchName),
  );
  ipcMain.handle(IPC_CHANNELS.releaseRun, (_, runId: string) => controller.releaseRun(runId));
  ipcMain.handle(
    IPC_CHANNELS.respondToShellApproval,
    (_, runId: string, requestId: string, decision, options) => controller.respondToShellApproval(runId, requestId, decision, options),
  );
  ipcMain.handle(IPC_CHANNELS.respondToRunUserInput, (_, runId: string, requestId: string, answers) =>
    controller.respondToRunUserInput(runId, requestId, answers),
  );
  ipcMain.handle(IPC_CHANNELS.respondToChatUserInput, (_, chatId: string, requestId: string, answers) =>
    controller.respondToChatUserInput(chatId, requestId, answers),
  );
  ipcMain.handle(IPC_CHANNELS.setProjectRevisionVerificationPolicy, (_, projectId: string, enabled: boolean) => controller.setProjectRevisionVerificationPolicy(projectId, enabled));
  ipcMain.handle(IPC_CHANNELS.getAppSettings, (_, keys: unknown) =>
    controller.getAppSettings(Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : []));
  ipcMain.handle(IPC_CHANNELS.setAppSetting, async (_, key: string, value: string) => {
    await controller.setAppSetting(key, value);
    refreshAppMenuIfNeeded(key);
    if (key === APP_SETTING_KEYS.remoteAccessEnabled || key === APP_SETTING_KEYS.remoteAccessTailscaleEnabled || key === APP_SETTING_KEYS.remoteAccessExposure) {
      await syncRemoteAccessServer();
    }
  });
  ipcMain.handle(IPC_CHANNELS.saveNetworkProxySettings, async (_, input: NetworkProxySettingsInput) =>
    controller.saveNetworkProxySettings(input),
  );
  ipcMain.handle(IPC_CHANNELS.deleteProject, async (_, projectId: string) => {
    await controller.deleteProject(projectId);
    await refreshProjectForgePrMonitors(controller);
  });
  ipcMain.handle(IPC_CHANNELS.deleteProviderAccount, (_, providerAccountId: string) =>
    controller.deleteProviderAccount(providerAccountId),
  );
  ipcMain.handle(IPC_CHANNELS.recheckProviderCapabilities, (_, providerAccountId: string) =>
    controller.recheckProviderCapabilities(providerAccountId),
  );
  ipcMain.handle(IPC_CHANNELS.listAcpRegistryAgents, () => controller.listAcpRegistryAgents());
  ipcMain.handle(IPC_CHANNELS.listLinkedHosts, () => controller.listLinkedHosts());
  ipcMain.handle(IPC_CHANNELS.saveLinkedHost, (_, input: LinkedHostInput) => controller.saveLinkedHost(input));
  ipcMain.handle(IPC_CHANNELS.removeLinkedHost, (_, hostId: string) => controller.removeLinkedHost(hostId));
  ipcMain.handle(IPC_CHANNELS.checkLinkedHost, (_, hostId: string) => controller.checkLinkedHost(hostId));
  ipcMain.handle(IPC_CHANNELS.listAcpAgentSessions, (_, providerAccountId: string, projectId: string) =>
    controller.listAcpAgentSessions(providerAccountId, projectId));
  ipcMain.handle(IPC_CHANNELS.importAcpAgentSession, (_, input: AcpAgentSessionImportInput) => controller.importAcpAgentSession(input));
  ipcMain.handle(IPC_CHANNELS.deleteRun, (_, runId: string) => controller.deleteRun(runId));
  ipcMain.handle(IPC_CHANNELS.getModelDeletionImpact, (_, modelId: string) => controller.getModelDeletionImpact(modelId));
  ipcMain.handle(IPC_CHANNELS.deleteModel, (_, modelId: string) => controller.deleteModel(modelId));
  ipcMain.handle(IPC_CHANNELS.getRunVerification, (_, runId: string) => controller.getRunVerification(runId));
  ipcMain.handle(IPC_CHANNELS.getDesignBackgroundImage, () => designTheme.getBackgroundImage());
  ipcMain.handle(IPC_CHANNELS.setDesignBackgroundImage, (_, image: unknown) =>
    designTheme.setBackgroundImage(image && typeof image === "object" ? image as { mimeType?: unknown; data?: unknown } : null));
  ipcMain.handle(IPC_CHANNELS.listRunWorkspaceLayouts, () => controller.listRunWorkspaceLayouts());
  ipcMain.handle(IPC_CHANNELS.setRunWorkspaceLayout, (_, runId: unknown, layout: unknown) => controller.setRunWorkspaceLayout(runId, layout));
  ipcMain.handle(IPC_CHANNELS.verifyRunRevision, (_, runId: string) => controller.verifyRunRevision(runId));
  ipcMain.handle(IPC_CHANNELS.cancelRunVerification, (_, runId: string) => controller.cancelRunVerification(runId));
  ipcMain.handle(IPC_CHANNELS.getRunDetail, (_, runId: string) => controller.getRunDetail(runId));
  ipcMain.handle(IPC_CHANNELS.getEarlierRunHistory, (_, runId: string, request: UserAnchoredHistoryPageRequest) =>
    controller.getEarlierRunHistory(runId, request));
  ipcMain.handle(IPC_CHANNELS.searchRunUserInput, (_, query: string) => controller.searchRunUserInput(query));
  ipcMain.handle(IPC_CHANNELS.getOrchestrationDetail, (_, coordinatorRunId: string) =>
    controller.getOrchestrationDetail(coordinatorRunId));
  ipcMain.handle(IPC_CHANNELS.getOrchestrationTaskDetail, (_, taskId: string) =>
    controller.getOrchestrationTaskDetail(taskId));
  ipcMain.handle(IPC_CHANNELS.getOrchestrationAdoptionPreview, (_, taskId: string) =>
    controller.getOrchestrationAdoptionPreview(taskId));
  ipcMain.handle(IPC_CHANNELS.getRunDeletionImpact, (_, runId: string) => controller.getRunDeletionImpact(runId));
  ipcMain.handle(IPC_CHANNELS.getDataRetentionCleanupImpact, (_, dayCount: number) =>
    controller.getDataRetentionCleanupImpact(dayCount));
  ipcMain.handle(IPC_CHANNELS.deleteDataRetentionCandidates, (_, dayCount: number, cutoffAt: string) =>
    controller.deleteDataRetentionCandidates(dayCount, cutoffAt));
  ipcMain.handle(IPC_CHANNELS.pauseOrchestration, (_, coordinatorRunId: string) =>
    controller.pauseOrchestration(coordinatorRunId));
  ipcMain.handle(IPC_CHANNELS.resumeOrchestration, (_, coordinatorRunId: string) =>
    controller.resumeOrchestration(coordinatorRunId));
  ipcMain.handle(IPC_CHANNELS.cancelOrchestration, (_, coordinatorRunId: string) =>
    controller.cancelOrchestration(coordinatorRunId));
  ipcMain.handle(IPC_CHANNELS.finishOrchestration, (_, coordinatorRunId: string) =>
    controller.finishOrchestration(coordinatorRunId));
  ipcMain.handle(IPC_CHANNELS.sendOrchestrationTaskMessage, (_, input) =>
    controller.sendOrchestrationTaskMessage(input));
  ipcMain.handle(IPC_CHANNELS.retryOrchestrationTask, (_, taskId: string) =>
    controller.retryOrchestrationTask(taskId));
  ipcMain.handle(IPC_CHANNELS.decideOrchestrationAdoption, async (_, input) => {
    await waitForOrchestrationStartupReconciliation();
    return controller.decideOrchestrationAdoption(input);
  });
  ipcMain.handle(IPC_CHANNELS.refreshOrchestrationTeam, (_, coordinatorRunId: string) =>
    controller.refreshOrchestrationTeam(coordinatorRunId));
  ipcMain.handle(IPC_CHANNELS.addRunNote, (_, runId: string, input) => controller.addRunNote(runId, input));
  ipcMain.handle(IPC_CHANNELS.updateRunNote, (_, noteId: string, input) => controller.updateRunNote(noteId, input));
  ipcMain.handle(IPC_CHANNELS.deleteRunNote, (_, noteId: string) => controller.deleteRunNote(noteId));
  ipcMain.handle(IPC_CHANNELS.setRunListVisibility, (_, runId: string, visibility) => controller.setRunListVisibility(runId, visibility));
  ipcMain.handle(IPC_CHANNELS.createRunSection, (_, name: string, color?: string) => controller.createRunSection(name, color));
  ipcMain.handle(IPC_CHANNELS.setRunSectionColor, (_, id: string, color: string) => controller.setRunSectionColor(id, color));
  ipcMain.handle(IPC_CHANNELS.renameRunSection, (_, id: string, name: string) => controller.renameRunSection(id, name));
  ipcMain.handle(IPC_CHANNELS.deleteRunSection, (_, id: string) => controller.deleteRunSection(id));
  ipcMain.handle(IPC_CHANNELS.reorderRunSections, (_, ids: string[]) => controller.reorderRunSections(ids));
  ipcMain.handle(IPC_CHANNELS.updateRunOrganization, (_, id: string, input: UpdateRunOrganizationInput) => controller.updateRunOrganization(id, input));
  ipcMain.handle(IPC_CHANNELS.getRunWorkspaceFile, (_, input) => controller.getRunWorkspaceFile(input));
  ipcMain.handle(IPC_CHANNELS.getRunWorktreeDiff, (_, runId: string) => controller.getRunWorktreeDiff(runId));
  ipcMain.handle(IPC_CHANNELS.getRunWorktreeDiffSummary, (_, runId: string) => controller.getRunWorktreeDiffSummary(runId));
  ipcMain.handle(IPC_CHANNELS.resumeRunFromCheckpoint, (_, runId: string) => controller.resumeRunFromCheckpoint(runId));
  ipcMain.handle(IPC_CHANNELS.recoverInterruptedRun, (_, runId: string) => controller.recoverInterruptedRun(runId));
  ipcMain.handle(IPC_CHANNELS.rewindRun, (_, input: Parameters<AppController["rewindRun"]>[0]) => controller.rewindRun(input));
  ipcMain.handle(IPC_CHANNELS.forkRun, (_, input: Parameters<AppController["forkRun"]>[0]) => controller.forkRun(input));
  ipcMain.handle(IPC_CHANNELS.getRunRewindHistory, (_, runId: string) => controller.getRunRewindHistory(runId));
  ipcMain.handle(IPC_CHANNELS.undoRunToLastPrompt, (_, runId: string) => controller.undoRunToLastPrompt(runId));
  ipcMain.handle(IPC_CHANNELS.getRunPublishOptions, (_, runId: string) => controller.getRunPublishOptions(runId));
  ipcMain.handle(IPC_CHANNELS.cancelRunShell, (_, runId: string, toolCallId: string) => controller.cancelRunShell(runId, toolCallId));
  ipcMain.handle(IPC_CHANNELS.cancelRun, (_, runId: string) => controller.cancelRun(runId));
  ipcMain.handle(IPC_CHANNELS.pickProjectDirectory, () => controller.pickProjectDirectory());
  ipcMain.handle(IPC_CHANNELS.openPathInFileManager, (_, path: string) => controller.openPathInFileManager(path));
  // Links to this app (e.g. printed in a terminal) navigate in place instead of round-tripping through the OS.
  ipcMain.handle(IPC_CHANNELS.openExternalUrl, (_, url: string) =>
    typeof url === "string" && deepLinks.handleUrl(url) ? { ok: true } : desktopPlatform.openExternalUrl(url));
  ipcMain.handle(IPC_CHANNELS.ensureRunBrowser, (_, input) => hostBrowser.ensure(input));
  ipcMain.handle(IPC_CHANNELS.getRunBrowserPreview, (_, runId: string, knownCapturedAt?: number) => hostBrowser.getPreview(runId, typeof knownCapturedAt === "number" ? knownCapturedAt : undefined));
  ipcMain.handle(IPC_CHANNELS.navigateRunBrowser, (_, input) => hostBrowser.navigate(input));
  ipcMain.handle(IPC_CHANNELS.runBrowserAction, (_, input) => hostBrowser.action(input));
  ipcMain.handle(IPC_CHANNELS.setRunBrowserViewport, (_, input) => hostBrowser.setViewport(input));
  ipcMain.handle(IPC_CHANNELS.setRunBrowserDesktopSurface, (_, input) => hostBrowser.setDesktopSurface(input));
  ipcMain.handle(IPC_CHANNELS.getRunBrowserElementCapture, (_, input) => hostBrowser.getElementCapture(input));
  ipcMain.handle(IPC_CHANNELS.sendRunBrowserInput, (_, input) => hostBrowser.sendInput(input));
  ipcMain.handle(IPC_CHANNELS.reportRendererLog, async (_, payload: RendererLogPayload) => {
    const metadata = {
      source: payload.source,
      stack: payload.stack,
      ...(payload.metadata ? { rendererMetadata: payload.metadata } : {}),
    };
    if (payload.level === "warn") {
      logWarn(payload.message, metadata);
      return;
    }
    logError(payload.message, metadata);
  });
  ipcMain.handle(IPC_CHANNELS.pickIdeExecutable, () => controller.pickIdeExecutable());
  ipcMain.handle(IPC_CHANNELS.getDetectedIdePaths, () => controller.getDetectedIdePaths());
  ipcMain.handle(IPC_CHANNELS.openRunWorktreeInIde, (_, runId: string, ideKind: unknown) =>
    controller.openRunWorktreeInIde(runId, parseSupportedIdeKind(ideKind)),
  );
  ipcMain.handle(IPC_CHANNELS.openFolderInIde, (_, folderPath: string, ideKind: unknown) =>
    controller.openFolderInIde(folderPath, parseSupportedIdeKind(ideKind)),
  );
  ipcMain.handle(IPC_CHANNELS.addBookmark, (_, runId: string) => controller.addBookmark(runId));
  ipcMain.handle(IPC_CHANNELS.removeBookmark, (_, runId: string) => controller.removeBookmark(runId));
  ipcMain.handle(IPC_CHANNELS.removeBookmarkById, (_, bookmarkId: string) => controller.removeBookmarkById(bookmarkId));
  ipcMain.handle(IPC_CHANNELS.isBookmarked, (_, runId: string) => controller.isBookmarked(runId));
  ipcMain.handle(IPC_CHANNELS.getBookmarksWithSteps, () => controller.getBookmarksWithSteps());
  ipcMain.handle(IPC_CHANNELS.addChatBookmark, (_, chatId: string) => controller.addChatBookmark(chatId));
  ipcMain.handle(IPC_CHANNELS.removeChatBookmark, (_, chatId: string) => controller.removeChatBookmark(chatId));
  ipcMain.handle(IPC_CHANNELS.removeChatBookmarkById, (_, bookmarkId: string) =>
    controller.removeChatBookmarkById(bookmarkId),
  );
  ipcMain.handle(IPC_CHANNELS.isChatBookmarked, (_, chatId: string) => controller.isChatBookmarked(chatId));
  ipcMain.handle(IPC_CHANNELS.getChatBookmarksWithSteps, () => controller.getChatBookmarksWithSteps());
  ipcMain.handle(IPC_CHANNELS.listBookmarkEntries, () => controller.listBookmarkEntries());
  ipcMain.handle(IPC_CHANNELS.getBookmarkWithSteps, (_, bookmarkId: string) => controller.getBookmarkWithSteps(bookmarkId));
  ipcMain.handle(IPC_CHANNELS.searchBookmarks, (_, query: string) => controller.searchBookmarks(query));
  ipcMain.handle(IPC_CHANNELS.exportDataBackup, async (_, input: DataBackupExportInput) => {
    const password = typeof input?.password === "string" ? input.password : "";
    const date = new Date().toISOString().slice(0, 10);
    const options = {
      title: "Export BuildWarden data",
      defaultPath: `buildwarden-backup-${date}.bwarden`,
      filters: [
        { name: "BuildWarden backup", extensions: ["bwarden"] },
        { name: "All files", extensions: ["*"] },
      ],
      properties: ["createDirectory", "showOverwriteConfirmation"] as Array<"createDirectory" | "showOverwriteConfirmation">,
    };
    const result = mainWindow
      ? await dialog.showSaveDialog(mainWindow, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { canceled: true };
    return dataBackupService.exportTo(result.filePath, password);
  });
  ipcMain.handle(IPC_CHANNELS.selectDataBackupForImport, async () => {
    const options = {
      title: "Import BuildWarden data",
      properties: ["openFile"] as Array<"openFile">,
      filters: [
        { name: "BuildWarden backup", extensions: ["bwarden"] },
        { name: "All files", extensions: ["*"] },
      ],
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    const filePath = result.canceled ? undefined : result.filePaths[0];
    return filePath ? dataBackupService.inspect(filePath) : null;
  });
  ipcMain.handle(IPC_CHANNELS.importDataBackup, async (_, input: DataBackupImportInput) => {
    const filePath = typeof input?.filePath === "string" ? input.filePath : "";
    const password = typeof input?.password === "string" ? input.password : "";
    if (!filePath) throw new Error("Select a BuildWarden backup to import.");
    const staged = await dataBackupService.stageImport(filePath, password, {
      skipWelcome: input?.skipWelcome === true,
    });
    await writePendingDataRestore(pendingRestoreMarkerPath, staged.stagingDirectory);
    restartApp();
  });
  ipcMain.handle(IPC_CHANNELS.resetDatabase, async () => {
    await controller.resetDatabase();
    restartApp();
  });
  ipcMain.handle(IPC_CHANNELS.getDatabaseStorageInfo, () => controller.getDatabaseStorageInfo());
  ipcMain.handle(IPC_CHANNELS.compactDatabase, () => controller.compactDatabase());
  ipcMain.handle(IPC_CHANNELS.createChat, (_, input: ChatInput) => controller.createChat(input));
  ipcMain.handle(IPC_CHANNELS.createRunChat, (_, runId: string, input: RunChatInput) =>
    controller.createRunChat(runId, input),
  );
  ipcMain.handle(IPC_CHANNELS.getRunChat, (_, runId: string) => controller.getRunChat(runId));
  ipcMain.handle(IPC_CHANNELS.getChatDetail, (_, chatId: string) => controller.getChatDetail(chatId));
  ipcMain.handle(IPC_CHANNELS.getEarlierChatHistory, (_, chatId: string, request: UserAnchoredHistoryPageRequest) =>
    controller.getEarlierChatHistory(chatId, request));
  ipcMain.handle(IPC_CHANNELS.followUpChat, (_, chatId: string, prompt: string, options) =>
    controller.followUpChat(chatId, prompt, options),
  );
  ipcMain.handle(IPC_CHANNELS.queueChatFollowUp, (_, chatId: string, prompt: string, options, delivery) =>
    controller.queueChatFollowUp(chatId, prompt, options, delivery));
  ipcMain.handle(IPC_CHANNELS.updateChatFollowUpQueue, (_, chatId: string, action) => controller.updateChatFollowUpQueue(chatId, action));
  ipcMain.handle(IPC_CHANNELS.listChats, () => controller.listChats());
  ipcMain.handle(IPC_CHANNELS.listChatsWithSteps, () => controller.listChatsWithSteps());
  ipcMain.handle(IPC_CHANNELS.searchChats, (_, query: string) => controller.searchChats(query));
  ipcMain.handle(IPC_CHANNELS.deleteChat, (_, chatId: string) => controller.deleteChat(chatId));
  ipcMain.handle(IPC_CHANNELS.cancelChat, (_, chatId: string) => controller.cancelChat(chatId));
  ipcMain.handle(IPC_CHANNELS.showAppMenu, (_, section: AppMenuSection, x: number, y: number) => {
    desktopPlatform.popupApplicationMenu(
      {
        logDirPath,
        designSchemeId: currentDesignScheme.id,
        designSchemes: designSchemesForMenu(currentDesignScheme),
        onCommand: (command) => hostEvents.publish("appMenuCommand", command),
        onDesignSchemeChange: (schemeId) => void applySelectedDesignScheme(schemeId),
      },
      section,
      x,
      y,
    );
  });

  registerHostEventIpc(hostEvents, () => mainWindow, {
    ipcMain,
    // The decoder holds the text clients were sent, which is a preview for large tool output.
    resolveStepContent: (kind, stepId) => controller.getStepPreviewContent(kind, stepId),
  });
  ipcMain.handle(IPC_CHANNELS.getTerminalSettings, () => controller.getTerminalSettings());
  registerRunTerminalIpc(hostTerminal, desktopPlatform, async (input) => {
    const runId = terminalRunId(input);
    if (!runId) throw new Error("Invalid terminal owner.");
    const detail = await controller.getRunDetail(runId);
    return { ...input, runId, cwd: detail.workspacePath ?? "" };
  });
  const controlServer = headless
    ? new HostControlServer({
        socketPath: controlSocketPath(userDataPath),
        handlers: createHostControlHandlers({
          info: {
            version: app.getVersion(),
            pid: process.pid,
            invocationId: process.env.INVOCATION_ID ?? null,
            startedAt: new Date(bootStartedAt).toISOString(),
            dataDir: userDataPath,
            logDir: logDirPath,
            secretStorage: secretStore.describeProtection(),
          },
          db,
          controller,
          remote: {
            getStatus: getRemoteAccessStatus,
            applyExposure: syncRemoteAccessServer,
            createPairing: createRemoteAccessPairing,
            createAgentToken: createRemoteAccessAgentToken,
            revokeSession: async (sessionId) => (await ensureRemoteAuthService()).revokeSession(sessionId),
          },
          backup: {
            exportTo: (filePath, password) => dataBackupService.exportTo(filePath, password),
            restoreFrom: async (filePath, password) => {
              const staged = await dataBackupService.stageImport(filePath, password);
              await writePendingDataRestore(pendingRestoreMarkerPath, staged.stagingDirectory);
              return { createdAt: staged.createdAt };
            },
          },
          onStop: () => quitWith(0),
          onRestart: restartApp,
          setup: {
            dataDir: userDataPath,
            db,
            controller,
            // Connected clients reload the whole snapshot on this event.
            onDataChanged: () => hostEvents.publish("runOrganization", { changedAt: new Date().toISOString() }),
            onForgeSettingsChanged: () => refreshProjectForgePrMonitors(controller),
          },
        }),
        onError: (error) => logError("The terminal command socket failed.", { error }),
      })
    : null;
  app.on("before-quit", (event) => {
    if (appShutdownComplete) return;
    event.preventDefault();
    if (appShutdownStarted) return;
    appShutdownStarted = true;

    const runShutdownStep = async (label: string, step: () => Promise<unknown> | void, timeoutMs = 5_000) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(step),
          new Promise<void>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)), timeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch (error) {
        logWarn(`${label} did not finish cleanly during shutdown.`, { error });
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    void (async () => {
      try {
        const agentShutdown = Promise.resolve().then(() => controller.stopAgentWorkers());
        await runShutdownStep("Remote access synchronization", () => remoteAccessSync);
        await runShutdownStep("Terminal control server", () => controlServer?.stop());
        await runShutdownStep("Provider CLI update checks", () => controller.stopProviderCliUpdateChecks());
        await runShutdownStep("Run forge discovery", () => controller.stopRunForgeDiscovery());
        await runShutdownStep("Revision verifications", () => controller.stopRevisionVerifications());
        await runShutdownStep("Agent workers", () => agentShutdown, 20_000);
        await runShutdownStep("Worktree diff worker", () => disposeWorktreeDiffWorker());
        await runShutdownStep("Context tokenizer worker", () => disposeContextTokenizerWorker());
        if (remoteAccessServer) {
          const serverToStop = remoteAccessServer;
          remoteAccessServer = null;
          await runShutdownStep("Remote access server", () => serverToStop.stop());
        }
        await runShutdownStep("Host terminals", () => hostTerminal.disposeAll());
        await runShutdownStep("Host browser views", () => {
          hostBrowser.disposeAll();
          activeHostBrowser = null;
        });
        for (const state of projectForgeMonitorStates.values()) {
          clearInterval(state.timer);
        }
        projectForgeMonitorStates.clear();
        try {
          db.flushToDiskSync();
        } catch (error) {
          logError("Failed to flush database during shutdown.", { error });
        }
        await runShutdownStep("Application logger", () => flushAppLogger());
      } finally {
        appShutdownComplete = true;
        app.quit();
      }
    })();
  });

  hostEvents.subscribe("run", (event) => {
    if (event.metadata?.shellApprovalRequest === true) {
      desktopPlatform.showShellApprovalNotification(event);
    }
    if (event.metadata?.userInputRequest === true && event.metadata.requestStatus === "opened") {
      desktopPlatform.showRunUserInputNotification(event);
    }
  });

  hostEvents.subscribe("automationStarted", (payload) => {
    desktopPlatform.showAutomationStartedNotification(payload);
  });

  markHandlersReady();
  logInfo("Startup timing.", {
    windowCreatedAfterMs: windowCreatedAt - bootStartedAt,
    dbReadyAfterMs: dbReadyAt - bootStartedAt,
    handlersReadyAfterMs: Date.now() - bootStartedAt,
    processUptimeMs: Math.round(process.uptime() * 1000),
  });
  if (!headless) {
    // Null when the window did not get that far before the startup work went ahead without it.
    void afterFirstContent.then(() => logInfo("First content timing.", { firstPaintAfterMs, firstSnapshotServedAfterMs }));
  }
  if (headless && controlServer) {
    await syncRemoteAccessServer();
    await controlServer.start();
    logInfo("BuildWarden is ready. Pair a browser or phone with: buildwarden pair", { url: getLoopbackUrl() });
  } else void afterFirstContent.then(syncRemoteAccessServer).catch((error) => {
    // Remote access is optional and Tailscale CLI operations can take longer
    // than the renderer's early IPC retry window. Keep desktop startup usable
    // while remote access initializes in the background.
    logWarn("Remote access startup synchronization failed; standalone Electron mode remains available.", { error });
  });
  if (headless) {
    await refreshProjectForgePrMonitors(controller);
  } else {
    void afterFirstContent.then(() => refreshProjectForgePrMonitors(controller)).catch((error) => {
      logWarn("Could not start the pull request monitors at startup.", { error });
    });
  }
};

const createMainWindow = (scheme: DesignScheme, beforeRendererLoad?: () => Promise<void>): void => {
  const colors = getWindowThemeColors(scheme);
  const iconPath = getAppIconPath();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1160,
    minHeight: 760,
    backgroundColor: colors.backgroundColor,
    autoHideMenuBar: USE_CUSTOM_WINDOWS_TITLEBAR,
    titleBarStyle: USE_CUSTOM_WINDOWS_TITLEBAR ? "hidden" : undefined,
    titleBarOverlay: USE_CUSTOM_WINDOWS_TITLEBAR ? colors.titleBarOverlay : undefined,
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(mainDir, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.on("closed", () => {
    logInfo("Main window closed.");
    activeHostBrowser?.detachDesktopSurfaces();
    mainWindow = null;
    // The hidden browser compositor is not an application window. It must not
    // keep a closed Windows/Linux app alive or bypass normal shutdown cleanup.
    if (process.platform !== "darwin") app.quit();
  });
  mainWindow.on("focus", () => activeHostBrowser?.setDesktopWindowVisible(true));
  mainWindow.on("show", () => activeHostBrowser?.setDesktopWindowVisible(true));
  mainWindow.on("restore", () => activeHostBrowser?.setDesktopWindowVisible(true));
  mainWindow.on("blur", () => activeHostBrowser?.setDesktopWindowVisible(false));
  mainWindow.on("hide", () => activeHostBrowser?.setDesktopWindowVisible(false));
  mainWindow.on("minimize", () => activeHostBrowser?.setDesktopWindowVisible(false));

  if (USE_CUSTOM_WINDOWS_TITLEBAR) {
    mainWindow.setMenuBarVisibility(false);
  }

  // A window opened from here would inherit the preload bridge, so the app never opens one: links go
  // to the deep-link handler or the system browser instead. The main frame stays on the app page.
  const routeAwayFromApp = (url: string, source: string): void => {
    const target = routeLeavingNavigation(url, {
      handleDeepLink: (link) => deepLinks.handleUrl(link),
      isSafeExternalUrl,
      openExternal: (link) => void desktopPlatform.openExternalUrl(link),
    });
    if (target === "external") logInfo(`Opening safe external URL from ${source}.`, { url });
    if (target === "blocked") logWarn(`Blocked ${source}.`, { url: url.slice(0, 200) });
  };
  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isAppNavigationUrl(details.url)) {
      logWarn("Blocked a new app window opened from the renderer.", { url: details.url.slice(0, 200) });
    } else {
      routeAwayFromApp(details.url, "renderer window open request");
    }
    return { action: "deny" };
  });
  const keepMainFrameOnApp = (event: { url: string; preventDefault: () => void }): void => {
    if (isAppNavigationUrl(event.url)) return;
    event.preventDefault();
    routeAwayFromApp(event.url, "main window navigation");
  };
  mainWindow.webContents.on("will-navigate", keepMainFrameOnApp);
  mainWindow.webContents.on("will-redirect", keepMainFrameOnApp);

  // Visual reply pages may not navigate their own frame to a host: that would send what they show.
  mainWindow.webContents.on("will-frame-navigate", (details) => {
    if (details.isMainFrame || isAllowedEmbeddedFrameUrl(details.url)) return;
    details.preventDefault();
    logWarn("Blocked navigation inside an embedded frame.", { url: details.url.slice(0, 200) });
  });

  const window = mainWindow;
  const loadRenderer = (): Promise<void> => window.loadURL(process.env.ELECTRON_RENDERER_URL || RENDERER_INDEX_URL);
  const crashRecovery = createRendererCrashRecovery({
    reload: () => {
      if (window.isDestroyed()) return;
      loadRenderer().catch((error: unknown) => logError("Could not reload the renderer after a crash.", { error }));
    },
    askAfterRepeatedCrash: async () => {
      if (window.isDestroyed()) return "reload";
      const { response } = await dialog.showMessageBox(window, {
        type: "error",
        title: "BuildWarden",
        message: "The BuildWarden window keeps crashing",
        detail: "Your runs and chats keep working in the background. Quitting stops them. The log has the details.",
        buttons: ["Reload", "Quit"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return response === 1 ? "quit" : "reload";
    },
    quit: () => app.quit(),
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    activeHostBrowser?.detachDesktopSurfaces();
    logError("Renderer process exited unexpectedly.", {
      reason: details.reason,
      exitCode: details.exitCode,
    });
    // Electron finishes handling the lost page first; a load started inside this event can be dropped.
    setImmediate(() => {
      crashRecovery.onRendererGone(details.reason).catch((error: unknown) =>
        logError("Could not recover from a renderer crash.", { error }));
    });
  });
  window.on("unresponsive", () => logWarn("The window stopped responding."));
  window.on("responsive", () => logInfo("The window responds again."));

  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    logError("Renderer failed to load content.", {
      errorCode,
      errorDescription,
      validatedUrl,
      isMainFrame,
    });
  });

  // A page load starts at the stored zoom of its origin; bring it to the theme's interface size.
  mainWindow.webContents.on("did-finish-load", () => applyWindowTheme(currentDesignScheme));

  if (process.env.ELECTRON_RENDERER_URL) {
    void loadRenderer();
  } else {
    // The window paints its background meanwhile; the renderer loads once its storage is in place.
    void Promise.resolve()
      .then(beforeRendererLoad)
      .catch((error: unknown) => logWarn("Renderer storage migration failed.", { error }))
      .then(() => (window.isDestroyed() ? undefined : loadRenderer()))
      .catch((error: unknown) => logError("Could not load the renderer.", { error }));
  }
};

let rendererProtocolRegistered = false;
/** Serves the packaged renderer on its own scheme, so Chromium keeps a V8 code cache for it. */
const registerRendererProtocol = (): void => {
  if (rendererProtocolRegistered || process.env.ELECTRON_RENDERER_URL) return;
  protocol.handle(RENDERER_SCHEME, createRendererRequestHandler(join(mainDir, "../renderer")));
  rendererProtocolRegistered = true;
};

const migrateRendererStorage = (): Promise<void> => migrateFileOriginRendererStorage({
  userDataPath: app.getPath("userData"),
  createWindow: () => new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  }),
  log: (message, metadata) => logInfo(message, metadata),
  warn: (message, metadata) => logWarn(message, metadata),
});

app.whenReady().then(async () => {
  try {
    if (process.platform === "win32") {
      app.setAppUserModelId("com.buildwarden.desktop");
    }
    const iconPath = getAppIconPath();
    if (iconPath && process.platform === "darwin" && app.dock) {
      app.dock.setIcon(iconPath);
    }
    try {
      if (!headless && !registerDeepLinkProtocol(app, deepLinks.scheme)) {
        logWarn("Could not register the deep link handler; links will not open BuildWarden.", { scheme: deepLinks.scheme });
      }
    } catch (error) {
      logWarn("Deep link handler registration failed.", { scheme: deepLinks.scheme, error });
    }
    await bootstrap();
  } catch (err) {
    if (!getAppLogDirPath()) {
      try {
        initializeAppLogger(app.getPath("logs"));
      } catch {
        // Best-effort fallback before showing the startup error dialog.
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    logError("Failed to start BuildWarden.", { error: err });
    const flushStartupLogger = async (timeoutMs = 5_000): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          flushAppLogger(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch {
        // Best-effort flush before exiting on startup failure.
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    if (headless) {
      await flushStartupLogger();
      quitWith(1);
      return;
    }
    await desktopPlatform.showErrorDialog("Startup Error", "Failed to start BuildWarden", [message, stack].filter(Boolean).join("\n\n"));
    await flushStartupLogger();
    app.quit();
    return;
  }

  app.on("activate", () => {
    if (!headless && (!mainWindow || mainWindow.isDestroyed())) {
      logInfo("Recreating main window after activate.");
      createMainWindow(currentDesignScheme);
    }
  });
});

const mainProcessErrors = createMainProcessErrorHandlers({
  logError,
  publishWarning: (warning) => hostEvents.publish("warning", warning),
  showFatalError: (title, message, detail) =>
    app.whenReady().then(() => desktopPlatform.showErrorDialog(title, message, detail)),
  quit: () => quitWith(headless ? 1 : 0),
});
process.on("uncaughtException", (error) => mainProcessErrors.onUncaughtException(error));
process.on("unhandledRejection", (reason) => mainProcessErrors.onUnhandledRejection(reason));

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !headless) {
    logInfo("All windows closed; quitting application.");
    app.quit();
  }
});

// The link this process was launched with: in argv on Windows/Linux, or an `open-url` event that
// macOS fired while bootstrap.ts was importing this module. It runs last because the app may
// already be ready here and the handler can reach declarations further up, such as createMainWindow.
for (const url of takeEarlyOpenUrls(app)) {
  if (!deepLinks.handleUrl(url)) logWarn("Ignored an unrecognized link.", { scheme: url.split(":", 1)[0] });
}
deepLinks.handleArgv(process.argv);
