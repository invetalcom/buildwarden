import { describe, expect, it } from "vitest";
import { APP_SETTING_KEYS, deriveProjectRunLists, expandRemoteSnapshot, type AppSnapshot, type ProjectSnapshot, type RunListItem } from "@buildwarden/shared";
import { remoteSnapshotUpdate } from "./remote-snapshot";

const run = (id: string, status: string, orchestrationStatus?: string) => ({ id, status, ...(orchestrationStatus ? { orchestrationStatus } : {}) }) as unknown as RunListItem;

const project = (runs: RunListItem[]): ProjectSnapshot => ({
  project: { id: "project" }, runs, forLaterRuns: [], orchestratedRuns: [], ...deriveProjectRunLists(runs),
  tasks: [], insights: [], labThreads: [], loops: [],
}) as unknown as ProjectSnapshot;

const snapshot = (runs: RunListItem[]): AppSnapshot => ({
  projects: [project(runs)], providerAccounts: [], models: [], selectedProjectId: null, selectedRunId: null, selectedChatId: null,
  settings: { [APP_SETTING_KEYS.designScheme]: "{}", [APP_SETTING_KEYS.designSchemePrevious]: "{\"old\":true}", [APP_SETTING_KEYS.homeLayoutPrevious]: "{}" },
  bookmarks: [], chatBookmarks: [], chats: [],
}) as unknown as AppSnapshot;

describe("remote snapshot updates", () => {
  it("leaves out derived run lists and host-only settings, and clients restore the rest", () => {
    const runs = Array.from({ length: 14 }, (_, index) => run(`run-${String(index)}`, index === 3 ? "running" : "completed", index === 5 ? "attention" : undefined));
    const original = snapshot(runs);
    const update = remoteSnapshotUpdate(original, null);
    expect(update.snapshot?.projects[0]).not.toHaveProperty("activeRuns");
    expect(update.snapshot?.projects[0]).not.toHaveProperty("recentRuns");
    expect(update.snapshot?.settings).toEqual({ [APP_SETTING_KEYS.designScheme]: "{}" });
    const restored = expandRemoteSnapshot(update.snapshot!);
    expect(restored.projects).toEqual(original.projects);
    expect(restored.projects[0]?.activeRuns.map((item) => item.id)).toEqual(["run-3", "run-5"]);
    expect(restored.projects[0]?.recentRuns).toHaveLength(12);
  });

  it("sends no body while the client already has the current snapshot", () => {
    const first = remoteSnapshotUpdate(snapshot([run("a", "running")]), null);
    expect(remoteSnapshotUpdate(snapshot([run("a", "running")]), first.revision)).toEqual({ revision: first.revision, snapshot: null });
    const changed = remoteSnapshotUpdate(snapshot([run("a", "completed")]), first.revision);
    expect(changed.revision).not.toBe(first.revision);
    expect(changed.snapshot).not.toBeNull();
  });
});
