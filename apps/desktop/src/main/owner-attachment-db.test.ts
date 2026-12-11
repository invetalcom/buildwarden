import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ATTACHMENT_BLOB_REFS_MIGRATION, BuildWardenDatabase } from "@buildwarden/db";
import type { ChatAttachmentPayload } from "@buildwarden/shared";
import { afterEach, describe, expect, it } from "vitest";
import { backfillAttachmentBlobRefs, migrateOwnerAttachments } from "./attachment-storage-maintenance";

const tempDirs: string[] = [];
const dbs: BuildWardenDatabase[] = [];

afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeFixture = async () => {
  const dir = mkdtempSync(join(tmpdir(), "buildwarden-owner-attachments-"));
  tempDirs.push(dir);
  const db = new BuildWardenDatabase(join(dir, "buildwarden.sqlite"));
  await db.init();
  dbs.push(db);
  const project = db.addProject({ repoPath: "C:\\repo", baseBranch: "main", resolvedName: "Repo" });
  const provider = db.addProviderAccount({ providerType: "ai-sdk", label: "AI SDK", apiBaseUrl: null, apiKeyRef: "", configJson: "{}" });
  const model = db.addModel({ providerAccountId: provider.id, modelId: "model", displayName: "Model", config: {}, capabilities: {} });
  const addTask = (attachments: ChatAttachmentPayload[]) => db.createProjectTask(project.id, { title: "Task", prompt: "Do it", attachments });
  const addAutomation = (attachments: ChatAttachmentPayload[]) => db.createProjectAutomation(project.id, {
    name: "Daily", prompt: "Review", cronExpression: "0 9 * * *", modelId: model.id, workspaceType: "worktree", attachments,
  }, "2026-08-20T09:00:00.000Z", "UTC");
  return { db, project, addTask, addAutomation };
};

const bytes = (seed: number) => Buffer.from(Array.from({ length: 64 * 1024 }, (_, index) => (index * seed) % 251));
const large = (seed: number): ChatAttachmentPayload => ({ fileName: "screen.png", mimeType: "image/png", dataBase64: bytes(seed).toString("base64") });
const small: ChatAttachmentPayload = { fileName: "note.txt", mimeType: "text/plain", dataBase64: "aGk=" };
const empty: ChatAttachmentPayload = { fileName: "empty.txt", mimeType: "text/plain", dataBase64: "" };
const collect = (db: BuildWardenDatabase) => db.collectUnreferencedAttachmentBlobs(60 * 60 * 1000, Date.now() + 2 * 60 * 60 * 1000).removed;
const blobFiles = (db: BuildWardenDatabase): string[] => {
  const directory = db.getAttachmentBlobDirectory();
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
};
const withRaw = <T>(db: BuildWardenDatabase, operation: (raw: DatabaseSync) => T): T => {
  const raw = new DatabaseSync(db.getFilePath());
  try {
    return operation(raw);
  } finally {
    raw.close();
  }
};
const storedJson = (db: BuildWardenDatabase, table: string): string => withRaw(db, (raw) =>
  (raw.prepare(`select attachments_json as json from ${table}`).get() as { json: string }).json);

describe("files of tasks and automations", () => {
  it("keeps large ones in the attachment store and gives them back as they were", async () => {
    const { db, project, addTask, addAutomation } = await makeFixture();
    const files = [large(3), small, empty];
    const task = addTask(files);
    const automation = addAutomation(files);

    expect(task.attachments).toEqual(files);
    expect(automation.attachments).toEqual(files);
    for (const table of ["project_tasks", "project_automations"]) {
      expect(storedJson(db, table).length).toBeLessThan(500);
    }
    expect(blobFiles(db)).toHaveLength(1);
    expect(db.listProjectTaskSummaries(project.id)[0]?.attachmentCount).toBe(3);
    expect(db.listProjectAutomations()[0]).toMatchObject({ id: automation.id, attachmentCount: 3 });
    expect(db.listProjectAutomations()[0]).not.toHaveProperty("attachments");

    // Changing something else leaves the files as they are, and cleanup keeps them.
    expect(db.updateProjectTask(task.id, { title: "Renamed" })).toMatchObject({ title: "Renamed", attachments: files });
    expect(db.updateProjectAutomation(automation.id, { name: "Weekly" })).toMatchObject({ name: "Weekly", attachments: files });
    expect(collect(db)).toBe(0);
    await backfillAttachmentBlobRefs(db);
    expect(db.isDataMigrationComplete(ATTACHMENT_BLOB_REFS_MIGRATION)).toBe(true);
    expect(collect(db)).toBe(0);
  });

  it("removes a file once neither a task nor an automation has it", async () => {
    const { db, addTask, addAutomation } = await makeFixture();
    const task = addTask([large(3), large(5)]);
    const automation = addAutomation([large(3)]);
    expect(blobFiles(db)).toHaveLength(2);

    expect(db.updateProjectTask(task.id, { attachments: [large(3)] }).attachments).toEqual([large(3)]);
    expect(collect(db)).toBe(1);
    db.deleteProjectTask(task.id);
    expect(collect(db)).toBe(0);
    expect(db.updateProjectAutomation(automation.id, { attachments: [] }).attachments).toEqual([]);
    expect(collect(db)).toBe(1);
  });

  it("removes the files of a deleted project", async () => {
    const { db, project, addTask, addAutomation } = await makeFixture();
    addTask([large(3)]);
    addAutomation([large(5)]);
    db.deleteProject(project.id);
    expect(collect(db)).toBe(2);
  });

  it("moves the files of earlier versions once", async () => {
    const { db, addTask, addAutomation } = await makeFixture();
    const tasks = [addTask([]), addTask([]), addTask([]), addTask([]), addTask([])];
    const automation = addAutomation([]);
    const files = [large(3), small];
    withRaw(db, (raw) => {
      for (const table of ["project_tasks", "project_automations"]) raw.prepare(`update ${table} set attachments_json = ?`).run(JSON.stringify(files));
      raw.prepare("update project_tasks set attachments_json = ? where id = ?").run(`not json ${"x".repeat(40_000)}`, tasks[0]!.id);
    });

    expect(await migrateOwnerAttachments(db, async () => {})).toEqual({ moved: 5, skipped: false });
    expect(await migrateOwnerAttachments(db, async () => {})).toEqual({ moved: 0, skipped: true });
    for (const task of tasks.slice(1)) expect(db.getProjectTask(task.id).attachments).toEqual(files);
    expect(db.getProjectAutomation(automation.id).attachments).toEqual(files);
    expect(storedJson(db, "project_automations").length).toBeLessThan(500);
    expect(collect(db)).toBe(0);
  });

  it("leaves out a file that is gone from the store", async () => {
    const { db, addTask } = await makeFixture();
    const task = addTask([large(3), small]);
    rmSync(db.getAttachmentBlobDirectory(), { recursive: true });
    expect(db.getProjectTask(task.id).attachments).toEqual([small]);
  });
});
