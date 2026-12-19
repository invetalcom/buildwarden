import type { Worker } from "node:worker_threads";
import { stopWorkerAfterCleanup } from "../worker-shutdown";
import { AppService } from "./app-service";
import { ACTIVE_RUN_STATUSES } from "./app-service-constants";
import type { RunStartAttempt } from "./run-start-cancelled";
import { type ActiveWorker, ActiveWorkerMap } from "./worker-payloads";

/** Tracks the live run and chat worker threads and stops them. */
export class ActiveWorkers extends AppService<
  | "automations"
  | "automationWorkflows"
  | "chatWorkerHost"
  | "processes"
  | "projectLab"
  | "projectLoops"
  | "providerRuntime"
  | "runEvents"
  | "runWorkerHost"
  | "titles"
> {
  readonly runWorkers = new ActiveWorkerMap(() => this.handleActiveWorkersChanged());
  agentWorkersStopping = false;
  private agentWorkerShutdown: Promise<void> | null = null;
  readonly chatWorkers = new ActiveWorkerMap(() => this.handleActiveWorkersChanged());
  /** Starts that are preparing a turn and have not registered a worker yet. */
  private readonly runStarts = new Map<string, RunStartAttempt>();
  /** Workers that were told to stop and are ended when they do not. */
  private readonly stoppingRunWorkers = new WeakSet<Worker>();
  /** Stops of workers that were already taken out of their map, until each settles. */
  private readonly detachedWorkerStops = new Set<Promise<void>>();
  /** Runs whose resources are being removed, with the number of removals that hold each. */
  private readonly runsBeingRemoved = new Map<string, number>();

  /**
   * Keeps new turns of the run from starting until the returned handle is disposed. A deletion holds
   * it for its whole lifetime, so a follow-up cannot start between stopping the worker and the cleanup.
   */
  holdRunRemoval(runId: string): Disposable {
    this.runsBeingRemoved.set(runId, (this.runsBeingRemoved.get(runId) ?? 0) + 1);
    let released = false;
    return {
      [Symbol.dispose]: () => {
        if (released) return;
        released = true;
        const holds = (this.runsBeingRemoved.get(runId) ?? 1) - 1;
        if (holds > 0) this.runsBeingRemoved.set(runId, holds);
        else this.runsBeingRemoved.delete(runId);
      },
    };
  }

  handleActiveWorkersChanged(): void {
    this.services.providerRuntime.providerCliUpdateServiceInstance?.refreshUsage();
    this.lifecycle.onAgentActivityChanged?.(this.runWorkers.size > 0 || this.chatWorkers.size > 0 || this.services.providerRuntime.providerCliStartReservations.size > 0);
  }

  getActiveSessionCounts(): { runs: number; chats: number } {
    return { runs: this.runWorkers.size, chats: this.chatWorkers.size };
  }

  requireAgentWorkersAvailable(): void {
    if (this.agentWorkersStopping) throw new Error("BuildWarden is shutting down. New agent work cannot start.");
  }

  /** Drain provider cleanup before Electron exits; retain checkpoints for startup recovery. */
  stopAgentWorkers(): Promise<void> {
    if (this.agentWorkerShutdown) return this.agentWorkerShutdown;
    this.agentWorkersStopping = true;
    this.services.processes.ownedProcessRegistryInstance?.dispose();
    const titleShutdown = this.services.titles.sessionTitleServiceInstance?.stop();
    if (this.services.automations.automationSchedulerTimer) clearInterval(this.services.automations.automationSchedulerTimer);
    this.services.automations.automationSchedulerTimer = null;
    this.services.automationWorkflows.stopWorkflowTimers();
    const runs = [...this.runWorkers.entries()];
    const chats = [...this.chatWorkers.entries()];
    // Invalidate callbacks before cancellation can synchronously deliver terminal messages.
    for (const [id, active] of runs) {
      active.cancelled = true;
      this.runWorkers.delete(id);
    }
    for (const [id, active] of chats) {
      active.cancelled = true;
      this.chatWorkers.delete(id);
    }
    this.agentWorkerShutdown = Promise.allSettled([
      titleShutdown ?? Promise.resolve(),
      this.services.chatWorkerHost.disposeIdleChatWorkers(),
      this.services.runWorkerHost.disposeIdleRunWorkers(),
      ...runs.map(([, active]) => stopWorkerAfterCleanup(active.worker, () => this.requestRunWorkerStop(active))),
      ...chats.map(([, active]) => stopWorkerAfterCleanup(active.worker, () => active.worker.postMessage({ type: "cancel" }))),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") this.logControllerError("Agent worker did not stop cleanly during shutdown.", result.reason);
      }
    });
    return this.agentWorkerShutdown;
  }

  /**
   * Begins an attempt to start a turn of the run. One attempt may be pending per run. A stopped one
   * may be replaced by a new start, but it stays cancelled and never launches its worker.
   */
  beginRunStart(runId: string): RunStartAttempt {
    if (this.runsBeingRemoved.has(runId)) throw new Error("The run is being deleted.");
    const pending = this.runStarts.get(runId);
    if (pending && !pending.cancelled) throw new Error("This run is already starting.");
    const attempt: RunStartAttempt = {
      runId,
      cancelled: false,
      [Symbol.dispose]: () => {
        if (this.runStarts.get(runId) === attempt) this.runStarts.delete(runId);
      },
    };
    this.runStarts.set(runId, attempt);
    return attempt;
  }

  /** Cancels the run's start that is still preparing, if any, so it launches no worker. Records nothing. */
  cancelRunStart(runId: string): void {
    const starting = this.runStarts.get(runId);
    if (starting) starting.cancelled = true;
  }

  /**
   * Stops a run's worker. With `includeStarting`, a start that is still preparing, and so has no
   * worker yet, is cancelled too: the worker host does not launch a worker for that attempt. A run
   * that reads active with neither a worker nor a start is marked cancelled as well.
   */
  async cancelRunWorker(runId: string, options: { includeStarting?: boolean } = {}): Promise<void> {
    const active = this.runWorkers.get(runId);
    const starting = this.runStarts.get(runId);

    if (active) {
      this.stopRunWorker(runId, active, () => this.requestRunWorkerStop(active));
    } else if (!options.includeStarting) {
      return;
    } else if (starting) {
      this.cancelRunStart(runId);
    } else if (!ACTIVE_RUN_STATUSES.has(this.db.getRun(runId).status)) {
      return;
    }

    this.db.updateRunStatus(runId, "cancelled", { errorMessage: "Run cancelled by user." });
    await this.services.runEvents.appendRunEvent(runId, "status", "Run cancelled", "Cancellation requested.");
    const run = this.db.getRun(runId);
    if (run.kind === "lab-implementation") {
      this.services.projectLab.cancelProjectLabImplementation(run, "The implementation run was cancelled by the user.");
    }
    if (run.kind === "loop-iteration") {
      const iteration = this.db.getProjectLoopIterationByRunId(runId);
      if (iteration) {
        // Cancelling a loop's implementation run means stopping the whole loop.
        await this.services.projectLoops.loopRunner.cancelLoop(iteration.loopId).catch((error) => {
          this.logControllerError("Could not cancel the loop after its run was cancelled.", error, { runId, loopId: iteration.loopId });
        });
      }
    }
    this.services.runEvents.emitEvent({
      runId,
      type: "status",
      title: "Run cancelled",
      content: "Cancellation requested.",
      createdAt: new Date().toISOString(),
    });
  }

  /**
   * Tells a run's worker to stop without waiting for it. A worker whose agent does not stop in time
   * is ended, because the run takes no follow-up while its worker is registered.
   */
  stopRunWorker(runId: string, active: ActiveWorker, requestStop: () => void): void {
    // Asked here and not by the helper below, which skips a worker that already exited while its turn still settles.
    requestStop();
    if (this.stoppingRunWorkers.has(active.worker)) return;
    this.stoppingRunWorkers.add(active.worker);
    // Called when the stop timed out. The turn may still settle while the agents are ended, and a follow-up
    // may start, so only the agents this worker spawned are ended.
    const endAgent = () => this.services.processes.endAgentProcesses({ kind: "run", id: runId }, active.worker);
    void stopWorkerAfterCleanup(active.worker, () => undefined, endAgent).catch((error) =>
      this.logControllerError("Could not stop a run worker cleanly.", error, { runId }));
  }

  /**
   * Stops a worker that its caller takes out of the run or chat map. The worker no longer counts as
   * active, but it may still be cleaning up; `hasStoppingWorkers` stays true until it has stopped.
   */
  stopDetachedWorker(worker: Worker, requestStop: () => void): Promise<void> {
    const stopped = stopWorkerAfterCleanup(worker, requestStop);
    this.detachedWorkerStops.add(stopped);
    void stopped.then(() => this.detachedWorkerStops.delete(stopped), () => this.detachedWorkerStops.delete(stopped));
    return stopped;
  }

  /** Whether a detached worker has not finished stopping yet. */
  hasStoppingWorkers(): boolean {
    return this.detachedWorkerStops.size > 0;
  }

  requestRunWorkerStop(active: ActiveWorker): void {
    active.cancelled = true;
    for (const [runId, entry] of this.runWorkers) {
      if (entry === active) this.lifecycle.onRunBrowserActive?.(runId, false);
    }
    active.verificationAbortController?.abort();
    active.worker.postMessage({ type: "cancel" });
  }
}
