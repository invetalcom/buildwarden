/** @vitest-environment happy-dom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APP_SETTING_KEYS, extractStoredAttachmentsFromMetadata, isAttachmentBlobId, type AppSnapshot } from "@buildwarden/shared";
import { createRemoteBuildWardenClient, type BuildWardenClient } from "@buildwarden/renderer";
import { scopedId } from "../../../../packages/renderer/src/lib/instance-identity";
import { runWorktreeTerminalSessionId } from "../../../../packages/renderer/src/components/app/run-worktree-terminal-session";
import { FederatedWorkspace } from "./federated-client";
import type { ConnectedInstance } from "./instance-manager";

vi.mock("@buildwarden/renderer", async () => ({
  ...await import("../../../../packages/renderer/src/lib/instance-identity"),
  ...await import("../../../../packages/renderer/src/lib/remote-buildwarden-client"),
  ...await import("../../../../packages/renderer/src/lib/use-host-search"),
}));
vi.mock("@buildwarden/renderer/logic", () => ({ EMPTY_SNAPSHOT: {} }));

const rawSnapshot = (): AppSnapshot => ({
  projects: [{ project: { id: "project", name: "Same name" }, runs: [{ id: "run", projectId: "project", modelId: "model", prompt: "run" }] }],
  models: [{ id: "model", modelId: "gpt-5", providerAccountId: "provider", displayName: "Model" }],
  providerAccounts: [{ id: "provider" }], chats: [{ id: "chat", modelId: "model" }], bookmarks: [], chatBookmarks: [],
  settings: {}, selectedProjectId: "project", selectedRunId: null, selectedChatId: null,
  runOrganization: { sections: [{ id: "section", name: "Work", position: 0 }], runs: [{ runId: "run", sectionId: "section", tags: [] }] },
} as unknown as AppSnapshot);

const setup = () => {
  const clients = ["a", "b"].map(() => ({
    capabilities: { platform: "web", mutations: true, settings: true, liveEvents: true },
    getUsageCostReport: vi.fn(async () => ({ models: [{ modelId: "gpt-5", matchedKey: "gpt-5" }], projects: [{ projectId: "project" }] })),
    getSubscriptionLimits: vi.fn(async () => ({ accounts: [{ id: "codex", windows: [{ id: "primary" }], resetCredits: { actionToken: "test-token" } }] })),
    getSubscriptionLimitsAvailability: vi.fn(async () => ["codex-cli"]),
    useSubscriptionReset: vi.fn(async () => ({ outcome: "reset", report: { accounts: [{ id: "codex" }] } })),
    getRunDetail: vi.fn(async () => ({ run: { id: "run", projectId: "project", modelId: "model" }, councilAvailable: true })),
    getCouncilRounds: vi.fn(async () => [{ id: "round", runId: "run", projectId: "project", subjectFingerprint: "code:a", reviews: [{ id: "review" }], findings: [{ id: "F1", reviewId: "review" }], groups: [{ id: "G1", findingIds: ["F1"] }] }]),
    applyCouncilFindings: vi.fn(async () => ({ id: "round" })),
    createRun: vi.fn(async () => ({ id: "new", projectId: "project" })),
    followUpRun: vi.fn(async () => ({ id: "run" })),
    deleteRun: vi.fn(async () => undefined), setAppSetting: vi.fn(async () => undefined),
    listChats: vi.fn(async () => [{ id: "chat" }]),
    searchChats: vi.fn(async () => ["chat"]),
    listBookmarkEntries: vi.fn(async () => [{ id: "saved", originalRunId: "run", bookmarkedAt: "2026-10-28T10:00:00Z" }]),
    searchBookmarks: vi.fn(async () => ["saved"]),
    getBookmarkWithSteps: vi.fn(async () => ({ id: "saved", originalRunId: "run", steps: [] })),
    searchRunUserInput: vi.fn(async () => ["run"]),
    acknowledgeAttentionItems: vi.fn(async () => undefined),
    runTerminalStart: vi.fn(async () => ({ ok: true })),
    runTerminalWrite: vi.fn(async () => undefined), runTerminalResize: vi.fn(async () => undefined),
    sendRunBrowserInput: vi.fn(async () => undefined),
    respondToRunUserInput: vi.fn(async () => undefined),
    onRunOrganizationChanged: vi.fn(() => vi.fn()),
    onRunEvent: vi.fn(() => vi.fn()), onRunBrowserEvent: vi.fn(() => vi.fn()),
    getIntegratedSkillContent: vi.fn(async () => "Skill body"),
    importSkill: vi.fn(async () => ({ id: "local:skill", source: "local" })),
    removeImportedSkill: vi.fn(async () => undefined),
    getSessionSkills: vi.fn(async () => ({ packages: [{ metadata: { id: "local:skill" } }], selectedIds: ["local:skill"] })),
    setSessionSkills: vi.fn(async () => undefined),
    getVisualReplyFrame: vi.fn(async () => ({ kind: "url", url: "https://1.example/visual/ticket" })),
    getStepContent: vi.fn(async () => "Full output"),
  }));
  const entries = clients.map((client, i) => ({
    connection: { id: i ? "b" : "a", name: "Same name", hostOrigin: `https://${i}.example` },
    status: "online", client: client as unknown as BuildWardenClient, snapshot: rawSnapshot(),
  })) as ConnectedInstance[];
  const listeners = new Set<() => void>();
  const manager = {
    getSnapshot: () => ({ loaded: true, instances: entries }),
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    refresh: vi.fn(async () => undefined),
  };
  const workspace = new FederatedWorkspace(manager);
  return { workspace, client: workspace.client("a"), entries, a: clients[0], b: clients[1], manager, publish: () => listeners.forEach((fn) => fn()) };
};
beforeEach(() => localStorage.clear());

describe("integrated multi-instance workspace", () => {
  it("keeps subscription reads on the selected host and preserves provider window IDs and reset tokens", async () => {
    const { client, a, b } = setup();
    expect(await client.getSubscriptionLimitsAvailability()).toEqual(["codex-cli"]);
    expect(a.getSubscriptionLimitsAvailability).toHaveBeenCalledOnce();
    expect(b.getSubscriptionLimitsAvailability).not.toHaveBeenCalled();
    const report = await client.getSubscriptionLimits({});
    expect(report.accounts[0]).toMatchObject({ id: "codex", windows: [{ id: "primary" }], resetCredits: { actionToken: "test-token" } });
    const result = await client.useSubscriptionReset({ accountId: "codex", actionToken: "test-token" });
    expect(a.useSubscriptionReset).toHaveBeenCalledExactlyOnceWith({ accountId: "codex", actionToken: "test-token" });
    expect(b.getSubscriptionLimits).not.toHaveBeenCalled();
    expect(b.useSubscriptionReset).not.toHaveBeenCalled();
    expect(result.report.accounts[0]?.id).toBe("codex");
  });
  it("explains why a run cannot move to another instance's section", async () => {
    const { client } = setup();
    await expect(client.updateRunOrganization(scopedId("a", "run"), { sectionId: scopedId("b", "section") }))
      .rejects.toThrow("same instance");
  });
  it("reuses scoped records and ignores publications that keep the snapshot", () => {
    const { client, workspace, entries, publish } = setup();
    const changed = vi.fn(); const dispose = client.onRunOrganizationChanged(changed);
    const before = workspace.snapshot("a").projects[0];
    entries[0] = { ...entries[0], lastSeen: 1 }; publish();
    expect(changed).not.toHaveBeenCalled();
    expect(workspace.snapshot("a").projects[0]).toBe(before);
    entries[0] = { ...entries[0], snapshot: rawSnapshot() }; publish();
    expect(changed).toHaveBeenCalledOnce();
    expect(workspace.snapshot("a").projects[0]).not.toBe(before);
    dispose();
  });
  it("adds up the token usage of every instance, like the runs it lists", () => {
    const { workspace, entries } = setup();
    const usage = (input: number, days?: Array<{ day: string; tokens: number }>) => ({
      standaloneChats: { inputTokens: input, outputTokens: 1 }, today: { inputTokens: input, outputTokens: 2 }, ...(days ? { days } : {}),
    });
    entries[0].snapshot = { ...rawSnapshot(), tokenUsage: { ...usage(0, []), costTrackingEnabled: false } };
    entries[1].snapshot = { ...rawSnapshot(), tokenUsage: { ...usage(10, [{ day: "2026-12-09", tokens: 5 }, { day: "2026-12-10", tokens: 12 }]), costTrackingEnabled: true } };
    expect(workspace.snapshot("a").tokenUsage).toEqual({
      standaloneChats: { inputTokens: 10, outputTokens: 2 }, today: { inputTokens: 10, outputTokens: 4 },
      days: [{ day: "2026-12-09", tokens: 5 }, { day: "2026-12-10", tokens: 12 }], costTrackingEnabled: false,
    });

    entries[0].snapshot = { ...rawSnapshot(), tokenUsage: usage(0, [{ day: "2026-12-10", tokens: 3 }, { day: "2026-12-08", tokens: 1 }]) };
    expect(workspace.snapshot("a").tokenUsage?.days).toEqual([{ day: "2026-12-08", tokens: 1 }, { day: "2026-12-09", tokens: 5 }, { day: "2026-12-10", tokens: 15 }]);

    // An older host sends no daily totals; the rest alone would read as all there is.
    entries[0].snapshot = { ...rawSnapshot(), tokenUsage: usage(1) };
    expect(workspace.snapshot("a").tokenUsage).not.toHaveProperty("days");
  });
  it("only subscribes organization events after a host advertises support", () => {
    const { client, a, b, entries, publish } = setup();
    entries[1].snapshot!.runOrganization = undefined;
    const dispose = client.onRunOrganizationChanged(vi.fn());
    expect(a.onRunOrganizationChanged).toHaveBeenCalledOnce();
    expect(b.onRunOrganizationChanged).not.toHaveBeenCalled();
    entries[1].snapshot = rawSnapshot(); publish();
    expect(b.onRunOrganizationChanged).toHaveBeenCalledOnce();
    dispose();
  });
  it("preserves usage model names while scoping project references", async () => {
    const { client } = setup();
    const report = await client.getUsageCostReport({ rangeDays: null });
    expect(report.models[0].modelId).toBe("gpt-5");
    expect(report.models[0].matchedKey).toBe("gpt-5");
    expect(report.projects[0].projectId).toBe(scopedId("a", "project"));
  });
  it("keeps identical IDs and names distinct and retains provider model identifiers", async () => {
    const { client } = setup();
    const snapshot = await client.getSnapshot();
    expect(snapshot.projects.map((p) => p.project.id)).toEqual([scopedId("a", "project"), scopedId("b", "project")]);
    expect(snapshot.projects.map((p) => p.project.name)).toEqual(["Same name", "Same name"]);
    expect(snapshot.projects[1].runs[0].modelId).toBe(scopedId("b", "model"));
    expect(snapshot.models[1]).toMatchObject({ id: scopedId("b", "model"), providerAccountId: scopedId("b", "provider"), modelId: "gpt-5" });
    expect(snapshot.runOrganization?.runs[1].sectionId).toBe(scopedId("b", "section"));
  });
  it("takes validation availability from the host that owns the run", async () => {
    const { client, a, b } = setup();
    vi.mocked(a.getRunDetail).mockResolvedValueOnce({ run: { id: "run", projectId: "project", modelId: "model" }, councilAvailable: false } as never);
    expect((await client.getRunDetail(scopedId("a", "run"))).councilAvailable).toBe(false);
    expect((await client.getRunDetail(scopedId("b", "run"))).councilAvailable).toBe(true);
    expect(b.getRunDetail).toHaveBeenCalledWith("run");
  });

  it("applies validation findings on the host that owns the round", async () => {
    const { client, a, b } = setup();
    const [round] = await client.getCouncilRounds(scopedId("b", "run"));
    expect(round!.id).toBe(scopedId("b", "round"));
    expect(round!.groups[0]!.findingIds).toContain(round!.findings[0]!.id);

    await client.applyCouncilFindings(round!.id, round!.groups.map((group) => group.id));
    expect(b.applyCouncilFindings).toHaveBeenCalledWith("round", ["G1"]);
    expect(a.applyCouncilFindings).not.toHaveBeenCalled();
  });

  it("routes reads and mutations by item owner rather than the selected host", async () => {
    const { client, a, b } = setup();
    const detail = await client.getRunDetail(scopedId("b", "run"));
    await client.deleteRun(detail.run.id);
    expect(b.getRunDetail).toHaveBeenCalledWith("run");
    expect(b.deleteRun).toHaveBeenCalledWith("run");
    expect(a.deleteRun).not.toHaveBeenCalled();
    await expect(client.deleteRun("run")).rejects.toThrow("without an instance-owned item");
  });
  it("rejects cross-instance project/model combinations before dispatch", async () => {
    const { client, a, b } = setup();
    await expect(client.createRun({ projectId: scopedId("a", "project"), modelId: scopedId("b", "model") } as Parameters<BuildWardenClient["createRun"]>[0])).rejects.toThrow("different instances");
    expect(a.createRun).not.toHaveBeenCalled(); expect(b.createRun).not.toHaveBeenCalled();
  });
  it("does not reinterpret user prompts, answers, or execution controls as IDs", async () => {
    const { client, b } = setup();
    const text = scopedId("a", "literal text");
    await client.followUpRun(scopedId("b", "run"), text, { modelId: scopedId("b", "model") });
    expect(b.followUpRun).toHaveBeenCalledWith("run", text, { modelId: "model" });
    await client.respondToRunUserInput(scopedId("b", "run"), scopedId("b", "request"), { id: text });
    expect(b.respondToRunUserInput).toHaveBeenCalledWith("run", "request", { id: text });
  });
  it("keeps an agent's questions and their answers under the same ids", async () => {
    const { client, b } = setup();
    const metadataJson = JSON.stringify({ userInputRequestId: "request", userInputQuestions: [{ id: "layout" }], userInputAnswers: { layout: "Compact" } });
    vi.mocked(b.getRunDetail).mockResolvedValueOnce({ steps: [{ id: "step", metadataJson }] } as never);
    const detail = await client.getRunDetail(scopedId("b", "run"));
    expect(JSON.parse(detail.steps[0]!.metadataJson)).toMatchObject({
      userInputRequestId: scopedId("b", "request"), userInputQuestions: [{ id: "layout" }], userInputAnswers: { layout: "Compact" },
    });
  });
  it("keeps offline items visible, denies actions, and never falls back to another host", async () => {
    const { client, entries, a, b } = setup(); entries[1].status = "offline";
    expect((await client.getSnapshot()).projects).toHaveLength(2);
    await expect(client.deleteRun(scopedId("b", "run"))).rejects.toThrow("not connected");
    expect(a.deleteRun).not.toHaveBeenCalled(); expect(b.deleteRun).not.toHaveBeenCalled();
  });
  it("combines search and chat lists and preserves cached lists during an outage", async () => {
    const { client, b, workspace } = setup();
    expect(await client.searchRunUserInput("hello")).toEqual([scopedId("a", "run"), scopedId("b", "run")]);
    expect((await client.listChats()).map((item) => item.id)).toEqual([scopedId("a", "chat"), scopedId("b", "chat")]);
    b.listChats.mockRejectedValueOnce(new Error("offline"));
    expect(await client.listChats()).toHaveLength(2);
    expect(workspace.historyWarning).toBe("");
  });
  it("warns per outdated host without losing other hosts' history or fetching transcripts", async () => {
    const { client, entries, workspace } = setup();
    const calls: string[] = [];
    const unsupported = new Set(["listChats", "listBookmarkEntries"]);
    entries[1].client = createRemoteBuildWardenClient({
      scopes: ["state:read"],
      fetch: async (_url, init) => {
        const { method } = JSON.parse(String(init?.body)) as { method: string };
        calls.push(method);
        return Response.json(unsupported.has(method)
          ? { ok: false, error: { code: "method-not-found", message: "Unavailable" } }
          : { ok: true, result: [] });
      },
    });
    const changed = vi.fn();
    workspace.subscribe(changed);
    expect((await client.listChats()).map((chat) => chat.id)).toEqual([scopedId("a", "chat")]);
    expect(changed).toHaveBeenCalledOnce();
    expect(workspace.historyWarning).toContain("Same name (1.example)");
    expect(workspace.historyWarning).not.toContain("0.example");
    expect(workspace.historyWarning).toContain("Update the BuildWarden host");
    expect(await client.listBookmarkEntries()).toHaveLength(1);
    expect(calls).toEqual(["listChats", "listBookmarkEntries"]);
    expect(workspace.historyWarning.split("\n")).toHaveLength(1);

    unsupported.delete("listChats");
    await client.listChats();
    expect(workspace.historyWarning).toContain("1.example");
    workspace.dismissHistoryWarning();
    await client.listBookmarkEntries();
    expect(workspace.historyWarning).toBe("");
    unsupported.delete("listBookmarkEntries");
    await client.listBookmarkEntries();
    unsupported.add("listBookmarkEntries");
    await client.listBookmarkEntries();
    expect(workspace.historyWarning).toContain("1.example");
    unsupported.clear();
    await client.listBookmarkEntries();
    expect(workspace.historyWarning).toBe("");
  });
  it("lists and searches saved items and chats on every host and opens one on its own host", async () => {
    const { client, a, b } = setup();
    expect((await client.listChats()).map((chat) => chat.id)).toEqual([scopedId("a", "chat"), scopedId("b", "chat")]);
    expect(await client.searchChats("hello")).toEqual([scopedId("a", "chat"), scopedId("b", "chat")]);
    expect((await client.listBookmarkEntries()).map((entry) => entry.id)).toEqual([scopedId("a", "saved"), scopedId("b", "saved")]);
    // The second host holds the newer item, so it comes first.
    a.listBookmarkEntries.mockResolvedValueOnce([{ id: "saved", originalRunId: "run", bookmarkedAt: "2026-10-28T10:00:00Z" }]);
    b.listBookmarkEntries.mockResolvedValueOnce([{ id: "saved", originalRunId: "run", bookmarkedAt: "2026-10-29T10:00:00Z" }]);
    expect((await client.listBookmarkEntries()).map((entry) => entry.id)).toEqual([scopedId("b", "saved"), scopedId("a", "saved")]);
    expect(await client.searchBookmarks("hello")).toEqual([scopedId("a", "saved"), scopedId("b", "saved")]);
    expect(a.searchBookmarks).toHaveBeenCalledWith("hello");
    expect(await client.getBookmarkWithSteps(scopedId("b", "saved"))).toMatchObject({ id: scopedId("b", "saved"), originalRunId: scopedId("b", "run") });
    expect(b.getBookmarkWithSteps).toHaveBeenCalledWith("saved");
    expect(a.getBookmarkWithSteps).not.toHaveBeenCalled();
  });
  it("reports a search that a host could not answer and keeps the matches of the others", async () => {
    const { client, entries, b } = setup();
    b.searchBookmarks.mockRejectedValueOnce(new Error("offline"));
    await expect(client.searchBookmarks("hello")).rejects.toMatchObject({ name: "IncompleteHostSearchError", ids: [scopedId("a", "saved")] });
    await expect(client.searchBookmarks("hello")).resolves.toEqual([scopedId("a", "saved"), scopedId("b", "saved")]);

    // An offline host with nothing listed has nothing a search could miss.
    entries[1].status = "offline";
    await expect(client.searchChats("hello")).resolves.toEqual([scopedId("a", "chat")]);
    // Once its chats are listed from the cache, a search cannot cover them.
    entries[1].status = "online";
    await client.listChats();
    entries[1].status = "offline";
    await expect(client.searchChats("other")).rejects.toMatchObject({ ids: [scopedId("a", "chat")] });
    // Lists and the run search keep answering with what they have.
    await expect(client.listChats()).resolves.toHaveLength(2);
    await expect(client.searchRunUserInput("hello")).resolves.toEqual([scopedId("a", "run")]);
  });
  it("partitions mixed-host batches and validates all destinations before sending", async () => {
    const { client, entries, a, b } = setup();
    await client.acknowledgeAttentionItems([scopedId("b", "alert"), scopedId("a", "alert")]);
    expect(a.acknowledgeAttentionItems).toHaveBeenCalledWith(["alert"]);
    expect(b.acknowledgeAttentionItems).toHaveBeenCalledWith(["alert"]);
    a.acknowledgeAttentionItems.mockClear(); entries[1].status = "offline";
    await expect(client.acknowledgeAttentionItems([scopedId("a", "next"), scopedId("b", "next")])).rejects.toThrow();
    expect(a.acknowledgeAttentionItems).not.toHaveBeenCalled();
  });
  it("scopes project-default dictionaries and decodes them only for their owning settings target", async () => {
    const { client, entries, a, b, workspace } = setup();
    const defaults = { project: { modelId: "model", worktreeModelIds: ["model"], modelConfigurations: { model: { reasoningEffort: "high" } }, mcpServers: [{ id: "external" }] } };
    entries[0].snapshot!.settings[APP_SETTING_KEYS.projectRunDefaults] = JSON.stringify(defaults);
    const value = (await client.getSnapshot()).settings[APP_SETTING_KEYS.projectRunDefaults];
    const mapped = JSON.parse(value);
    expect(mapped[scopedId("a", "project")].modelId).toBe(scopedId("a", "model"));
    expect(mapped[scopedId("a", "project")].mcpServers[0].id).toBe("external");
    workspace.selectInstance("b");
    await client.setAppSetting(APP_SETTING_KEYS.projectRunDefaults, value);
    expect(a.setAppSetting).toHaveBeenCalledWith(APP_SETTING_KEYS.projectRunDefaults, JSON.stringify(defaults));
    await expect(workspace.client("b").setAppSetting(APP_SETTING_KEYS.projectRunDefaults, value)).rejects.toThrow("different instance");
    expect(b.setAppSetting).not.toHaveBeenCalled();
    await expect(client.setAppSetting(APP_SETTING_KEYS.lastUsedRunModelId, scopedId("b", "model"))).rejects.toThrow("different instance");
  });
  it("scopes the runs, chats, and tasks that issue links point at", async () => {
    const { client, entries } = setup();
    const link = { issueNumber: 183, issueUrl: "https://github.com/acme/widgets/issues/183", issueTitle: "Headless", createdAt: "2026-11-11T00:00:00.000Z" };
    entries[0].snapshot!.settings[APP_SETTING_KEYS.projectForgeIssueLinks] = JSON.stringify({
      project: [{ ...link, kind: "run", runId: "run" }, { ...link, kind: "chat", chatId: "chat" }, { ...link, kind: "task", taskId: "task" }],
    });
    const value = (await client.getSnapshot()).settings[APP_SETTING_KEYS.projectForgeIssueLinks];
    expect(JSON.parse(value)).toEqual({
      [scopedId("a", "project")]: [
        { ...link, kind: "run", runId: scopedId("a", "run") },
        { ...link, kind: "chat", chatId: scopedId("a", "chat") },
        { ...link, kind: "task", taskId: scopedId("a", "task") },
      ],
    });
  });
  it("includes the issue links of every instance, each scoped to its owner", async () => {
    const { client, entries, workspace } = setup();
    const link = { issueNumber: 183, issueUrl: "https://github.com/acme/widgets/issues/183", issueTitle: "Headless", createdAt: "2026-11-11T00:00:00.000Z", kind: "run", runId: "run" };
    entries[0].snapshot!.settings[APP_SETTING_KEYS.projectForgeIssueLinks] = JSON.stringify({ project: [link] });
    entries[1].snapshot!.settings[APP_SETTING_KEYS.projectForgeIssueLinks] = JSON.stringify({ project: [{ ...link, issueNumber: 7 }] });
    const expected = {
      [scopedId("a", "project")]: [{ ...link, runId: scopedId("a", "run") }],
      [scopedId("b", "project")]: [{ ...link, issueNumber: 7, runId: scopedId("b", "run") }],
    };

    // Whichever instance is selected: a run of the other one still leads back to its issue.
    expect(JSON.parse((await client.getSnapshot()).settings[APP_SETTING_KEYS.projectForgeIssueLinks])).toEqual(expected);
    expect(JSON.parse((await workspace.client("b").getSnapshot()).settings[APP_SETTING_KEYS.projectForgeIssueLinks])).toEqual(expected);
  });
  it("preserves opaque orchestration role IDs while scoping model references", async () => {
    const { client, entries } = setup();
    entries[0].snapshot!.settings[APP_SETTING_KEYS.orchestrationTeam] = JSON.stringify({ roles: [{ id: "reviewer", modelId: "model" }] });
    const value = (await client.getSnapshot()).settings[APP_SETTING_KEYS.orchestrationTeam];
    expect(JSON.parse(value)).toEqual({ roles: [{ id: "reviewer", modelId: scopedId("a", "model") }] });
  });
  it("uses the same owner encoding for terminal RPCs and streamed terminal data", async () => {
    const { client, b } = setup();
    await client.runTerminalStart({ sessionId: runWorktreeTerminalSessionId(scopedId("b", "run")), cwd: "C:/repo" });
    expect(b.runTerminalStart).toHaveBeenCalledWith({ sessionId: "buildwarden-run-terminal:run", cwd: "C:/repo" });
  });
  it("routes repeated terminal and browser input without refreshing snapshots, while mutations still refresh", async () => {
    const { client, a, b, manager } = setup();
    const sessionId = runWorktreeTerminalSessionId(scopedId("b", "run"));
    for (const data of ["a", "b", "c"]) {
      await client.runTerminalWrite({ sessionId, data });
      await client.runTerminalResize({ sessionId, cols: 80, rows: 24 });
      await client.sendRunBrowserInput({ runId: scopedId("b", "run"), input: { type: "text", text: data } });
    }
    expect(b.runTerminalWrite).toHaveBeenCalledTimes(3);
    expect(b.runTerminalWrite).toHaveBeenLastCalledWith({ sessionId: "buildwarden-run-terminal:run", data: "c" });
    expect(b.runTerminalResize).toHaveBeenLastCalledWith({ sessionId: "buildwarden-run-terminal:run", cols: 80, rows: 24 });
    expect(b.sendRunBrowserInput).toHaveBeenLastCalledWith({ runId: "run", input: { type: "text", text: "c" } });
    expect(a.runTerminalWrite).not.toHaveBeenCalled();
    expect(a.runTerminalResize).not.toHaveBeenCalled();
    expect(a.sendRunBrowserInput).not.toHaveBeenCalled();
    expect(manager.refresh).not.toHaveBeenCalled();
    await client.deleteRun(scopedId("b", "run"));
    expect(manager.refresh).toHaveBeenCalledExactlyOnceWith("b", true);
  });
  it("binds event streams independently and removes subscriptions when a host is removed", () => {
    const { client, a, b, entries, publish } = setup();
    const listener = vi.fn(); const dispose = client.onRunEvent(listener);
    const callback = b.onRunEvent.mock.calls[0] as unknown as [(value: unknown) => void];
    callback[0]({ runId: "run", content: "run" });
    expect(listener).toHaveBeenCalledWith({ runId: scopedId("b", "run"), content: "run" });
    entries.pop(); publish();
    expect(b.onRunEvent.mock.results[0].value).toHaveBeenCalled();
    dispose(); expect(a.onRunEvent.mock.results[0].value).toHaveBeenCalled();
  });
  it("scopes each event once for every listener of the same stream", () => {
    const { client, workspace, a } = setup();
    const first = vi.fn(); const second = vi.fn(); const third = vi.fn();
    const disposeFirst = client.onRunEvent(first);
    const disposeSecond = workspace.client("b").onRunEvent(second);
    const disposeThird = client.onRunEvent(third);
    expect(a.onRunEvent).toHaveBeenCalledOnce();
    const callback = a.onRunEvent.mock.calls[0] as unknown as [(value: unknown) => void];
    callback[0]({ runId: "run", step: { id: "step", metadataJson: JSON.stringify({ callId: "call" }) } });
    const payload = first.mock.calls[0]?.[0] as { runId: string; step: { metadataJson: string } };
    expect(payload.runId).toBe(scopedId("a", "run"));
    expect(JSON.parse(payload.step.metadataJson)).toEqual({ callId: scopedId("a", "call") });
    // One scoped copy for all three, frozen in development so no listener changes it for the others.
    expect(second.mock.calls[0]?.[0]).toBe(payload);
    expect(third.mock.calls[0]?.[0]).toBe(payload);
    expect(Object.isFrozen(payload.step)).toBe(true);
    disposeFirst(); disposeSecond();
    expect(a.onRunEvent.mock.results[0].value).not.toHaveBeenCalled();
    disposeThird();
    expect(a.onRunEvent.mock.results[0].value).toHaveBeenCalledOnce();
    client.onRunEvent(first);
    expect(a.onRunEvent).toHaveBeenCalledTimes(2);
  });
  it("keeps skill catalog identities usable and persists project selection with its owner", async () => {
    const { client, workspace, a } = setup();
    await client.getIntegratedSkillContent("source:skill");
    expect(a.getIntegratedSkillContent).toHaveBeenCalledWith("source:skill");
    await client.selectProject(scopedId("b", "project"));
    expect(workspace.activeInstanceId).toBe("b");
    expect(workspace.snapshot("b").selectedProjectId).toBe(scopedId("b", "project"));
  });
  it("routes skill imports to the active host and session selections to their owner without rewriting skill IDs", async () => {
    const { client, a, b } = setup();
    expect(await client.importSkill({ source: "local", path: "C:/skills/example" })).toMatchObject({ id: "local:skill" });
    expect(a.importSkill).toHaveBeenCalledWith({ source: "local", path: "C:/skills/example" });
    const state = await client.getSessionSkills("run", scopedId("b", "run"));
    expect(b.getSessionSkills).toHaveBeenCalledWith("run", "run");
    expect(state?.packages[0]?.metadata.id).toBe("local:skill");
    await client.setSessionSkills("chat", scopedId("b", "chat"), ["local:skill"]);
    expect(b.setSessionSkills).toHaveBeenCalledWith("chat", "chat", ["local:skill"]);
    await client.removeImportedSkill("local:skill");
    expect(a.removeImportedSkill).toHaveBeenCalledWith("local:skill");
  });
  it("sends step ids to the host that owns them", async () => {
    const { client, b } = setup();
    expect(await client.getVisualReplyFrame(scopedId("b", "run"), scopedId("b", "step"))).toEqual({ kind: "url", url: "https://1.example/visual/ticket" });
    expect(b.getVisualReplyFrame).toHaveBeenCalledWith("run", "step");
    expect(await client.getStepContent("run", scopedId("b", "step"))).toBe("Full output");
    expect(b.getStepContent).toHaveBeenCalledWith("run", "step");
  });
  it("routes getAttachmentBlob, getTerminalSettings, and listAcpAgentSessions to the right host", async () => {
    const { client, a, b } = setup();
    (b as unknown as Record<string, unknown>).getAttachmentBlob = vi.fn(async () => ({ dataBase64: "QQ==", mimeType: "text/plain" }));
    (a as unknown as Record<string, unknown>).getTerminalSettings = vi.fn(async () => ({ shell: "pwsh" }));
    (b as unknown as Record<string, unknown>).listAcpAgentSessions = vi.fn(async () => ({ supported: true, sessions: [{ sessionId: "sess-1" }] }));

    expect(await client.getAttachmentBlob(scopedId("b", "blob-1"))).toEqual({ dataBase64: "QQ==", mimeType: "text/plain" });
    expect((b as unknown as Record<string, ReturnType<typeof vi.fn>>).getAttachmentBlob).toHaveBeenCalledWith("blob-1");

    expect(await client.getTerminalSettings()).toEqual({ shell: "pwsh" });
    expect((a as unknown as Record<string, ReturnType<typeof vi.fn>>).getTerminalSettings).toHaveBeenCalledOnce();

    const listed = await client.listAcpAgentSessions(scopedId("b", "provider"), scopedId("b", "project"));
    expect((b as unknown as Record<string, ReturnType<typeof vi.fn>>).listAcpAgentSessions).toHaveBeenCalledWith("provider", "project");
    expect(listed.sessions[0]?.sessionId).toBe(scopedId("b", "sess-1"));
  });

  it("retains federated stored attachment blob references in transcripts and routes fetches to the owning host", async () => {
    const { client, b } = setup();
    const rawBlobId = "a".repeat(64);
    (b as unknown as Record<string, unknown>).getChatDetail = vi.fn(async () => ({
      chat: { id: "chat-1", runId: "chat-1", status: "completed" },
      steps: [{
        id: "step-1",
        chatId: "chat-1",
        eventType: "output",
        title: "Assistant",
        content: "",
        createdAt: "2026-12-06T20:00:00Z",
        metadataJson: JSON.stringify({
          attachments: [
            { fileName: "diagram.png", mimeType: "image/png", blobId: rawBlobId, byteLength: 1024 },
            { fileName: "bad.png", mimeType: "image/png", blobId: "../escape", byteLength: 12 },
          ],
        }),
      }],
    }));
    (b as unknown as Record<string, unknown>).getAttachmentBlob = vi.fn(async (id: string) => ({
      blobId: id,
      dataBase64: "iVBORw0KGgo=",
    }));

    const detail = await client.getChatDetail(scopedId("b", "chat-1"));
    const stored = extractStoredAttachmentsFromMetadata(JSON.parse(detail.steps[0]!.metadataJson) as Record<string, unknown>);
    expect(stored).toEqual([{
      fileName: "diagram.png",
      mimeType: "image/png",
      blobId: scopedId("b", rawBlobId),
      byteLength: 1024,
    }]);
    // Host-side validator remains strict 64-hex while transcript reader accepts scoped references.
    expect(isAttachmentBlobId(stored[0]!.blobId)).toBe(false);
    expect(isAttachmentBlobId(rawBlobId)).toBe(true);

    const blob = await client.getAttachmentBlob(stored[0]!.blobId!);
    expect((b as unknown as Record<string, ReturnType<typeof vi.fn>>).getAttachmentBlob).toHaveBeenCalledWith(rawBlobId);
    expect(blob).toEqual({ blobId: scopedId("b", rawBlobId), dataBase64: "iVBORw0KGgo=" });
  });

  it("treats countContextTokens as read-only without refreshing the host snapshot", async () => {
    const { a, manager, client } = setup();
    (a as unknown as Record<string, unknown>).countContextTokens = vi.fn(async () => ({ prompt: 5, history: 12 }));

    const counts = await client.countContextTokens("hello", "world");
    expect(counts).toEqual({ prompt: 5, history: 12 });
    expect(manager.refresh).not.toHaveBeenCalled();
  });
});
