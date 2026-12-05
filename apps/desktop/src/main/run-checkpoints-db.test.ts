import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildWardenDatabase } from "@buildwarden/db";
import { afterEach, describe, expect, it } from "vitest";
import { markDatabaseAsEarlierBuild } from "./__fixtures__/legacy-database";

const tempDirs: string[] = [];
const databases: BuildWardenDatabase[] = [];

const openDatabase = async (path: string): Promise<BuildWardenDatabase> => {
  const database = new BuildWardenDatabase(path);
  await database.init();
  databases.push(database);
  return database;
};

const makeDatabasePath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "buildwarden-run-checkpoints-"));
  tempDirs.push(directory);
  return join(directory, "buildwarden.sqlite");
};

afterEach(async () => {
  for (const database of databases.splice(0)) {
    await database.close();
  }
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const seedRun = (db: BuildWardenDatabase): string => {
  const project = db.addProject({ repoPath: "C:\\checkpoint-repo", baseBranch: "main", resolvedName: "Checkpoint Repo" });
  const provider = db.addProviderAccount({ providerType: "ai-sdk", label: "AI SDK", apiBaseUrl: null, apiKeyRef: "", configJson: "{}" });
  const model = db.addModel({ providerAccountId: provider.id, modelId: "model", displayName: "Model", config: {}, capabilities: {} });
  return db.createRun({
    projectId: project.id,
    providerAccountId: provider.id,
    modelId: model.id,
    harnessType: "ai-sdk",
    mode: "code",
    workspaceType: "local",
    prompt: "run",
    branchName: "run",
    worktreePath: project.repoPath,
  }).id;
};

const checkpointJson = JSON.stringify({ round: 3, memo: "Resume here", messages: [{ role: "tool", content: "conversation" }] });

describe("run checkpoints", () => {
  it("keeps a checkpoint out of the settings and the snapshot", async () => {
    const db = await openDatabase(makeDatabasePath());
    const runId = seedRun(db);

    db.setRunCheckpointJson(runId, checkpointJson);

    expect(db.getRunCheckpointJson(runId)).toBe(checkpointJson);
    expect(JSON.stringify(db.getSettings())).not.toContain("conversation");
    expect(JSON.stringify(db.getSnapshot().settings)).not.toContain("conversation");

    db.setRunCheckpointJson(runId, JSON.stringify({ round: 4 }));
    expect(db.getRunCheckpointJson(runId)).toBe(JSON.stringify({ round: 4 }));
    db.deleteRunCheckpoint(runId);
    expect(db.getRunCheckpointJson(runId)).toBeNull();
  });

  it("removes a checkpoint with its run", async () => {
    const db = await openDatabase(makeDatabasePath());
    const runId = seedRun(db);
    db.setRunCheckpointJson(runId, checkpointJson);

    db.deleteRun(runId);

    expect(db.getRunCheckpointJson(runId)).toBeNull();
  });

  it("moves checkpoints of an earlier version out of the settings and drops those of deleted runs", async () => {
    const path = makeDatabasePath();
    const first = await openDatabase(path);
    const runId = seedRun(first);
    first.setSetting(`runCheckpoint:${runId}`, checkpointJson);
    first.setSetting("runCheckpoint:deleted-run", checkpointJson);
    await first.close();
    databases.splice(databases.indexOf(first), 1);
    markDatabaseAsEarlierBuild(path);

    const reopened = await openDatabase(path);

    expect(reopened.getRunCheckpointJson(runId)).toBe(checkpointJson);
    expect(reopened.getRunCheckpointJson("deleted-run")).toBeNull();
    expect(Object.keys(reopened.getSettings()).filter((key) => key.startsWith("runCheckpoint:"))).toEqual([]);
  });
});
