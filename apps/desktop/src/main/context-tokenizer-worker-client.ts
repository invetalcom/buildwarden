import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { getCompileCacheWorkerData } from "./compile-cache";

export type ContextTokenCounts = { prompt: number; history: number };

type WorkerReply =
  | { type: "ok"; requestId: number; prompt: number; history: number }
  | { type: "error"; requestId: number };

/** The part of a worker thread the client uses. */
export type ContextTokenizerWorker = Pick<Worker, "postMessage" | "ref" | "unref" | "terminate"> & {
  on(event: "message", listener: (message: WorkerReply) => void): unknown;
  on(event: "error" | "exit", listener: () => void): unknown;
};

type PendingRequest = {
  resolve: (result: ContextTokenCounts | null) => void;
  timeout: ReturnType<typeof setTimeout>;
};

export interface ContextTokenizerClientOptions {
  maxInFlight?: number;
  maxRequestsPerWindow?: number;
  windowMs?: number;
  maxCacheEntries?: number;
  requestTimeoutMs?: number;
  now?: () => number;
  /** Test seam replacing worker execution when provided. */
  runner?: (prompt: string, history: string) => Promise<ContextTokenCounts | null>;
  /** Test seam creating the worker thread; null when it cannot run. */
  createWorker?: () => ContextTokenizerWorker | null;
}

const DEFAULT_MAX_IN_FLIGHT = 4;
const DEFAULT_MAX_REQUESTS_PER_WINDOW = 20;
const DEFAULT_WINDOW_MS = 10_000;
const DEFAULT_MAX_CACHE_ENTRIES = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const cacheKeyFor = (prompt: string, history: string): string =>
  createHash("sha256")
    .update(String(prompt.length))
    .update("\0")
    .update(prompt)
    .update("\0")
    .update(history)
    .digest("hex");

/**
 * Runs exact BPE token counting off the Electron main event loop in a dedicated worker thread,
 * with result caching, in-flight deduplication, concurrency capping, and sliding-window rate
 * limiting so local or remote callers cannot freeze the host.
 */
export class ContextTokenizerWorkerClient {
  private worker: ContextTokenizerWorker | null = null;
  private nextRequestId = 0;
  private disposing = false;
  /** An abandoned worker that has not exited yet; no new work starts until it has. */
  private retiringWorker: Promise<void> | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly inFlightByKey = new Map<string, Promise<ContextTokenCounts | null>>();
  private readonly cache = new Map<string, ContextTokenCounts>();
  private readonly requestTimestamps: number[] = [];
  private activeCount = 0;

  private readonly maxInFlight: number;
  private readonly maxRequestsPerWindow: number;
  private readonly windowMs: number;
  private readonly maxCacheEntries: number;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;
  private readonly runner?: (prompt: string, history: string) => Promise<ContextTokenCounts | null>;
  private readonly createWorker: () => ContextTokenizerWorker | null;

  constructor(options: ContextTokenizerClientOptions = {}) {
    this.maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.maxRequestsPerWindow = options.maxRequestsPerWindow ?? DEFAULT_MAX_REQUESTS_PER_WINDOW;
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.runner = options.runner;
    this.createWorker = options.createWorker ?? createTokenizerWorkerThread;
  }

  private failPending(): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      request.resolve(null);
    }
    this.pending.clear();
  }

  private resetWorker(): void {
    this.worker = null;
    this.failPending();
  }

  private getWorker(): ContextTokenizerWorker | null {
    if (this.worker) return this.worker;
    if (this.disposing) return null;
    try {
      const instance = this.createWorker();
      if (!instance) return null;
      instance.on("message", (message: WorkerReply) => {
        const request = this.pending.get(message.requestId);
        if (!request) return;
        this.pending.delete(message.requestId);
        clearTimeout(request.timeout);
        if (this.pending.size === 0) instance.unref();
        request.resolve(message.type === "ok" ? { prompt: message.prompt, history: message.history } : null);
      });
      instance.on("error", () => {
        if (this.worker === instance) this.resetWorker();
      });
      instance.on("exit", () => {
        if (this.worker === instance) this.resetWorker();
      });
      instance.unref();
      this.worker = instance;
      return instance;
    } catch {
      this.resetWorker();
      return null;
    }
  }

  /**
   * Ends a worker that did not answer in time. Its queue still holds the timed-out job and every job
   * behind it, so keeping it would let unfinished work grow past the in-flight cap; the requests it
   * still holds resolve to null. Termination is asynchronous, so counts are refused until the old
   * worker has exited; the next count after that starts a fresh worker.
   */
  private abandonWorker(instance: ContextTokenizerWorker): void {
    if (this.worker !== instance) return;
    const retiring = instance.terminate().then(() => undefined, () => undefined).finally(() => {
      if (this.retiringWorker === retiring) this.retiringWorker = null;
    });
    this.retiringWorker = retiring;
    this.resetWorker();
  }

  private runInWorker(prompt: string, history: string): Promise<ContextTokenCounts | null> {
    if (this.runner) {
      return this.runner(prompt, history).catch(() => null);
    }
    const instance = this.getWorker();
    if (!instance) {
      return Promise.resolve(null);
    }
    return new Promise<ContextTokenCounts | null>((resolve) => {
      const requestId = ++this.nextRequestId;
      const timeout = setTimeout(() => {
        if (this.pending.has(requestId)) this.abandonWorker(instance);
      }, this.requestTimeoutMs);
      this.pending.set(requestId, { resolve, timeout });
      instance.ref();
      instance.postMessage({ type: "count", requestId, prompt, history });
    });
  }

  private consumeRateLimitSlot(): boolean {
    const current = this.now();
    const cutoff = current - this.windowMs;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0]! <= cutoff) {
      this.requestTimestamps.shift();
    }
    if (this.requestTimestamps.length >= this.maxRequestsPerWindow) {
      return false;
    }
    this.requestTimestamps.push(current);
    return true;
  }

  private remember(key: string, counts: ContextTokenCounts): void {
    this.cache.delete(key);
    this.cache.set(key, counts);
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  async count(prompt: string, history: string): Promise<ContextTokenCounts | null> {
    if (this.disposing) return null;
    if (!prompt.trim() && !history.trim()) {
      return { prompt: 0, history: 0 };
    }
    const key = cacheKeyFor(prompt, history);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return { ...cached };
    }
    const existing = this.inFlightByKey.get(key);
    if (existing) {
      return existing;
    }
    if (this.retiringWorker || this.activeCount >= this.maxInFlight || !this.consumeRateLimitSlot()) {
      return null;
    }
    this.activeCount += 1;
    const job = this.runInWorker(prompt, history)
      .then((result) => {
        if (result) this.remember(key, result);
        return result ? { ...result } : null;
      })
      .finally(() => {
        this.activeCount -= 1;
        if (this.inFlightByKey.get(key) === job) {
          this.inFlightByKey.delete(key);
        }
      });
    this.inFlightByKey.set(key, job);
    return job;
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    const instance = this.worker;
    this.worker = null;
    this.failPending();
    this.inFlightByKey.clear();
    if (instance) {
      await instance.terminate().catch(() => {});
    }
  }
}

function createTokenizerWorkerThread(): ContextTokenizerWorker | null {
  const workerPath = join(dirname(fileURLToPath(import.meta.url)), "context-tokenizer-worker.js");
  if (!existsSync(workerPath)) return null;
  return new Worker(workerPath, { workerData: getCompileCacheWorkerData() });
}

const sharedClient = new ContextTokenizerWorkerClient();

export const countContextTokensInWorker = (prompt: string, history: string): Promise<ContextTokenCounts | null> =>
  sharedClient.count(prompt, history);

export const disposeContextTokenizerWorker = (): Promise<void> => sharedClient.dispose();
