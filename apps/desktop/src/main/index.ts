import { configureMcpStdioRelay } from "@buildwarden/agent-runtime";
import { startAttachmentStorageMaintenance } from "./attachment-storage-maintenance";
import { existsSync } from "node:fs";
import { WindowThemeCache } from "./window-theme-cache";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, protocol } from "electron";
import { ActiveWorkPower } from "./active-work-power";
import { getDefaultDatabasePath, BuildWardenDatabase } from "@buildwarden/db";
import { disposeContextTokenizerWorker } from "./context-tokenizer-worker-client";
import { disposeWorktreeDiffWorker } from "./run-worktree-diff-worker";
import type { RemoteAccessServer, RemoteAuthService } from "@buildwarden/remote-server";
import {
  APP_SETTING_KEYS,
  DESIGN_SCHEME_PRESETS,
  IPC_CHANNELS,
  isAnswerAutomationQuestionInput,
  isAttachmentBlobId,
  isManageOwnedProcessesInput,
  isOwnedProcessOutputCursor,
  isOwnedProcessOwner,
  isProviderCliUpdateProviderType,
  type UpdateRunOrganizationInput,
  getDefaultDesignScheme,
  parseSupportedIdeKind,
  parseRemoteAccessEnabledSetting,
  parseRemoteAccessExposure,
  parseRemoteAccessPortSetting,
  parseRemoteAccessWebOriginsSetting,
  remoteAccessAlternativePorts,
  normalizeRemoteAccessWebOrigin,
  parseDesignScheme,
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
import { HostTerminalService, terminalRunId } from "./host-terminal-service";
import type { TailscaleServeService } from "./tailscale-serve-service";
import { HostDirectoryService } from "./host-directory-service";
import { HostBrowserService } from "./host-browser-service";
import { DeepLinkHandler, deepLinkSchemeFor, registerDeepLinkProtocol } from "./deep-link-handler";
import { takeEarlyOpenUrls } from "./early-open-url";
import { controlSocketPath } from "./headless/control-protocol";
import type { HostControlServer } from "./headless/control-server";
import { HeadlessPlatformServices } from "./headless/headless-platform";
import { currentLaunch, HOST_CHILD_ENV, isHeadlessHost } from "./headless/launch";
import { RESTART_EXIT_CODE, SUPERVISED_ENV } from "./headless/systemd-unit";
import { SecretKeyFile } from "./secret-key-file";
import { createRendererCrashRecovery } from "./renderer-crash-recovery";
import { createRendererRequestHandler, RENDERER_INDEX_URL, RENDERER_SCHEME } from "./renderer-protocol";
import { prepareRendererStorageMigration } from "./renderer-storage-migration";
import { flushCompileCacheSafely } from "./compile-cache";
import type { DataBackupService } from "./data-backup-service";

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

const ensureLogsPathConfigured = (): void => {
  try {
    app.setAppLogsPath();
  } catch (error) {
    console.error("[buildwarden:error] Failed to set Electron logs path", error);
  }
};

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

const designSchemesForMenu = (activeScheme: DesignScheme): readonly DesignScheme[] =>
  DESIGN_SCHEME_PRESETS.some((scheme) => scheme.id === activeScheme.id)
    ? DESIGN_SCHEME_PRESETS
    : [...DESIGN_SCHEME_PRESETS, activeScheme];

const bootstrap = async (): Promise<void> => {
  const bootStartedAt = Date.now();
  const userDataPath = app.getPath("userData");
  const isDevelopmentDataMode = !app.isPackaged;
  const dataDirPath = join(userDataPath, "data");
  const databaseFileName = isDevelopmentDataMode ? DEV_DB_FILE_NAME : PROD_DB_FILE_NAME;
  const secretsFileName = isDevelopmentDataMode ? DEV_SECRETS_FILE_NAME : PROD_SECRETS_FILE_NAME;
  const pendingRestoreMarkerPath = join(userDataPath, "pending-data-restore.json");

  if (existsSync(pendingRestoreMarkerPath)) {
    ensureLogsPathConfigured();
    initializeAppLogger(app.getPath("logs"));
    try {
      const { applyPendingDataRestore } = await import("./data-backup-service");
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
  }

  // Show the window and start loading the renderer immediately; the database
  // and controller initialize in parallel. The preload bridge retries briefly
  // when an IPC handler has not been registered yet.
  const themeCache = new WindowThemeCache(join(userDataPath, "window-theme.json"));
  const cachedThemeSerialized = serializeDesignScheme(themeCache.read());
  currentDesignScheme = themeCache.read();
  if (!headless) {
    const migrate = process.env.ELECTRON_RENDERER_URL ? undefined : prepareRendererStorageMigration({
      userDataPath,
      createWindow: () => new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      }),
      log: (message, metadata) => logInfo(message, metadata),
      warn: (message, metadata) => logWarn(message, metadata),
    });
    registerRendererProtocol();
    // The main window exists first, so the short-lived migration window can neither be taken for
    // the first application window nor close the last one.
    createMainWindow(currentDesignScheme, migrate);
    mainWindowBootstrapped = true;
  }
  const windowCreatedAt = Date.now();
  let firstPaintAfterMs: number | null = null;
  mainWindow?.once("ready-to-show", () => {
    firstPaintAfterMs = Date.now() - bootStartedAt;
  });

  ensureLogsPathConfigured();
  const logDirPath = app.getPath("logs");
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

  const db = new BuildWardenDatabase(getDefaultDatabasePath(dataDirPath, databaseFileName));
  await db.init();
  const hostTerminal = new HostTerminalService(undefined, () => db.getTerminalDefaultShell());
  const dbReadyAt = Date.now();

  const secretStore = new ElectronSecretStore(join(dataDirPath, secretsFileName), {
    keyFile: SecretKeyFile.forDataDirectory(userDataPath),
    ignoreKeyring: headless,
  });
  let dataBackupServicePromise: Promise<DataBackupService> | null = null;
  const getDataBackupService = (): Promise<DataBackupService> =>
    (dataBackupServicePromise ??= import("./data-backup-service").then(({ DataBackupService }) => new DataBackupService({
      database: db,
      secretStore,
      dataDirectory: dataDirPath,
      appVersion: app.getVersion(),
    })));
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
  // Register snapshot IPC handlers immediately so the renderer's initial load does not wait behind
  // non-critical menu, secret-store migration, or remote-server setup.
  ipcMain.handle(IPC_CHANNELS.getSnapshot, async () => {
    await criticalStartupReconciliation;
    const snapshot = await controller.getSnapshot();
    markFirstSnapshotServed();
    return JSON.stringify(snapshot);
  });
  ipcMain.handle(IPC_CHANNELS.refreshSnapshot, async () => {
    await criticalStartupReconciliation;
    const snapshot = await controller.refreshSnapshot();
    markFirstSnapshotServed();
    return JSON.stringify(snapshot);
  });
  // Protect any legacy plaintext secrets after first paint (immediately in headless mode) so
  // synchronous OS keyring/DPAPI probes do not stall the first snapshot; also flush on quit
  // if the app exits before first content settles.
  let plaintextSecretsProtected = false;
  const ensurePlaintextSecretsProtected = (): void => {
    if (plaintextSecretsProtected) return;
    plaintextSecretsProtected = true;
    secretStore.protectPlaintextEntries();
  };
  if (headless) {
    ensurePlaintextSecretsProtected();
  } else {
    void afterFirstContent.then(ensurePlaintextSecretsProtected);
  }
  // Writing V8 bytecode to disk is synchronous. Let the first page render first.
  void afterFirstContent.then(flushCompileCacheSafely);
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
    void themeCache.write(currentDesignScheme);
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
    void themeCache.write(currentDesignScheme);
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
  const dbDesignScheme = parseDesignScheme(db.getSettings());
  currentDesignScheme = dbDesignScheme;
  if (serializeDesignScheme(dbDesignScheme) !== cachedThemeSerialized) {
    void themeCache.write(dbDesignScheme);
    applyWindowTheme(dbDesignScheme);
  }
  if (!headless) {
    void afterFirstContent.then(() => {
      desktopPlatform.installApplicationMenu({
        logDirPath,
        designSchemeId: currentDesignScheme.id,
        designSchemes: designSchemesForMenu(currentDesignScheme),
        onCommand: (command) => hostEvents.publish("appMenuCommand", command),
        onDesignSchemeChange: (schemeId) => void applySelectedDesignScheme(schemeId),
      });
    });
  }
  designChanged.notify = () => {
    refreshAppMenu();
    hostEvents.publish("appSettingsChanged", undefined);
  };

  // Remote operations and server modules load lazily only when remote access is enabled.
  let remoteOpsSupportPromise: Promise<Awaited<ReturnType<typeof import("./remote-operations-setup").createRemoteOperationsSupport>> & Pick<typeof import("./remote-operations-setup"), "RemoteAccessServer" | "RemoteAuthService" | "OutsideAgentMcp">> | null = null;
  const ensureRemoteOperationsSupport = () => (remoteOpsSupportPromise ??= import("./remote-operations-setup").then((mod) => ({
    ...mod.createRemoteOperationsSupport({
      db,
      controller,
      hostEvents,
      hostTerminal,
      hostBrowser,
      hostDirectory,
      criticalStartupReconciliation,
      waitForOrchestrationStartupReconciliation,
      markFirstSnapshotServed,
      refreshAppMenuIfNeeded,
      refreshProjectForgePrMonitors,
      logError,
    }),
    RemoteAccessServer: mod.RemoteAccessServer,
    RemoteAuthService: mod.RemoteAuthService,
    OutsideAgentMcp: mod.OutsideAgentMcp,
  })));

  let tailscaleServePromise: Promise<TailscaleServeService> | null = null;
  let tailscaleServeInstance: TailscaleServeService | null = null;
  const ensureTailscaleServe = (): Promise<TailscaleServeService> =>
    (tailscaleServePromise ??= import("./tailscale-serve-service").then(({ TailscaleServeService }) => {
      tailscaleServeInstance = new TailscaleServeService({
        read: (key) => db.getSettings()[key],
        write: (key, value) => db.setSetting(key, value),
      });
      return tailscaleServeInstance;
    }));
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
      const { RemoteAuthService } = await ensureRemoteOperationsSupport();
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
        // Skip loading Tailscale CLI service when remote access is disabled and no exposure was ever configured.
        const settings = db.getSettings();
        const hasTailscaleOwnership = Boolean(
          settings[APP_SETTING_KEYS.remoteAccessTailscaleManagedHost] ||
          settings[APP_SETTING_KEYS.remoteAccessTailscaleManagedTarget],
        );
        if (hasTailscaleOwnership || remoteAccessServer?.getInfo() || tailscaleServeInstance) {
          const tailscaleServe = await ensureTailscaleServe();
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
      const tailscaleServe = await ensureTailscaleServe();
      if (!remoteAccessServer?.getInfo()) {
        // `serve --port` is exact. Otherwise this data directory keeps the port it used last, and
        // takes the next free one when another program (often a second BuildWarden) holds it.
        const explicitPort = currentLaunch.kind === "serve" ? currentLaunch.port : null;
        const savedPort = db.getSettings()[APP_SETTING_KEYS.remoteAccessPort];
        const preferredPort = explicitPort ?? parseRemoteAccessPortSetting(savedPort);
        try {
          const { remoteOperations, remoteEventSource, RemoteAccessServer, OutsideAgentMcp } = await ensureRemoteOperationsSupport();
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
  const getLoopbackUrl = (): string | null => remoteAccessServer?.getInfo()?.baseUrl ?? null;
  const getRemoteAccessStatus = async (): Promise<RemoteAccessStatus> => {
    const info = remoteAccessServer?.getInfo() ?? null;
    const tailscaleServe = await ensureTailscaleServe();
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
    const tailscaleStatus = await (await ensureTailscaleServe()).getStatus(info?.port ?? null);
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
    const tailscaleStatus = await (await ensureTailscaleServe()).getStatus(info.port);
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
  ipcMain.handle(IPC_CHANNELS.addChatBookmark, (_, chatId: string) => controller.addChatBookmark(chatId));
  ipcMain.handle(IPC_CHANNELS.removeChatBookmark, (_, chatId: string) => controller.removeChatBookmark(chatId));
  ipcMain.handle(IPC_CHANNELS.removeChatBookmarkById, (_, bookmarkId: string) =>
    controller.removeChatBookmarkById(bookmarkId),
  );
  ipcMain.handle(IPC_CHANNELS.isChatBookmarked, (_, chatId: string) => controller.isChatBookmarked(chatId));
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
    return (await getDataBackupService()).exportTo(result.filePath, password);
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
    return filePath ? (await getDataBackupService()).inspect(filePath) : null;
  });
  ipcMain.handle(IPC_CHANNELS.importDataBackup, async (_, input: DataBackupImportInput) => {
    const filePath = typeof input?.filePath === "string" ? input.filePath : "";
    const password = typeof input?.password === "string" ? input.password : "";
    if (!filePath) throw new Error("Select a BuildWarden backup to import.");
    const [{ writePendingDataRestore }, dataBackupService] = await Promise.all([
      import("./data-backup-service"),
      getDataBackupService(),
    ]);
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
  const controlServer: HostControlServer | null = headless
    ? await (async () => {
        const [{ HostControlServer }, { createHostControlHandlers }] = await Promise.all([
          import("./headless/control-server"),
          import("./headless/control-handlers"),
        ]);
        return new HostControlServer({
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
              exportTo: async (filePath, password) => (await getDataBackupService()).exportTo(filePath, password),
              restoreFrom: async (filePath, password) => {
                const [{ writePendingDataRestore }, dataBackupService] = await Promise.all([
                  import("./data-backup-service"),
                  getDataBackupService(),
                ]);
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
        });
      })()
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
          ensurePlaintextSecretsProtected();
        } catch (error) {
          logError("Failed to protect legacy plaintext secrets during shutdown.", { error });
        }
        try {
          db.flushToDiskSync();
        } catch (error) {
          logError("Failed to flush database during shutdown.", { error });
        }
        await runShutdownStep("Window theme cache", () => themeCache.flush());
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
      preload: join(mainDir, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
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

  if (!beforeRendererLoad) {
    void loadRenderer().catch((error: unknown) => logError("Could not load the renderer.", { error }));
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
