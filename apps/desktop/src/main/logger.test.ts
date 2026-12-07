import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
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

  it("serializes urgent errors behind an already in-flight async batch without duplicating or interleaving", async () => {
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

      // Logging an error while an async append is open waits for the active write rather than overlapping main.log.
      logger.logInfo("queued-before-error");
      logger.logError("urgent-error");
      expect(existsSync(join(logDir, "main.log"))).toBe(false);

      // Completing the delayed async append flushes the queued error synchronously right after, in exact order.
      const flushPromise = logger.flushAppLogger();
      pendingWrites.shift()!();
      await flushPromise;

      const afterCompletion = readFileSync(join(logDir, "main.log"), "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { message: string }).message);
      expect(afterCompletion).toEqual([
        "Application logger initialized.",
        "in-flight-line",
        "queued-before-error",
        "urgent-error",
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

      // An error logged while the async append is still open does not rotate or write out from under the open handle.
      logger.logError("queued-error-after-threshold");
      const rotatedWhileOpen = readdirSync(logDir).filter((name) => /^main-\d{8}-\d{6}-\d{3}\.log$/.test(name));
      expect(rotatedWhileOpen).toHaveLength(0);

      // Once the in-flight append completes (crossing 20 MiB), the follow-up flush rotates cleanly first.
      const flushPromise = logger.flushAppLogger();
      pendingWrites.shift()!();
      await flushPromise;

      const rotatedAfterCompletion = readdirSync(logDir).filter((name) => /^main-\d{8}-\d{6}-\d{3}\.log$/.test(name));
      expect(rotatedAfterCompletion).toHaveLength(1);

      // The post-rotation error landed in the fresh main.log and its size accounting matches disk.
      const freshContent = readFileSync(mainLogPath, "utf8");
      const freshLines = freshContent.trim().split("\n").map((line) => (JSON.parse(line) as { message: string }).message);
      expect(freshLines).toEqual(["queued-error-after-threshold"]);
      expect(statSync(mainLogPath).size).toBe(Buffer.byteLength(freshContent, "utf8"));
      expect(readdirSync(logDir).filter((name) => /^main-\d{8}-\d{6}-\d{3}\.log$/.test(name))).toHaveLength(1);
    } finally {
      vi.doUnmock("node:fs/promises");
    }
  });

  it("keeps every JSON line valid when an error is logged concurrently with a multi-megabyte async warning", async () => {
    const logger = await import("./logger");
    logger.watchConsoleStreams([new EventEmitter()]);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    logger.initializeAppLogger(logDir);

    logger.logWarn("huge-warning", { payload: "x".repeat(2 * 1024 * 1024) });
    // Let setImmediate start the real 2 MiB async appendFile, then immediately log an error.
    await new Promise<void>((resolve) => setImmediate(resolve));
    logger.logError("concurrent-error");
    await logger.flushAppLogger();

    const parsed = readFileSync(join(logDir, "main.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { message: string });
    expect(parsed.map((entry) => entry.message)).toEqual([
      "Application logger initialized.",
      "huge-warning",
      "concurrent-error",
    ]);
  });

  it("rotates oversized main-exit.log and bounds rotated exit log retention on initialization", async () => {
    const exitLogPath = join(logDir, "main-exit.log");
    writeFileSync(exitLogPath, "");
    truncateSync(exitLogPath, 5 * 1024 * 1024);
    writeFileSync(join(logDir, "main-exit-20260101-000001-000.log"), "old-1\n");
    writeFileSync(join(logDir, "main-exit-20260101-000002-000.log"), "old-2\n");
    writeFileSync(join(logDir, "main-exit-20260101-000003-000.log"), "old-3\n");
    writeFileSync(join(logDir, "main-exit-20260101-000004-000.log"), "old-4\n");

    const logger = await import("./logger");
    logger.watchConsoleStreams([new EventEmitter()]);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    logger.initializeAppLogger(logDir);
    await logger.flushAppLogger();

    expect(existsSync(exitLogPath)).toBe(false);
    const remainingRotated = readdirSync(logDir)
      .filter((name) => /^main-exit-\d{8}-\d{6}-\d{3}\.log$/.test(name))
      .sort();
    expect(remainingRotated).toHaveLength(3);
    expect(remainingRotated).not.toContain("main-exit-20260101-000001-000.log");
    expect(remainingRotated).not.toContain("main-exit-20260101-000002-000.log");
  });
});
