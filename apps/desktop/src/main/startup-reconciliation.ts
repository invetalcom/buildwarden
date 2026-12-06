import type { AppController } from "./app-controller";

type StartupController = Pick<
  AppController,
  | "migrateProjectBaseBranches"
  | "reconcileOrphanedActiveSessions"
  | "reconcileOrchestrationsAfterRestart"
  | "startHistorySearchBackfill"
  | "reconcileCouncilAfterRestart"
  | "resumeActiveProjectLoops"
>;

type StartupLog = (message: string, metadata: Record<string, unknown>) => void;

const runStartupStep = async (
  logError: StartupLog,
  failure: string,
  action: () => Promise<void> | void,
): Promise<boolean> => {
  try {
    await action();
    return true;
  } catch (error) {
    logError(failure, { error });
    return false;
  }
};

/**
 * Fast critical startup reconciliation that must finish before the first snapshot is served so
 * interrupted runs/chats do not render as active without a worker.
 */
export const reconcileCriticalStartupState = async (
  controller: StartupController,
  logError: StartupLog,
): Promise<boolean> => {
  await runStartupStep(logError, "Failed to migrate project base branches during startup.", () =>
    controller.migrateProjectBaseBranches(),
  );
  return runStartupStep(
    logError,
    "Failed to reconcile interrupted runs and chats during startup; orchestrations, council rounds and active loops were not resumed.",
    () => controller.reconcileOrphanedActiveSessions(),
  );
};

/**
 * Heavier startup reconciliation (orchestrations, WAL checkpoints, history search backfill,
 * council rounds, active loops) that can run after the first snapshot is served.
 */
export const reconcileDeferredStartupState = async (
  controller: StartupController,
  logError: StartupLog,
  runsReconciled: boolean,
): Promise<void> => {
  if (runsReconciled) {
    await runStartupStep(logError, "Failed to reconcile orchestrations during startup.", () =>
      controller.reconcileOrchestrationsAfterRestart(),
    );
  }
  await runStartupStep(logError, "Failed to start the history search backfill during startup.", () =>
    controller.startHistorySearchBackfill(),
  );
  if (!runsReconciled) return;
  await runStartupStep(logError, "Failed to reconcile council rounds during startup.", () =>
    controller.reconcileCouncilAfterRestart(),
  );
  await runStartupStep(logError, "Failed to resume active loops during startup.", () =>
    controller.resumeActiveProjectLoops(),
  );
};

/**
 * Brings state left by the previous session up to date. Each step runs on its own, so one that
 * fails does not skip the others. Orchestrations, council rounds and loops read run statuses, so
 * they wait for interrupted runs to be marked terminal: resuming a loop before that could leave its
 * runner waiting forever on a "running" iteration run that has no worker.
 */
export const reconcileStartupState = async (controller: StartupController, logError: StartupLog): Promise<void> => {
  const runsReconciled = await reconcileCriticalStartupState(controller, logError);
  await reconcileDeferredStartupState(controller, logError, runsReconciled);
};
