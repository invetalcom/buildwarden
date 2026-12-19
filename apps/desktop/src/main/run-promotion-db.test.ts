import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildWardenDatabase } from "@buildwarden/db";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const databases: BuildWardenDatabase[] = [];

const makeDatabase = async (): Promise<BuildWardenDatabase> => {
  const directory = mkdtempSync(join(tmpdir(), "buildwarden-run-promotion-"));
  tempDirs.push(directory);
  const database = new BuildWardenDatabase(join(directory, "buildwarden.sqlite"));
  await database.init();
  databases.push(database);
  return database;
};

afterEach(async () => {
  for (const database of databases.splice(0)) await database.close();
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("hasRunPromotedToProject", () => {
  it("returns false until a status step records promotedToProject: true", async () => {
    const db = await makeDatabase();
    const project = db.addProject({ repoPath: "C:\\promo-repo", baseBranch: "main", resolvedName: "Promo Repo" });
    const provider = db.addProviderAccount({ providerType: "ai-sdk", label: "AI SDK", apiBaseUrl: null, apiKeyRef: "", configJson: "{}" });
    const model = db.addModel({ providerAccountId: provider.id, modelId: "model", displayName: "Model", config: {}, capabilities: {} });
    const run = db.createRun({
      projectId: project.id,
      providerAccountId: provider.id,
      harnessType: "ai-sdk",
      modelId: model.id,
      mode: "code",
      prompt: "Implement feature",
      branchName: "feat/test",
      worktreePath: "C:\\promo-worktree",
      workspaceType: "worktree",
    });

    expect(db.hasRunPromotedToProject(run.id)).toBe(false);

    db.appendRunStep(run.id, "status", "Updated branch", "Branch updated", JSON.stringify({ promotedToProject: false }));
    expect(db.hasRunPromotedToProject(run.id)).toBe(false);

    db.appendRunStep(run.id, "status", "Promoted branch", "Branch promoted", JSON.stringify({ promotedToProject: true }));
    expect(db.hasRunPromotedToProject(run.id)).toBe(true);
  });
});
