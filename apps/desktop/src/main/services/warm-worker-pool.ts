import { Worker } from "node:worker_threads";

const DEFAULT_MAX_IDLE_WORKERS = 2;
const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;

interface IdleWorkerEntry {
  worker: Worker;
  timer: ReturnType<typeof setTimeout>;
  onError: () => void;
  onExit: () => void;
}

/**
 * Reuses cleanly finished Node worker threads so subsequent chat and run turns skip
 * V8 isolate startup, runtime evaluation, and provider/tokenizer module loading.
 */
export class WarmWorkerPool {
  private readonly idle: IdleWorkerEntry[] = [];
  private disposed = false;

  constructor(
    private readonly maxIdle = DEFAULT_MAX_IDLE_WORKERS,
    private readonly idleTtlMs = DEFAULT_IDLE_TTL_MS,
  ) {}

  acquire(
    workerPath: string,
    baseWorkerData: Record<string, unknown>,
    request: unknown,
  ): { worker: Worker; reused: boolean } {
    while (this.idle.length > 0) {
      const entry = this.idle.pop()!;
      this.detachIdleEntry(entry);
      if (this.isAlivePoolableWorker(entry.worker)) {
        return { worker: entry.worker, reused: true };
      }
      void entry.worker.terminate().catch(() => undefined);
    }
    const worker = new Worker(workerPath, {
      workerData: {
        ...baseWorkerData,
        pooled: true,
        acknowledgeChunks: true,
        request,
      },
    });
    return { worker, reused: false };
  }

  async release(worker: Worker, reusable: boolean): Promise<void> {
    if (!reusable || !this.isAlivePoolableWorker(worker) || this.disposed || this.idle.length >= this.maxIdle) {
      await worker.terminate().catch(() => undefined);
      return;
    }
    const entry: IdleWorkerEntry = {
      worker,
      timer: setTimeout(() => {
        this.evict(entry);
        void worker.terminate().catch(() => undefined);
      }, this.idleTtlMs),
      onError: () => {
        this.evict(entry);
        void worker.terminate().catch(() => undefined);
      },
      onExit: () => {
        this.evict(entry);
      },
    };
    entry.timer.unref?.();
    worker.once("error", entry.onError);
    worker.once("exit", entry.onExit);
    this.idle.push(entry);
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const entries = this.idle.splice(0);
    await Promise.allSettled(
      entries.map(async (entry) => {
        this.detachIdleEntry(entry);
        try {
          entry.worker.postMessage({ type: "shutdown" });
        } catch {
          // Worker may already be closing.
        }
        await entry.worker.terminate().catch(() => undefined);
      }),
    );
  }

  private isAlivePoolableWorker(worker: Worker): boolean {
    const threadId = (worker as { threadId?: unknown }).threadId;
    return typeof worker.off === "function" && typeof threadId === "number" && threadId > 0;
  }

  private evict(target: IdleWorkerEntry): void {
    const index = this.idle.indexOf(target);
    if (index >= 0) this.idle.splice(index, 1);
    this.detachIdleEntry(target);
  }

  private detachIdleEntry(entry: IdleWorkerEntry): void {
    clearTimeout(entry.timer);
    entry.worker.off("error", entry.onError);
    entry.worker.off("exit", entry.onExit);
  }
}
