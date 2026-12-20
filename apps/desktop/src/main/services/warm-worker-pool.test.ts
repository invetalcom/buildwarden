import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { WarmWorkerPool } from "./warm-worker-pool";

class FakeWorker extends EventEmitter {
  threadId: number;
  terminate = vi.fn(async () => 0);
  postMessage = vi.fn();

  constructor(threadId: number) {
    super();
    this.threadId = threadId;
  }
}

describe("WarmWorkerPool", () => {
  it("does not pool workers that have already exited (threadId <= 0)", async () => {
    const pool = new WarmWorkerPool(2, 60_000);
    const exited = new FakeWorker(-1);
    await pool.release(exited as unknown as Worker, true);
    expect(exited.terminate).toHaveBeenCalledTimes(1);

    const alive = new FakeWorker(7);
    await pool.release(alive as unknown as Worker, true);
    expect(alive.terminate).not.toHaveBeenCalled();

    // Simulate the worker exiting without emitting before acquire inspects it.
    alive.threadId = -1;
    const second = new FakeWorker(8);
    await pool.release(second as unknown as Worker, true);

    const acquired = pool.acquire("unused", {}, {});
    expect(acquired.reused).toBe(true);
    expect(acquired.worker).toBe(second);

    await pool.disposeAll();
  });
});
