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
});
