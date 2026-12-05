import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

const ORCHESTRATION_TABLES = [
  "orchestrations",
  "orchestration_waves",
  "orchestration_tasks",
  "orchestration_events",
  "orchestration_task_messages",
  "orchestration_operations",
  "orchestration_effects",
  "orchestration_adoptions",
  "orchestration_cleanup_jobs",
];

const rowCounts = (db: BuildWardenDatabase): Record<string, number> => {
  const raw = new DatabaseSync(db.getFilePath());
  try {
    return Object.fromEntries(
      ORCHESTRATION_TABLES.map((table) => [table, Number((raw.prepare(`select count(*) as c from ${table}`).get() as { c: number }).c)]),
    );
  } finally {
    raw.close();
  }
};

/** A project with a coordinator run that delegated one task, over a real database. */
const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), "bw-project-deletion-orchestration-"));
  dirs.push(dir);
  const repoPath = join(dir, "repo");
  await mkdir(repoPath, { recursive: true });
  const db = new BuildWardenDatabase(join(dir, "state", "state.sqlite"));
  databases.push(db);
  await db.init();
  const provider = db.addProviderAccount({ providerType: "codex-cli", label: "Codex", apiBaseUrl: null, apiKeyRef: "key", configJson: "{}" });
  const model = db.addModel({ providerAccountId: provider.id, modelId: "test", displayName: "Test", config: {}, capabilities: {}, enabled: true });
  const team: OrchestrationTeamSettings = {
    version: 1, maxConcurrentTasks: 4, maxTasksPerOrchestration: 8,
    models: [{ modelId: model.id, enabled: true, maxConcurrent: 4 }],
    roles: [{ id: "researcher", name: "Researcher", description: "Inspects.", eligibleModelIds: [model.id], preferredModelId: model.id, maxConcurrent: 4 }],
  };
  const addOrchestratedProject = (name: string, path: string) => {
    const project = db.addProject({ repoPath: path, baseBranch: "", resolvedName: name, kind: "folder" });
    const runInput = {
      projectId: project.id, providerAccountId: provider.id, modelId: model.id, harnessType: "codex-app-server" as const,
      mode: "code" as const, workspaceType: "local" as const, workspaceVcs: "folder" as const, branchName: "folder", worktreePath: path,
    };
    const coordinator = db.createRun({ ...runInput, prompt: "Coordinate", delegationEnabled: true });
    const child = db.createRun({ ...runInput, prompt: "Inspect", kind: "orchestration-task", parentRunId: coordinator.id, rootRunId: coordinator.id });
    const orchestration = db.createOrchestration({ projectId: project.id, coordinatorRunId: coordinator.id, teamSnapshot: team });
    const wave = db.createOrchestrationWave(orchestration.id);
    const task = db.createOrchestrationTask({
      orchestrationId: orchestration.id, waveId: wave.id, clientTaskId: "inspect", title: "Inspect", prompt: "Inspect",
      roleId: "researcher", modelId: model.id, intent: "inspect", childRunId: child.id,
    });
    db.updateOrchestrationTask(task.id, { status: "running" });
    db.createOrchestrationTaskMessage({ orchestrationId: orchestration.id, taskId: task.id, source: "user", content: "Check the tests too" });
    db.prepareOrchestrationRuntimeEffect({ orchestrationId: orchestration.id, taskId: task.id, kind: "cancel-child", payload: { childRunId: child.id } });
    return { project, coordinator, child, orchestration, wave, task };
  };
  const secrets = { readSecret: async (): Promise<string | null> => null, saveSecret: async () => undefined, deleteSecret: async () => undefined };
  const controller = new AppController(db, secrets, dir,
    { pickProjectDirectory: async () => null, pickIdeExecutable: async () => null, openPathInFileManager: async () => ({ ok: true }), openExternalUrl: async () => ({ ok: true }), launchIdeWithFolder: async () => undefined },
    { killForRunId: () => {} }, new HostEventBus());
  return { dir, db, repoPath, model, controller, addOrchestratedProject };
};

describe("deleting a project with orchestrations", () => {
  it("removes the orchestration rows and files, so the next start has nothing left to recover", async () => {
    const { db, repoPath, controller, addOrchestratedProject } = await fixture();
    const { project, coordinator, orchestration } = addOrchestratedProject("Project", repoPath);
    db.createOrchestrationCleanupJob({ coordinatorRunId: coordinator.id, orchestrationId: orchestration.id, manifest: {} });
    const artifacts = join(getOrchestrationArtifactRoot(db.getFilePath()), orchestration.id);
    await mkdir(join(artifacts, "waves", "wave-1", "baseline"), { recursive: true });
    await writeFile(join(artifacts, "waves", "wave-1", "baseline", "manifest.json"), "{}");
    expect(rowCounts(db)).toMatchObject({ orchestrations: 1, orchestration_tasks: 1, orchestration_task_messages: 1, orchestration_effects: 1 });

    await controller.deleteProject(project.id);

    expect(db.listProjects()).toEqual([]);
    expect(rowCounts(db)).toEqual(Object.fromEntries(ORCHESTRATION_TABLES.map((table) => [table, 0])));
    expect(existsSync(artifacts)).toBe(false);
    expect(existsSync(repoPath)).toBe(true);
    await expect(controller.reconcileOrchestrationsAfterRestart()).resolves.toBeUndefined();
  });

  it("removes the workspace of a task launch that never got a run", async () => {
    const { dir, db, repoPath, controller, addOrchestratedProject } = await fixture();
    const { project, orchestration, task } = addOrchestratedProject("Project", repoPath);
    const workspace = { workspaceType: "copy", workspaceVcs: "folder", branchName: "folder", worktreePath: join(dir, "prepared-child") };
    db.createOrchestrationEffect({ orchestrationId: orchestration.id, taskId: task.id, kind: "launch-child", payload: { workspace, phase: "cleanup" } });
    const discard = vi.spyOn(serviceOf(controller, "runDeletion"), "discardPreparedRunWorkspace").mockResolvedValue(true);

    await controller.deleteProject(project.id);

    expect(discard).toHaveBeenCalledExactlyOnceWith(repoPath, workspace);
    expect(db.listProjects()).toEqual([]);
  });

  it("keeps the orchestrations of other projects", async () => {
    const { dir, db, repoPath, controller, addOrchestratedProject } = await fixture();
    const otherPath = join(dir, "other");
    await mkdir(otherPath, { recursive: true });
    const { project } = addOrchestratedProject("Project", repoPath);
    const other = addOrchestratedProject("Other", otherPath);

    await controller.deleteProject(project.id);

    expect(db.listOrchestrationIdsForProject(project.id)).toEqual([]);
    expect(db.listOrchestrationIdsForProject(other.project.id)).toEqual([other.orchestration.id]);
    expect(db.listOrchestrationTasks(other.orchestration.id)).toHaveLength(1);
    expect(rowCounts(db)).toMatchObject({ orchestrations: 1, orchestration_waves: 1, orchestration_tasks: 1, orchestration_task_messages: 1, orchestration_effects: 1 });
  });

  /** A project with one task running on a linked host and one that waits to be started there. */
  const remoteFixture = async () => {
    const base = await fixture();
    const { db, controller } = base;
    const seeded = base.addOrchestratedProject("Project", base.repoPath);
    const addRemoteTask = (clientTaskId: string, runId: string | null) => db.createOrchestrationTask({
      orchestrationId: seeded.orchestration.id, waveId: seeded.wave.id, clientTaskId, title: clientTaskId, prompt: "Inspect on the host",
      roleId: "researcher", modelId: base.model.id, intent: "inspect",
      remote: { hostId: "host-1", hostLabel: "Build server", projectId: "host-project", modelId: null, runId },
    });
    const running = db.updateOrchestrationTask(addRemoteTask("running", "host-run-1").id, { status: "running" });
    const pending = addRemoteTask("pending", null);
    vi.spyOn(serviceOf(controller, "orchestrationCoordinator"), "maybeWakeOrchestrationCoordinator").mockResolvedValue(undefined);
    return { ...base, ...seeded, running, pending, remote: serviceOf(controller, "orchestrationRemote"), hosts: serviceOf(controller, "linkedHosts") };
  };

  it("starts no task on a linked host while the project is being deleted", async () => {
    const { db, controller, project, pending, remote, hosts } = await remoteFixture();
    const callHostTool = vi.spyOn(hosts, "callHostTool").mockImplementation(async (_hostId, name) => {
      // The poll reaches the waiting task while the deletion waits for the host's answer.
      if (name === "cancel_run") await remote.startRemoteTask(pending.id);
      return { run: { id: "host-run-2" } };
    });

    await controller.deleteProject(project.id);

    expect(callHostTool.mock.calls.map(([, name]) => name)).toEqual(["cancel_run"]);
    expect(db.listProjects()).toEqual([]);
  });

  it("lets tasks start on a linked host again after a deletion that failed", async () => {
    const { db, controller, project, pending, remote, hosts } = await remoteFixture();
    const callHostTool = vi.spyOn(hosts, "callHostTool").mockRejectedValue(new Error("Build server is not reachable."));
    await expect(controller.deleteProject(project.id)).rejects.toThrow("Build server is not reachable.");
    expect(db.getOrchestrationTask(pending.id).status).toBe("pending");

    await remote.startRemoteTask(pending.id);

    expect(callHostTool.mock.calls.map(([, name]) => name)).toEqual(["cancel_run", "start_run"]);
  });

  it("keeps the project while a linked host cannot confirm that its run stopped", async () => {
    const { db, repoPath, controller, addOrchestratedProject } = await fixture();
    const { project, coordinator, orchestration, wave, model } = { ...addOrchestratedProject("Project", repoPath), model: db.listModels()[0] };
    const remoteTask = db.createOrchestrationTask({
      orchestrationId: orchestration.id, waveId: wave.id, clientTaskId: "remote", title: "Remote", prompt: "Inspect on the host",
      roleId: "researcher", modelId: model.id, intent: "inspect",
      remote: { hostId: "host-1", hostLabel: "Build server", projectId: null, modelId: null, runId: "host-run-1" },
    });
    db.updateOrchestrationTask(remoteTask.id, { status: "running" });
    const remote = serviceOf(controller, "orchestrationRemote");
    vi.spyOn(remote, "stopUnsavedHostRun").mockResolvedValue(undefined);
    const cancelRemoteRun = vi.spyOn(remote, "cancelRemoteRun").mockRejectedValue(new Error("Build server is not reachable."));

    await expect(controller.deleteProject(project.id)).rejects.toThrow("Build server is not reachable.");

    expect(cancelRemoteRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: remoteTask.id }));
    expect(db.listProjects().map((entry) => entry.id)).toEqual([project.id]);
    expect(db.getRun(coordinator.id).prompt).toBe("Coordinate");
    expect(db.listOrchestrationTasks(orchestration.id)).toHaveLength(2);
  });
});
