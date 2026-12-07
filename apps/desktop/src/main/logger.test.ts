import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const brokenPipe = () => Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" });

describe("logger console output", () => {
  let logDir: string;

  beforeEach(() => {
    vi.resetModules();
    logDir = mkdtempSync(join(tmpdir(), "bw-logger-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(logDir, { recursive: true, force: true });
  });

  it("keeps writing the file and stops using the console after a broken pipe", async () => {
    const logger = await import("./logger");
    logger.watchConsoleStreams([new EventEmitter()]);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {
      throw brokenPipe();
    });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    logger.initializeAppLogger(logDir);

    expect(() => logger.logError("first")).not.toThrow();
    expect(() => logger.logError("second")).not.toThrow();

    expect(consoleError).toHaveBeenCalledTimes(1);
    const lines = readFileSync(join(logDir, "main.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { message: string });
    expect(lines.map((line) => line.message)).toEqual(["Application logger initialized.", "first", "second"]);
  });

  it("stops using the console when a console stream reports an error", async () => {
    const logger = await import("./logger");
    const stream = new EventEmitter();
    logger.watchConsoleStreams([stream]);
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    logger.logWarn("before");
    // With a listener in place the error event no longer surfaces as an uncaught exception.
    expect(() => stream.emit("error", brokenPipe())).not.toThrow();
    logger.logWarn("after");

    expect(consoleWarn).toHaveBeenCalledTimes(1);
  });

  it("recognizes broken console streams", async () => {
    const { isBrokenPipeError } = await import("./logger");
    expect(isBrokenPipeError(brokenPipe())).toBe(true);
    expect(isBrokenPipeError(Object.assign(new Error("gone"), { code: "ERR_STREAM_DESTROYED" }))).toBe(true);
    expect(isBrokenPipeError(new Error("other"))).toBe(false);
    expect(isBrokenPipeError(null)).toBe(false);
    // An invalid descriptor elsewhere, such as a file read, is a real error.
    expect(isBrokenPipeError(Object.assign(new Error("bad descriptor"), { code: "EBADF" }))).toBe(false);
  });

  it("stops using a console without a valid descriptor", async () => {
    const logger = await import("./logger");
    logger.watchConsoleStreams([new EventEmitter()]);
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {
      throw Object.assign(new Error("EBADF: bad file descriptor, write"), { code: "EBADF" });
    });

    expect(() => logger.logInfo("first")).not.toThrow();
    expect(() => logger.logInfo("second")).not.toThrow();
    expect(consoleInfo).toHaveBeenCalledTimes(1);
  });

  it("awaits in-flight async batches cleanly during flushAppLogger without duplicating entries", async () => {
    const logger = await import("./logger");
    logger.watchConsoleStreams([new EventEmitter()]);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    logger.initializeAppLogger(logDir);
    logger.logInfo("queued-before-shutdown");
    await logger.flushAppLogger();

    const lines = readFileSync(join(logDir, "main.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { message: string });
    expect(lines.map((line) => line.message)).toEqual(["Application logger initialized.", "queued-before-shutdown"]);
  });

  it("flushes urgent errors synchronously without duplicating an already in-flight async batch", async () => {
    const pendingWrites: Array<() => void> = [];
    const appendFileMock = vi.fn((filePath: string, payload: string) => new Promise<void>((resolve) => {
      pendingWrites.push(() => {
        appendFileSync(filePath, payload, "utf8");
        resolve();
      });
    }));
    vi.doMock("node:fs/promises", () => ({ appendFile: appendFileMock }));
    try {
      const logger = await import("./logger");
      logger.watchConsoleStreams([new EventEmitter()]);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      logger.initializeAppLogger(logDir);
      logger.logInfo("in-flight-line");
      // Let setImmediate submit the async write without resolving it yet.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(appendFileMock).toHaveBeenCalledTimes(1);

      // Logging an error flushes queued lines synchronously without replaying the active append.
      logger.logInfo("queued-before-error");
      logger.logError("urgent-error");

      const beforeCompletion = readFileSync(join(logDir, "main.log"), "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { message: string }).message);
      expect(beforeCompletion).toEqual(["queued-before-error", "urgent-error"]);

      // Completing the delayed async append writes its batch exactly once.
      const flushPromise = logger.flushAppLogger();
      pendingWrites.shift()!();
      await flushPromise;

      const afterCompletion = readFileSync(join(logDir, "main.log"), "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { message: string }).message);
      expect(afterCompletion).toEqual([
        "queued-before-error",
        "urgent-error",
        "Application logger initialized.",
        "in-flight-line",
      ]);
    } finally {
      vi.doUnmock("node:fs/promises");
    }
  });

  it("defers log rotation while an async append is in flight and keeps post-rotation size accounting exact", async () => {
    const pendingWrites: Array<() => void> = [];
    const appendFileMock = vi.fn((filePath: string, payload: string) => new Promise<void>((resolve) => {
      pendingWrites.push(() => {
        appendFileSync(filePath, payload, "utf8");
        resolve();
      });
    }));
    vi.doMock("node:fs/promises", () => ({ appendFile: appendFileMock }));
    try {
      const mainLogPath = join(logDir, "main.log");
      // Position main.log just below the 20 MiB rotation threshold without allocating 20 MiB in memory.
      writeFileSync(mainLogPath, "");
      truncateSync(mainLogPath, 20 * 1024 * 1024 - 16);

      const logger = await import("./logger");
      logger.watchConsoleStreams([new EventEmitter()]);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      logger.initializeAppLogger(logDir);
      logger.logInfo("in-flight-near-threshold");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(appendFileMock).toHaveBeenCalledTimes(1);

      // Synchronous errors push main.log past the 20 MiB threshold while the async append is still open.
      logger.logError("crosses-threshold");
      logger.logError("while-in-flight");
      const rotatedWhileOpen = readdirSync(logDir).filter((name) => /^main-\d{8}-\d{6}-\d{3}\.log$/.test(name));
      expect(rotatedWhileOpen).toHaveLength(0);

      // Once the in-flight append completes, rotation runs cleanly with all pre-rotation lines in the rotated file.
      const flushPromise = logger.flushAppLogger();
      pendingWrites.shift()!();
      await flushPromise;

      const rotatedAfterCompletion = readdirSync(logDir).filter((name) => /^main-\d{8}-\d{6}-\d{3}\.log$/.test(name));
      expect(rotatedAfterCompletion).toHaveLength(1);

      // Writing after rotation starts a fresh main.log whose size reflects only the post-rotation entry.
      logger.logError("after-rotation");
      const freshContent = readFileSync(mainLogPath, "utf8");
      const freshLines = freshContent.trim().split("\n").map((line) => (JSON.parse(line) as { message: string }).message);
      expect(freshLines).toEqual(["after-rotation"]);
      expect(statSync(mainLogPath).size).toBe(Buffer.byteLength(freshContent, "utf8"));
      expect(readdirSync(logDir).filter((name) => /^main-\d{8}-\d{6}-\d{3}\.log$/.test(name))).toHaveLength(1);
    } finally {
      vi.doUnmock("node:fs/promises");
    }
  });
});
