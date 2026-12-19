import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BuildWardenDatabase } from "@buildwarden/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let directory: string;
let database: BuildWardenDatabase;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "buildwarden-indexes-"));
  database = new BuildWardenDatabase(join(directory, "state.sqlite"));
  await database.init();
});

afterAll(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

const planOf = (sql: string): string =>
  ((database as unknown as { db: DatabaseSync }).db.prepare(`explain query plan ${sql}`).all() as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join(" | ");

describe("database indexes", () => {
  it.each([
    ["a run's chats", "select id from chats where run_id = 'x' order by created_at desc", "idx_chats_run_created_at"],
    ["a project's tasks", "select id from project_tasks where project_id = 'x' order by updated_at desc, created_at desc", "idx_project_tasks_project_updated"],
    ["an orchestration's messages", "select id from orchestration_task_messages where orchestration_id = 'x' order by created_at asc, rowid asc", "idx_orchestration_messages_orchestration"],
    // Deleting a project removes these rows by project.
    ["a project's worktrees", "delete from worktrees where project_id = 'x'", "idx_worktrees_project"],
    ["a project's council rounds", "delete from run_council_rounds where project_id = 'x'", "idx_run_council_rounds_project"],
    ["a project's PR watches", "delete from run_pr_watches where project_id = 'x'", "idx_run_pr_watches_project"],
    ["an automation's workflow runs", "select id from automation_workflow_runs where automation_id = 'x' order by created_at desc, id desc", "idx_automation_workflow_runs_automation_desc"],
  ])("finds %s through an index", (_label, sql, index) => {
    const plan = planOf(sql);
    expect(plan).toContain(index);
    expect(plan).not.toMatch(/\bSCAN\b/);
  });

  it("orders all runs by created_at desc via idx_runs_created_at without a temp B-tree", () => {
    const plan = planOf("select id from runs order by created_at desc");
    expect(plan).toContain("idx_runs_created_at");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("does not keep redundant shadowed indexes", () => {
    const raw = (database as unknown as { db: DatabaseSync }).db;
    const names = (raw.prepare("select name from sqlite_schema where type = 'index'").all() as Array<{ name: string }>).map((row) => row.name);
    for (const redundant of [
      "idx_automation_workflow_runs_automation",
      "idx_remote_access_sessions_token",
      "idx_orchestration_tasks_child_run",
      "idx_orchestration_events_sequence",
    ]) {
      expect(names).not.toContain(redundant);
    }
  });

  it("opens a database whose chats table is older than run-scoped chats", async () => {
    const legacyDirectory = await mkdtemp(join(tmpdir(), "buildwarden-indexes-legacy-"));
    const path = join(legacyDirectory, "state.sqlite");
    try {
      const raw = new DatabaseSync(path);
      raw.exec(`create table chats (
        id text primary key, provider_account_id text not null, model_id text not null, prompt text not null,
        status text not null, last_provider_response_id text, input_tokens integer not null default 0,
        output_tokens integer not null default 0, created_at text not null, updated_at text not null,
        started_at text, finished_at text
      )`);
      raw.close();

      const legacy = new BuildWardenDatabase(path);
      await legacy.init();
      try {
        const index = (legacy as unknown as { db: DatabaseSync }).db
          .prepare("select sql from sqlite_schema where name = 'idx_chats_run_created_at'").get() as { sql: string } | undefined;
        expect(index?.sql).toContain("run_id");
      } finally {
        await legacy.close();
      }
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});
