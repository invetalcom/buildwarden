import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";

type LogLevel = "info" | "warn" | "error";

type LogMetadata = Record<string, unknown> | undefined;

const MAX_LOG_FILE_BYTES = 20 * 1024 * 1024;
const MAX_ROTATED_LOG_FILES = 10;
const MAX_EXIT_LOG_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ROTATED_EXIT_LOG_FILES = 3;
const EXIT_LOG_FILE_NAME = "main-exit.log";

let currentLogDirPath: string | null = null;
let currentLogFilePath: string | null = null;
let currentLogFileBytes = 0;
let logFileGeneration = 0;
let pendingLogChunks: string[] = [];
let pendingHasError = false;
let inFlightLogWrite: Promise<void> | null = null;
let logDrainScheduled = false;
let exitFlushRegistered = false;

const normalizeError = (value: unknown) => {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }
  return value;
};

const normalizeMetadata = (metadata: LogMetadata) => {
  if (!metadata) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => [key, normalizeError(value)]),
  );
};

const safeJsonStringify = (value: unknown) => {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, currentValue) => {
    if (typeof currentValue === "bigint") {
      return currentValue.toString();
    }
    if (currentValue && typeof currentValue === "object") {
      if (seen.has(currentValue)) {
        return "[Circular]";
      }
      seen.add(currentValue);
    }
    return currentValue;
  });
};

const buildRotationTimestamp = (date: Date) => {
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
    "-",
    pad(date.getMilliseconds(), 3),
  ].join("");
};

const rotateLogFileIfNeeded = () => {
  if (!currentLogDirPath || !currentLogFilePath || inFlightLogWrite || currentLogFileBytes < MAX_LOG_FILE_BYTES) {
    return;
  }

  const rotatedPath = join(currentLogDirPath, `main-${buildRotationTimestamp(new Date())}.log`);
  try {
    renameSync(currentLogFilePath, rotatedPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      currentLogFileBytes = 0;
      logFileGeneration += 1;
      return;
    }
    throw error;
  }
  currentLogFileBytes = 0;
  logFileGeneration += 1;

  const rotatedFiles = readdirSync(currentLogDirPath)
    .filter((name) => /^main-\d{8}-\d{6}-\d{3}\.log$/.test(name))
    .sort((left, right) => right.localeCompare(left));

  for (const staleFile of rotatedFiles.slice(MAX_ROTATED_LOG_FILES)) {
    rmSync(join(currentLogDirPath, staleFile), { force: true });
  }
};

const rotateExitLogFileIfNeeded = (logDirPath: string) => {
  const exitLogPath = join(logDirPath, EXIT_LOG_FILE_NAME);
  let exitLogBytes = 0;
  try {
    exitLogBytes = statSync(exitLogPath).size;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      exitLogBytes = 0;
    } else {
      throw error;
    }
  }
  if (exitLogBytes >= MAX_EXIT_LOG_FILE_BYTES) {
    const rotatedPath = join(logDirPath, `main-exit-${buildRotationTimestamp(new Date())}.log`);
    try {
      renameSync(exitLogPath, rotatedPath);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw error;
      }
    }
  }
  const rotatedExitFiles = readdirSync(logDirPath)
    .filter((name) => /^main-exit-\d{8}-\d{6}-\d{3}\.log$/.test(name))
    .sort((left, right) => right.localeCompare(left));
  for (const staleFile of rotatedExitFiles.slice(MAX_ROTATED_EXIT_LOG_FILES)) {
    rmSync(join(logDirPath, staleFile), { force: true });
  }
};

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;

/** A stream whose reader went away: the terminal that started the app closed, or a pipe was cut. */
export const isBrokenPipeError = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
};

/**
 * A console write that cannot reach its stream. EBADF counts here only, because the console of a
 * process without a terminal can have no valid descriptor; elsewhere it is a real error.
 */
const isUnwritableConsoleError = (error: unknown): boolean => isBrokenPipeError(error) || errorCode(error) === "EBADF";

let consoleOutputEnabled = true;
let consoleStreamsWatched = false;

/**
 * A failed console write is reported as an `error` event on the stream. Without a listener it becomes
 * an uncaught exception, whose handler logs it, which writes to the console again. The log file keeps
 * every line, so console output simply stops once the stream is gone.
 */
export const watchConsoleStreams = (streams: readonly NodeJS.EventEmitter[] = [process.stdout, process.stderr]): void => {
  if (consoleStreamsWatched) return;
  consoleStreamsWatched = true;
  for (const stream of streams) {
    stream.on("error", () => {
      consoleOutputEnabled = false;
    });
  }
};

const writeToConsole = (level: LogLevel, message: string, metadata: LogMetadata) => {
  if (!consoleOutputEnabled) return;
  watchConsoleStreams();
  let consoleTarget = console.info;
  if (level === "error") {
    consoleTarget = console.error;
  } else if (level === "warn") {
    consoleTarget = console.warn;
  }
  try {
    consoleTarget(`[buildwarden:${level}] ${message}`, metadata ?? "");
  } catch (error) {
    // Some streams throw synchronously instead of emitting an error event.
    if (isUnwritableConsoleError(error)) consoleOutputEnabled = false;
  }
};

export const flushAppLoggerSync = (): void => {
  if (!currentLogFilePath || pendingLogChunks.length === 0 || inFlightLogWrite) return;
  const payload = pendingLogChunks.join("");
  pendingLogChunks = [];
  pendingHasError = false;
  try {
    rotateLogFileIfNeeded();
    appendFileSync(currentLogFilePath, payload, "utf8");
    currentLogFileBytes += Buffer.byteLength(payload, "utf8");
  } catch (error) {
    writeToConsole("error", "Failed to write log line", { error: normalizeError(error) });
  }
};

const flushAppLoggerOnProcessExit = (): void => {
  if (pendingLogChunks.length === 0) return;
  if (!inFlightLogWrite) {
    flushAppLoggerSync();
    return;
  }
  if (!currentLogDirPath) return;
  const payload = pendingLogChunks.join("");
  pendingLogChunks = [];
  pendingHasError = false;
  try {
    // Never overlap an active async append on main.log; write abrupt-exit diagnostics to a bounded separate file.
    rotateExitLogFileIfNeeded(currentLogDirPath);
    appendFileSync(join(currentLogDirPath, EXIT_LOG_FILE_NAME), payload, "utf8");
  } catch (error) {
    writeToConsole("error", "Failed to write exit log line", { error: normalizeError(error) });
  }
};

export const flushAppLogger = async (): Promise<void> => {
  while (inFlightLogWrite || pendingLogChunks.length > 0) {
    if (!inFlightLogWrite) {
      drainPendingLogChunks();
    }
    const current = inFlightLogWrite;
    if (!current) break;
    await current;
  }
};

const drainPendingLogChunks = (): void => {
  if (inFlightLogWrite || !currentLogFilePath || pendingLogChunks.length === 0) return;
  try {
    rotateLogFileIfNeeded();
  } catch (error) {
    writeToConsole("error", "Failed to rotate log file", { error: normalizeError(error) });
    return;
  }
  const targetPath = currentLogFilePath;
  const writeGeneration = logFileGeneration;
  const payload = pendingLogChunks.join("");
  pendingLogChunks = [];
  pendingHasError = false;
  const writePromise = appendFile(targetPath, payload, "utf8")
    .then(() => {
      if (currentLogFilePath === targetPath) {
        if (logFileGeneration === writeGeneration) {
          currentLogFileBytes += Buffer.byteLength(payload, "utf8");
        } else {
          try {
            currentLogFileBytes = statSync(currentLogFilePath).size;
          } catch {
            currentLogFileBytes = 0;
          }
        }
      }
    })
    .catch((error) => {
      writeToConsole("error", "Failed to write log line", { error: normalizeError(error) });
    })
    .finally(() => {
      if (inFlightLogWrite === writePromise) {
        inFlightLogWrite = null;
      }
      if (pendingLogChunks.length > 0) {
        if (pendingHasError) {
          flushAppLoggerSync();
        } else {
          drainPendingLogChunks();
        }
      } else if (currentLogFilePath && currentLogFileBytes >= MAX_LOG_FILE_BYTES) {
        try {
          rotateLogFileIfNeeded();
        } catch (error) {
          writeToConsole("error", "Failed to rotate log file", { error: normalizeError(error) });
        }
      }
    });
  inFlightLogWrite = writePromise;
};

const scheduleLogDrain = (): void => {
  if (logDrainScheduled || inFlightLogWrite || !currentLogFilePath || pendingLogChunks.length === 0) return;
  logDrainScheduled = true;
  const timer = setImmediate(() => {
    logDrainScheduled = false;
    drainPendingLogChunks();
  });
  timer.unref?.();
};

const writeLogLine = (level: LogLevel, message: string, metadata?: LogMetadata) => {
  const line = safeJsonStringify({
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(metadata ? { metadata: normalizeMetadata(metadata) } : {}),
  });
  // The file comes first, so a line is kept even when the console fails.
  if (currentLogFilePath) {
    pendingLogChunks.push(`${line}\n`);
    if (level === "error") {
      if (!inFlightLogWrite) {
        // Flush errors synchronously when idle so crash logs are durable without overlapping an active async append.
        flushAppLoggerSync();
      } else {
        pendingHasError = true;
      }
    } else {
      scheduleLogDrain();
    }
  }
  writeToConsole(level, message, metadata);
};

export const initializeAppLogger = (logDirPath: string) => {
  if (currentLogDirPath === logDirPath && currentLogFilePath) {
    return;
  }
  flushAppLoggerSync();
  mkdirSync(logDirPath, { recursive: true });
  currentLogDirPath = logDirPath;
  currentLogFilePath = join(logDirPath, "main.log");
  logFileGeneration += 1;
  try {
    currentLogFileBytes = statSync(currentLogFilePath).size;
  } catch {
    currentLogFileBytes = 0;
  }
  try {
    rotateExitLogFileIfNeeded(logDirPath);
  } catch {
    // Best-effort cleanup of fallback exit logs from earlier launches.
  }
  if (!exitFlushRegistered) {
    exitFlushRegistered = true;
    process.once("exit", flushAppLoggerOnProcessExit);
  }
  writeLogLine("info", "Application logger initialized.", {
    logDirPath,
    logFilePath: currentLogFilePath,
  });
};

export const getAppLogDirPath = () => currentLogDirPath;


export const logInfo = (message: string, metadata?: LogMetadata) => {
  writeLogLine("info", message, metadata);
};

export const logWarn = (message: string, metadata?: LogMetadata) => {
  writeLogLine("warn", message, metadata);
};

export const logError = (message: string, metadata?: LogMetadata) => {
  writeLogLine("error", message, metadata);
};
