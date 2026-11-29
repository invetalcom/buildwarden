import { stopWorkerAfterCleanup } from "../worker-shutdown";
import { AppService } from "./app-service";
import { ACTIVE_RUN_STATUSES } from "./app-service-constants";
import type { RunStartAttempt } from "./run-start-cancelled";
import { type ActiveWorker, ActiveWorkerMap } from "./worker-payloads";

/** Tracks the live run and chat worker threads and stops them. */
export class ActiveWorkers extends AppService<
  | "automations"
  | "automationWorkflows"
  | "processes"
  | "projectLab"
  | "projectLoops"
  | "providerRuntime"
  | "runEvents"
  | "titles"
> {
  readonly runWorkers = new ActiveWorkerMap(() => this.handleActiveWorkersChanged());
  agentWorkersStopping = false;
  private agentWorkerShutdown: Promise<void> | null = null;
  readonly chatWorkers = new ActiveWorkerMap(() => this.handleActiveWorkersChanged());
  /** Starts that are preparing a turn and have not registered a worker yet. */
  private readonly runStarts = new Map<string, RunStartAttempt>();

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
      this.requestRunWorkerStop(active);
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

  requestRunWorkerStop(active: ActiveWorker): void {
    active.cancelled = true;
    for (const [runId, entry] of this.runWorkers) {
      if (entry === active) this.lifecycle.onRunBrowserActive?.(runId, false);
    }
    active.verificationAbortController?.abort();
    active.worker.postMessage({ type: "cancel" });
  }
}
