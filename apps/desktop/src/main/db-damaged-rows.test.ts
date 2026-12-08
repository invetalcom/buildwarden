import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BuildWardenDatabase } from "@buildwarden/db";
import { afterEach, describe, expect, it } from "vitest";

const tracked: Array<{ db: BuildWardenDatabase; directory: string }> = [];

const makeDb = async () => {
  const directory = await mkdtemp(join(tmpdir(), "buildwarden-damaged-rows-"));
  const path = join(directory, "state.sqlite");
  const db = new BuildWardenDatabase(path);
  await db.init();
  tracked.push({ db, directory });
  /** Writes through a second connection, as a damaged file would look to the app. */
  const exec = (sql: string, ...params: Array<string | number | null>) => {
    const raw = new DatabaseSync(path);
    try {
      raw.prepare(sql).run(...params);
    } finally {
      raw.close();
    }
  };
  return { db, exec };
};

afterEach(async () => {
  for (const entry of tracked.splice(0)) {
    await entry.db.close();
    await rm(entry.directory, { recursive: true, force: true });
  }
});

describe("damaged rows that guard recovery or later writes", () => {
  it("reports a damaged skill selection instead of reading it as missing", async () => {
    const { db, exec } = await makeDb();
    expect(db.getSessionSkills("run", "run-1")).toBeNull();
    exec("insert into skill_session_state (owner_kind, owner_id, snapshot_json) values ('run', 'run-1', '{not json')");
    expect(() => db.getSessionSkills("run", "run-1")).toThrow("skill selection is damaged");
  });

  it("counts a damaged active workflow run for the active-workflow guard", async () => {
    const { db, exec } = await makeDb();
    expect(db.hasAutomationWorkflowRunWithStatuses("automation-1", ["running", "waiting"])).toBe(false);
    exec(
      `insert into automation_workflow_runs (id, automation_id, project_id, status, created_at, updated_at, record_json)
       values ('workflow-1', 'automation-1', 'project-1', 'running', '2026-12-07T10:00:00.000Z', '2026-12-07T10:00:00.000Z', '{not json')`,
    );
    expect(db.listAutomationWorkflowRuns({ automationId: "automation-1" })).toEqual([]);
    expect(db.hasAutomationWorkflowRunWithStatuses("automation-1", ["running", "waiting"])).toBe(true);
    expect(db.hasAutomationWorkflowRunWithStatuses("automation-1", ["completed"])).toBe(false);
  });

  it("counts a damaged active validation round for the new-round guard", async () => {
    const { db, exec } = await makeDb();
    exec(
      `insert into run_council_rounds (id, run_id, project_id, status, created_at, round_json)
       values ('round-1', 'run-1', 'project-1', 'reviewing', '2026-12-07T10:00:00.000Z', '{not json')`,
    );
    expect(db.listCouncilRounds("run-1")).toEqual([]);
    expect(db.hasCouncilRoundWithStatuses("run-1", ["reviewing", "assessing", "applying"])).toBe(true);
    expect(db.hasCouncilRoundWithStatuses("run-1", ["ready"])).toBe(false);
  });

  it("reports a newest prompt boundary without an id instead of reading it as absent", async () => {
    const { db, exec } = await makeDb();
    expect(db.getLatestRunTurnRestorePointId("run-1")).toBeNull();
    exec("insert into run_turn_restore_points (id, run_id, step_id, patch, point_json) values ('point-1', 'run-1', 'step-1', null, ?)", JSON.stringify({ id: "point-1" }));
    expect(db.getLatestRunTurnRestorePointId("run-1")).toBe("point-1");
    for (const [index, json] of ["{}", "null", JSON.stringify({ id: "" }), JSON.stringify({ id: 7 })].entries()) {
      exec("insert into run_turn_restore_points (id, run_id, step_id, patch, point_json) values (?, 'run-1', 'step-2', null, ?)", `bad-${String(index)}`, json);
      expect(() => db.getLatestRunTurnRestorePointId("run-1")).toThrow("last prompt boundary is damaged");
    }
  });

  it("reports a damaged rewind journal instead of reading it as absent", async () => {
    const { db, exec } = await makeDb();
    expect(db.getPendingRunRewind("run-1")).toBeNull();
    exec("insert into run_rewind_operations (run_id, operation_json) values ('run-1', '{not json')");
    expect(() => db.getPendingRunRewind("run-1")).toThrow("rewind journal is damaged");
  });
});
