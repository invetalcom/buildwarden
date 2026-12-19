import { type Dirent, existsSync, statSync } from "node:fs";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  APP_SETTING_KEYS,
  type AppLogDirectorySizeInfo,
  type AppPathsInfo,
  type DatabaseCompactResult,
  type DatabaseStorageInfo,
  IDE_KIND_LABELS,
  type IdePathConfig,
  type OpenPathInFileManagerResult,
  parseIdePathConfig,
  type RendererLogPayload,
  type SupportedIdeKind,
} from "@buildwarden/shared";
import { detectIdePathsAsync } from "../ide-detection";
import { AppService } from "./app-service";

const measureDirectoryEntry = async (currentDir: string, entry: Dirent, pendingDirs: string[]): Promise<{ bytes: number; files: number; unreadable: number }> => {
  if (entry.isSymbolicLink()) return { bytes: 0, files: 0, unreadable: 0 };
  const entryPath = join(currentDir, entry.name);
  if (entry.isDirectory()) {
    pendingDirs.push(entryPath);
    return { bytes: 0, files: 0, unreadable: 0 };
  }
  if (!entry.isFile()) return { bytes: 0, files: 0, unreadable: 0 };
  try {
    return { bytes: (await lstat(entryPath)).size, files: 1, unreadable: 0 };
  } catch {
    return { bytes: 0, files: 0, unreadable: 1 };
  }
};

/** Covers the app's data folder, database maintenance and opening folders outside the app. */
export class SystemService extends AppService<"activeWorkers"> {
  reportRendererLog(payload: RendererLogPayload): Promise<void> {
    const metadata = {
      source: payload.source,
      stack: payload.stack,
      ...(payload.metadata ? { rendererMetadata: payload.metadata } : {}),
    };
    if (payload.level === "warn") {
      this.logControllerWarn(payload.message, metadata);
    } else {
      this.logControllerError(payload.message, undefined, metadata);
    }
    return Promise.resolve();
  }

  /**
   * Workers keep writing events and checkpoints while they run, and those would land in the fresh
   * database (or fail against it). Only reset while no agent is working.
   */
  async resetDatabase(): Promise<void> {
    if (this.hasActiveWorkers()) {
      throw new Error("Wait for active runs and chats to finish, or stop them, before resetting the database.");
    }
    await this.db.resetAndReinit();
  }

  private hasActiveWorkers(): boolean {
    const workers = this.services.activeWorkers;
    // A deleted run or chat takes its worker out of the map before the worker has stopped.
    return workers.runWorkers.size > 0 || workers.chatWorkers.size > 0 || workers.hasStoppingWorkers();
  }

  getDatabaseStorageInfo(): Promise<DatabaseStorageInfo> {
    return Promise.resolve(this.db.getStorageInfo());
  }

  /**
   * VACUUM holds the write lock and runs on the main thread, so agent events would stall behind it
   * (or hit the busy timeout from another connection). Only compact while no agent is working.
   */
  compactDatabase(): Promise<DatabaseCompactResult> {
    if (this.hasActiveWorkers()) {
      return Promise.reject(new Error("Wait for active runs and chats to finish before reclaiming database space."));
    }
    return Promise.resolve(this.db.compact());
  }

  async openPathInFileManager(dirPath: string): Promise<OpenPathInFileManagerResult> {
    return this.desktop.openPathInFileManager(dirPath);
  }

  /** Measures the log folder without blocking the main process; only Settings asks for it. */
  async getAppPaths(): Promise<AppPathsInfo> {
    await mkdir(this.logDirPath, { recursive: true });
    return {
      logDirPath: this.logDirPath,
      logDirectorySize: await this.calculateDirectorySize(this.logDirPath),
    };
  }

  private async calculateDirectorySize(dirPath: string): Promise<AppLogDirectorySizeInfo> {
    let totalBytes = 0;
    let fileCount = 0;
    let unreadableEntryCount = 0;
    const pendingDirs = [dirPath];

    while (pendingDirs.length > 0) {
      const currentDir = pendingDirs.pop();
      if (!currentDir) {
        continue;
      }

      let entries: Dirent[];
      try {
        entries = await readdir(currentDir, { withFileTypes: true });
      } catch {
        unreadableEntryCount += 1;
        continue;
      }

      for (const entry of entries) {
        const measured = await measureDirectoryEntry(currentDir, entry, pendingDirs);
        totalBytes += measured.bytes;
        fileCount += measured.files;
        unreadableEntryCount += measured.unreadable;
      }
    }

    return { totalBytes, fileCount, unreadableEntryCount };
  }

  async pickIdeExecutable(): Promise<string | null> {
    return this.desktop.pickIdeExecutable();
  }

  private detectedIdePathsCache: { expiresAt: number; value: IdePathConfig } | null = null;
  private detectedIdePathsInFlight: Promise<IdePathConfig> | null = null;

  getDetectedIdePaths(): Promise<IdePathConfig> {
    const now = Date.now();
    if (this.detectedIdePathsCache && this.detectedIdePathsCache.expiresAt > now) {
      return Promise.resolve(this.detectedIdePathsCache.value);
    }
    if (!this.detectedIdePathsInFlight) {
      this.detectedIdePathsInFlight = detectIdePathsAsync()
        .then((value) => {
          this.detectedIdePathsCache = { expiresAt: Date.now() + 60_000, value };
          return value;
        })
        .finally(() => {
          this.detectedIdePathsInFlight = null;
        });
    }
    return this.detectedIdePathsInFlight;
  }

  async openRunWorktreeInIde(runId: string, ideKind: SupportedIdeKind): Promise<void> {
    const run = this.db.getRun(runId);
    const folderPath = run.worktreePath?.trim() ?? "";
    if (!folderPath) {
      throw new Error("This run has no workspace path.");
    }
    await this.openFolderInIde(folderPath, ideKind);
  }

  async openFolderInIde(folderPath: string, ideKind: SupportedIdeKind): Promise<void> {
    const trimmedPath = folderPath.trim();
    if (!trimmedPath) {
      throw new Error("No folder path was provided.");
    }
    try {
      if (!existsSync(trimmedPath) || !statSync(trimmedPath).isDirectory()) {
        throw new Error("The folder is not available on disk.");
      }
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : "Could not access the folder.");
    }

    const settings = this.db.getSettings();
    const raw = settings[APP_SETTING_KEYS.idePaths];
    const config = parseIdePathConfig(typeof raw === "string" ? raw : undefined);
    const configured = config[ideKind]?.trim();
    // An update can move an editor to a new folder, such as "IntelliJ IDEA 2026.3".
    const exe = configured && existsSync(configured)
      ? configured
      : (await this.getDetectedIdePaths())[ideKind] ?? configured;
    if (!exe) {
      throw new Error(`${IDE_KIND_LABELS[ideKind]} was not found on this computer. Set its path in Settings > User Settings.`);
    }

    await this.desktop.launchIdeWithFolder(exe, trimmedPath);
  }
}
