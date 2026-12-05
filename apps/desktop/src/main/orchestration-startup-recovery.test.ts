import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildWardenDatabase } from "@buildwarden/db";
import type { OrchestrationTeamSettings } from "@buildwarden/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppController } from "./app-controller";
import { serviceOf } from "./controller-test-internals";
import { HostEventBus } from "./host-events";
import { getOrchestrationArtifactRoot } from "./orchestration-workspace";

const dirs: string[] = [];
const databases: BuildWardenDatabase[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) await db.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Two coordinator runs with one running task each, as the database holds them when the app starts. */
const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), "bw-orchestration-startup-"));
  dirs.push(dir);
  const repoPath = join(dir, "repo");
  await mkdir(repoPath, { recursive: true });
  const db = new BuildWardenDatabase(join(dir, "state", "state.sqlite"));
  databases.push(db);
  await db.init();
  const project = db.addProject({ repoPath, baseBranch: "", resolvedName: "Project", kind: "folder" });
  const provider = db.addProviderAccount({ providerType: "codex-cli", label: "Codex", apiBaseUrl: null, apiKeyRef: "key", configJson: "{}" });
  const model = db.addModel({ providerAccountId: provider.id, modelId: "test", displayName: "Test", config: {}, capabilities: {}, enabled: true });
  const team: OrchestrationTeamSettings = {
    version: 1, maxConcurrentTasks: 4, maxTasksPerOrchestration: 8,
    models: [{ modelId: model.id, enabled: true, maxConcurrent: 4 }],
    roles: [{ id: "researcher", name: "Researcher", description: "Inspects.", eligibleModelIds: [model.id], preferredModelId: model.id, maxConcurrent: 4 }],
  };
  const runInput = {
    projectId: project.id, providerAccountId: provider.id, modelId: model.id, harnessType: "codex-app-server" as const,
    mode: "code" as const, workspaceType: "local" as const, workspaceVcs: "folder" as const, branchName: "folder", worktreePath: repoPath,
  };
  const addOrchestration = (name: string) => {
    const coordinator = db.createRun({ ...runInput, prompt: `Coordinate ${name}`, delegationEnabled: true });
    db.updateRunStatus(coordinator.id, "completed");
    const child = db.createRun({ ...runInput, prompt: "Inspect", kind: "orchestration-task", parentRunId: coordinator.id, rootRunId: coordinator.id });
    const orchestration = db.createOrchestration({ projectId: project.id, coordinatorRunId: coordinator.id, teamSnapshot: team });
    const wave = db.createOrchestrationWave(orchestration.id);
    const created = db.createOrchestrationTask({
      orchestrationId: orchestration.id, waveId: wave.id, clientTaskId: name, title: name, prompt: "Inspect",
      roleId: "researcher", modelId: model.id, intent: "inspect", childRunId: child.id,
    });
    const task = db.updateOrchestrationTask(created.id, { status: "running" });
    // The child ended while the app was closed: the recovery has to record that on the task.
    db.updateRunStatus(child.id, "failed", { errorMessage: `${name} failed.` });
    return { coordinator, child, orchestration, wave, task };
  };
  const first = addOrchestration("first");
  const second = addOrchestration("second");
  const secrets = { readSecret: async (): Promise<string | null> => null, saveSecret: async () => undefined, deleteSecret: async () => undefined };
  const controller = new AppController(db, secrets, dir,
    { pickProjectDirectory: async () => null, pickIdeExecutable: async () => null, openPathInFileManager: async () => ({ ok: true }), openExternalUrl: async () => ({ ok: true }), launchIdeWithFolder: async () => undefined },
    { killForRunId: () => {} }, new HostEventBus());
  // No test here may start a coordinator turn.
  vi.spyOn(serviceOf(controller, "orchestrationCoordinator"), "maybeWakeOrchestrationCoordinator").mockResolvedValue(undefined);
  return { dir, db, model, controller, first, second };
};

describe("orchestration recovery at startup", () => {
  it.each(["first", "second"] as const)("still recovers the other orchestration when the %s one fails", async (failing) => {
    const { db, controller, first, second } = await fixture();
    const broken = failing === "first" ? first : second;
    const healthy = failing === "first" ? second : first;
    const results = serviceOf(controller, "orchestrationResults");
    vi.spyOn(results, "resumePendingOrchestrationEffects").mockImplementation(async (orchestrationId: string) => {
      if (orchestrationId === broken.orchestration.id) throw new Error("The saved effect is unreadable.");
    });

    await expect(controller.reconcileOrchestrationsAfterRestart()).resolves.toBeUndefined();

    expect(db.getOrchestrationTask(healthy.task.id)).toMatchObject({ status: "failed", attentionReason: `${failing === "first" ? "second" : "first"} failed.` });
    expect(db.getOrchestrationTask(broken.task.id).status).toBe("running");
  });

  it("removes an orchestration whose coordinator run is gone and recovers the others", async () => {
    const { db, controller, first, second } = await fixture();
    const artifacts = join(getOrchestrationArtifactRoot(db.getFilePath()), first.orchestration.id);
    await mkdir(join(artifacts, "waves", "wave-1"), { recursive: true });
    await writeFile(join(artifacts, "waves", "wave-1", "manifest.json"), "{}");
    db.deleteRun(first.coordinator.id);
    expect(db.listOrchestrationIdsWithoutCoordinator()).toEqual([first.orchestration.id]);

    await expect(controller.reconcileOrchestrationsAfterRestart()).resolves.toBeUndefined();

    expect(db.listOrchestrationIdsWithoutCoordinator()).toEqual([]);
    expect(db.listOrchestrationTasks(first.orchestration.id)).toEqual([]);
    expect(existsSync(artifacts)).toBe(false);
    // The task's run is an ordinary run that stays listed.
    expect(db.getRun(first.child.id).status).toBe("failed");
    expect(db.getOrchestrationTask(second.task.id)).toMatchObject({ status: "failed", attentionReason: "second failed." });
  });

  it("leaves an orchestration without coordinator to its pending cleanup job", async () => {
    const { dir, db, controller, first } = await fixture();
    const leftover = join(dir, "leftover-workspace");
    await mkdir(leftover, { recursive: true });
    db.createOrchestrationCleanupJob({
      coordinatorRunId: first.coordinator.id, orchestrationId: first.orchestration.id,
      manifest: { runIds: [first.coordinator.id, first.child.id], ownedDirectories: [leftover] },
    });
    db.deleteRun(first.coordinator.id);

    await controller.reconcileOrchestrationsAfterRestart();

    // The job could not finish while its folder exists, so its rows must stay for the retry.
    expect(db.listOrchestrationIdsWithoutCoordinator()).toEqual([first.orchestration.id]);
    expect(db.listOrchestrationTasks(first.orchestration.id)).toHaveLength(1);
    expect(db.listPendingOrchestrationCleanupJobs()).toHaveLength(1);
  });

  it("removes the workspace of an unfinished task launch before the orchestration without coordinator goes", async () => {
    const { dir, db, controller, first } = await fixture();
    const workspace = { workspaceType: "copy", workspaceVcs: "folder", branchName: "folder", worktreePath: join(dir, "prepared-child") };
    // The only record of a workspace that was prepared for a child run that never came to exist.
    const launch = db.createOrchestrationEffect({
      orchestrationId: first.orchestration.id, taskId: first.task.id, kind: "launch-child", payload: { workspace, phase: "cleanup" },
    });
    db.deleteRun(first.coordinator.id);
    const discard = vi.spyOn(serviceOf(controller, "runDeletion"), "discardPreparedRunWorkspace").mockResolvedValue(false);

    await expect(controller.reconcileOrchestrationsAfterRestart()).resolves.toBeUndefined();

    // While the workspace cannot be removed, its record has to stay for the next start.
    expect(db.listOrchestrationIdsWithoutCoordinator()).toEqual([first.orchestration.id]);
    expect(db.listPendingOrchestrationEffects({ kind: "launch-child" }).map((effect) => effect.id)).toEqual([launch.id]);

    discard.mockResolvedValue(true);
    await controller.reconcileOrchestrationsAfterRestart();

    expect(discard).toHaveBeenLastCalledWith(db.listProjects()[0].repoPath, workspace);
    expect(db.listOrchestrationIdsWithoutCoordinator()).toEqual([]);
    expect(db.listPendingOrchestrationEffects({ kind: "launch-child" })).toEqual([]);
  });

  it("keeps an orchestration without coordinator while a linked host cannot confirm the stop", async () => {
    const { db, model, controller, first } = await fixture();
    const remoteTask = db.createOrchestrationTask({
      orchestrationId: first.orchestration.id, waveId: first.wave.id, clientTaskId: "remote", title: "Remote", prompt: "Inspect on the host",
      roleId: "researcher", modelId: model.id, intent: "inspect",
      remote: { hostId: "host-1", hostLabel: "Build server", projectId: null, modelId: null, runId: "host-run-1" },
    });
    db.updateOrchestrationTask(remoteTask.id, { status: "running" });
    db.deleteRun(first.coordinator.id);
    const remote = serviceOf(controller, "orchestrationRemote");
    vi.spyOn(remote, "resumeRemoteTasks").mockImplementation(() => undefined);
    const cancelRemoteRun = vi.spyOn(remote, "cancelRemoteRun").mockRejectedValue(new Error("Build server is not reachable."));

    await expect(controller.reconcileOrchestrationsAfterRestart()).resolves.toBeUndefined();
    expect(db.listOrchestrationIdsWithoutCoordinator()).toEqual([first.orchestration.id]);

    cancelRemoteRun.mockResolvedValue(undefined);
    await controller.reconcileOrchestrationsAfterRestart();
    expect(cancelRemoteRun).toHaveBeenCalledTimes(2);
    expect(db.listOrchestrationIdsWithoutCoordinator()).toEqual([]);
  });
});
