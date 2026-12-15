import { app, dialog, protocol } from "electron";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { enableCompileCacheSafely, flushCompileCacheSafely } from "./compile-cache";
import { bufferEarlyOpenUrls } from "./early-open-url";
import { currentLaunch, headlessRestartArgs, namesDataDir } from "./headless/launch";
import { registerRendererSchemePrivileges } from "./renderer-protocol";

/** Chromium reads its display platform before this file runs, so the host replaces itself to choose it. */
const restartWithoutDisplay = (): void => {
  const args = headlessRestartArgs(process.argv, process.platform);
  if (!args) return;
  // Keeps the process id, which service managers and shells watch.
  if (process.execve) process.execve(process.execPath, [process.execPath, ...args], process.env);
  process.exit(spawnSync(process.execPath, args, { stdio: "inherit" }).status ?? 1);
};

const exitUnlessHeadlessSupported = (): void => {
  if (process.platform !== "win32") return;
  console.error("The headless host runs on Linux and macOS.");
  process.exit(1);
};

// Development builds keep their data next to the installed app's, so neither of them locks the other out.
const sharedDataDir = join(app.getPath("appData"), app.getName());
const defaultDataDir = app.isPackaged ? sharedDataDir : `${sharedDataDir}-dev`;
// A data directory chosen with the switch, or by a script that loads this file, stays as chosen.
const usesDevelopmentDataDir = !app.isPackaged && !namesDataDir(process.argv)
  && resolve(app.getPath("userData")) === resolve(sharedDataDir);
if (usesDevelopmentDataDir) {
  mkdirSync(defaultDataDir, { recursive: true });
  app.setPath("userData", defaultDataDir);
}

if (currentLaunch.kind === "command") {
  const { runCommandLineProcess } = await import("./headless/command-line-process");
  process.exit(await runCommandLineProcess(currentLaunch.args, {
    dataDir: app.getPath("userData"),
    // Used without a --user-data-dir switch.
    defaultDataDir,
    version: app.getVersion(),
  }));
}
if (currentLaunch.kind === "serve") {
  exitUnlessHeadlessSupported();
  restartWithoutDisplay();
  app.dock?.hide();
}

// One process per data directory. A second launch (a `buildwarden://` link on Windows/Linux, or the
// user starting the app again) hands its arguments to the running app through `second-instance`
// and exits before it opens the database.
const primaryInstance = app.requestSingleInstanceLock();

if (!primaryInstance) {
  if (currentLaunch.kind === "serve") {
    console.error("BuildWarden is already running for this data directory.");
    process.exit(1);
  }
  app.quit();
} else {
  // A macOS cold-start link can arrive during the import below; index.ts takes these over.
  bufferEarlyOpenUrls(app);
  // Scheme privileges, including the renderer's V8 code cache, only apply when set before ready.
  registerRendererSchemePrivileges(protocol);
  try {
    const root = join(app.getPath("userData"), "v8-cache");
    // Development chunks change without an app version bump; rotate them weekly.
    const name = app.isPackaged ? `app-${app.getVersion().replace(/[^a-zA-Z0-9.-]/g, "_")}`
      : `dev-${Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000))}`;
    if (enableCompileCacheSafely(join(root, name))) {
      app.once("browser-window-created", (_event, window) => {
        window.once("ready-to-show", () => {
          void import("./compile-cache-cleanup").then(({ pruneCompileCaches }) => pruneCompileCaches(root, name)).catch(() => {});
        });
      });
    }
  } catch {
    // Even a failure to resolve the optional cache directory must not stop startup.
  }

  if (usesDevelopmentDataDir) {
    try {
      const { importDevelopmentData } = await import("./development-data");
      if (await importDevelopmentData(sharedDataDir, defaultDataDir)) {
        console.info(`Copied the development data from ${sharedDataDir} to ${defaultDataDir}.`);
      }
    } catch (error) {
      // Starting anyway would create an empty database, and the copy would never be tried again.
      const message = `The development data could not be copied from ${sharedDataDir} to ${defaultDataDir}. The original is unchanged.\n\n${String(error)}`;
      if (currentLaunch.kind === "serve") console.error(message);
      else dialog.showErrorBox("BuildWarden could not start", message);
      process.exit(1);
    }
  }

  // Keep this dynamic boundary: static application imports compile before caching
  // is enabled. Await it so Electron's pre-ready initialization retains its order.
  await import("./index");
  setImmediate(flushCompileCacheSafely).unref();
  app.on("will-quit", flushCompileCacheSafely);
}
