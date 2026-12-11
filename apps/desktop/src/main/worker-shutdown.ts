import type { Worker } from "node:worker_threads";

/** How long a provider may take to end its turn after a stop before its worker is destroyed. */
const WORKER_STOP_TIMEOUT_MS = 12_000;
/** How long `onTimeout` may delay that further. Reading the process table can take much longer. */
const TIMEOUT_CLEANUP_WAIT_MS = 5_000;

/**
 * Let provider finally blocks reap their subprocesses before destroying the worker. A worker that
 * does not finish in time never ran those blocks, so `onTimeout` may end its subprocesses instead.
 * The worker is destroyed once `onTimeout` is done or has had a while; it may go on after that.
 */
/** Settles like `work`, or after `ms`; an error after that is dropped, as nobody waits for it any more. */
const waitAtMost = (work: Promise<void>, ms: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  work.catch(() => undefined);
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

export async function stopWorkerAfterCleanup(
  worker: Worker,
  requestStop: () => void,
  onTimeout?: () => Promise<void>,
): Promise<void> {
  if (worker.threadId === -1) return;
  let timedOut = false;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      worker.off("message", onMessage);
      worker.off("exit", finish);
      worker.off("error", finish);
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const onMessage = (message: unknown) => {
      if (typeof message !== "object" || message === null || !("type" in message)) return;
      // These terminal messages are sent only after harness.run has settled,
      // including its awaited provider cleanup.
      if (message.type === "done" || message.type === "error") finish();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, WORKER_STOP_TIMEOUT_MS);
    worker.on("message", onMessage);
    worker.once("exit", finish);
    worker.once("error", finish);
    try { requestStop(); } catch (error) { cleanup(); reject(error); }
  }).finally(async () => {
    // A broken message port must not skip the last-resort worker cleanup.
    try {
      if (timedOut && onTimeout) await waitAtMost(onTimeout(), TIMEOUT_CLEANUP_WAIT_MS);
    } finally {
      await worker.terminate();
    }
  });
}
