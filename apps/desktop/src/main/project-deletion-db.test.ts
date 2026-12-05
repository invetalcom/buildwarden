import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BuildWardenDatabase } from "@buildwarden/db";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const databases: BuildWardenDatabase[] = [];

const openDatabase = async (): Promise<BuildWardenDatabase> => {
  const directory = mkdtempSync(join(tmpdir(), "buildwarden-project-deletion-"));
  tempDirs.push(directory);
  const database = new BuildWardenDatabase(join(directory, "buildwarden.sqlite"));
  await database.init();
  databases.push(database);
  return database;
};

afterEach(async () => {
  for (const database of databases.splice(0)) {
    await database.close();
  }
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const seedProject = (db: BuildWardenDatabase, repoPath = "C:\\deletion-repo") => {
  const project = db.addProject({ repoPath, baseBranch: "main", resolvedName: "Deletion Repo" });
  const provider = db.addProviderAccount({ providerType: "ai-sdk", label: "AI SDK", apiBaseUrl: null, apiKeyRef: "", configJson: "{}" });
  const model = db.addModel({ providerAccountId: provider.id, modelId: "model", displayName: "Model", config: {}, capabilities: {} });
  const run = db.createRun({
    projectId: project.id,
    providerAccountId: provider.id,
    modelId: model.id,
    harnessType: "ai-sdk",
    mode: "code",
    workspaceType: "local",
    prompt: "Implement the idea",
    branchName: "run",
    worktreePath: project.repoPath,
  });
  db.appendRunStep(run.id, "output", "Agent output", "Done");
  return { project, model, run };
};

const addLabThread = (db: BuildWardenDatabase, projectId: string, implementationRunId: string) => {
  const thread = db.createProjectLabThread({
    projectId,
    kind: "implementation",
    mode: "new-feature",
    status: "completed",
    origin: "manual",
    title: "Idea",
    summary: "An idea that was implemented",
    implementationRunId,
  });
  db.appendProjectLabEvent({ threadId: thread.id, role: "implementation", label: "Idea", content: "Discussion" });
  return thread;
};

const count = (db: BuildWardenDatabase, sql: string, ...params: string[]): number => {
  const raw = new DatabaseSync(db.getFilePath());
  try {
    return Number((raw.prepare(sql).get(...params) as { c: number }).c);
  } finally {
    raw.close();
  }
};

describe("deleting projects and runs with Lab threads", () => {
  it("deletes a project whose Lab thread has an implementation run", async () => {
    const db = await openDatabase();
    const { project, run } = seedProject(db);
    addLabThread(db, project.id, run.id);

    db.deleteProject(project.id);

    expect(db.listProjects()).toEqual([]);
    expect(count(db, "select count(*) as c from runs where project_id = ?", project.id)).toBe(0);
    expect(count(db, "select count(*) as c from run_steps where run_id = ?", run.id)).toBe(0);
    expect(count(db, "select count(*) as c from project_lab_threads where project_id = ?", project.id)).toBe(0);
    expect(count(db, "select count(*) as c from project_lab_events")).toBe(0);
  });

  it("deletes a run that a Lab thread implemented and keeps the thread", async () => {
    const db = await openDatabase();
    const { project, run } = seedProject(db);
    const thread = addLabThread(db, project.id, run.id);

    db.deleteRun(run.id);

    expect(() => db.getRun(run.id)).toThrow("Run not found");
    expect(db.getProjectLabThread(thread.id).implementationRunId).toBeNull();
  });

  it("keeps the whole project when one statement of the deletion fails", async () => {
    const db = await openDatabase();
    const { project, run } = seedProject(db);
    const other = seedProject(db, "C:\\other-repo");
    // A thread of another project that refers to this project's run blocks the deletion of that run.
    addLabThread(db, other.project.id, run.id);

    expect(() => db.deleteProject(project.id)).toThrow(/FOREIGN KEY/);

    expect(db.listProjects().map((entry) => entry.id)).toContain(project.id);
    expect(db.getRunSteps(run.id)).toHaveLength(1);
    expect(db.getRun(run.id).prompt).toBe("Implement the idea");
  });
});
