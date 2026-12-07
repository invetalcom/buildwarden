import { APP_SETTING_KEYS, REMOTE_ACCESS_PROTOCOL_VERSION, type AppSnapshot, type RemoteRpcResponse } from "@buildwarden/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRemoteBuildWardenClient,
  listRemoteMutationMethodsMissingScopePolicy,
  RemoteSessionExpiredError,
} from "./remote-buildwarden-client";

const snapshot = {
  projects: [],
  providerAccounts: [],
  models: [],
  runs: [],
  chats: [],
  bookmarks: [],
  chatBookmarks: [],
  settings: {},
  selectedProjectId: null,
  selectedRunId: null,
} as unknown as AppSnapshot;

const storage = new Map<string, string>();

const rpcResponse = (result: unknown, requestId = "request-id"): Response => new Response(JSON.stringify({
  protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
  requestId,
  ok: true,
  result,
} satisfies RemoteRpcResponse), { status: 200, headers: { "Content-Type": "application/json" } });

describe("remote BuildWarden client", () => {
  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("window", {
      location: { origin: "http://127.0.0.1:47831" },
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
      open: vi.fn(() => ({})),
    });
    vi.stubGlobal("crypto", { randomUUID: () => "request-id" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defines an authorization policy for every allowlisted remote mutation", () => {
    expect(listRemoteMutationMethodsMissingScopePolicy()).toEqual([]);
  });

  it("allows history pagination, run user-input search, and admin-scoped ACP registry listing", async () => {
    const called: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { method } = JSON.parse(String(init?.body)) as { method: string };
      called.push(method);
      if (method === "searchRunUserInput") return rpcResponse(["run-1"]);
      if (method === "listAcpRegistryAgents") return rpcResponse([]);
      return rpcResponse({ steps: [], page: { hasMore: false, beforeCursor: null, snapshotRevision: "1" }, stale: false });
    });

    const readClient = createRemoteBuildWardenClient({ fetch: fetcher, scopes: ["state:read"] });
    await readClient.getEarlierRunHistory("run-1", { beforeCursor: "c1", snapshotRevision: "1" });
    await readClient.getEarlierChatHistory("chat-1", { beforeCursor: "c1", snapshotRevision: "1" });
    await expect(readClient.searchRunUserInput("hello")).resolves.toEqual(["run-1"]);
    await expect(readClient.listAcpRegistryAgents()).rejects.toThrow("missing admin");
    expect(called).toEqual(["getEarlierRunHistory", "getEarlierChatHistory", "searchRunUserInput"]);

    const adminClient = createRemoteBuildWardenClient({ fetch: fetcher, scopes: ["state:read", "admin"] });
    await expect(adminClient.listAcpRegistryAgents()).resolves.toEqual([]);
    expect(called.at(-1)).toBe("listAcpRegistryAgents");
  });

  it("gets saved items and chat matches from a host that is too old to list and search them itself", async () => {
    const savedRun = { id: "saved-run", originalRunId: "run", projectName: "Kanban", prompt: "Redesign", title: null, bookmarkedAt: "2026-10-28T10:00:00Z",
      steps: [{ title: "Summary", eventType: "output", content: "Improved contrast" }] };
    const savedChat = { id: "saved-chat", originalChatId: "chat", prompt: "Explain signals", title: null, bookmarkedAt: "2026-10-29T10:00:00Z", steps: [] };
    const chats = [{ chat: { id: "chat-1", prompt: "Ideas", title: null }, steps: [{ title: "Reply", eventType: "output", content: "Use dependency tracking" }] }];
    const olderHost: Record<string, unknown> = { getBookmarksWithSteps: [savedRun], getChatBookmarksWithSteps: [savedChat], listChatsWithSteps: chats };
    const methods: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { method } = JSON.parse(String(init?.body)) as { method: string };
      methods.push(method);
      if (method in olderHost) return rpcResponse(olderHost[method]);
      return new Response(JSON.stringify({
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, requestId: "request-id", ok: false,
        error: { code: "method-not-found", message: "The requested operation is not available." },
      } satisfies RemoteRpcResponse), { status: 200 });
    });
    const client = createRemoteBuildWardenClient({ fetch: fetcher, scopes: ["state:read"] });

    const entries = await client.listBookmarkEntries();
    expect(entries.map((entry) => entry.id)).toEqual(["saved-chat", "saved-run"]);
    expect(entries.every((entry) => !("steps" in entry))).toBe(true);
    await expect(client.getBookmarkWithSteps("saved-run")).resolves.toEqual(savedRun);
    await expect(client.getBookmarkWithSteps("missing")).resolves.toBeNull();
    await expect(client.searchBookmarks("CONTRAST")).resolves.toEqual(["saved-run"]);
    await expect(client.listChats()).resolves.toEqual([chats[0]!.chat]);
    await expect(client.searchChats("dependency")).resolves.toEqual(["chat-1"]);
    expect(methods.slice(0, 3)).toEqual(["listBookmarkEntries", "getBookmarksWithSteps", "getChatBookmarksWithSteps"]);

    // An empty text matches nothing, as on a current host, and loads no history for it.
    methods.length = 0;
    await expect(client.searchBookmarks("  ")).resolves.toEqual([]);
    await expect(client.searchChats("")).resolves.toEqual([]);
    expect(methods).toEqual(["searchBookmarks", "searchChats"]);
  });

  it("does not hide another failure of a saved-items request behind the older calls", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, requestId: "request-id", ok: false,
      error: { code: "operation-failed", message: "The database is busy." },
    } satisfies RemoteRpcResponse), { status: 200 }));
    const client = createRemoteBuildWardenClient({ fetch: fetcher, scopes: ["state:read"] });
    await expect(client.searchBookmarks("contrast")).rejects.toThrow("The database is busy.");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("allows reading subscription limits but requires admin access to spend reset credits", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => rpcResponse({ accounts: [] }));
    const client = createRemoteBuildWardenClient({ fetch: fetcher, scopes: ["state:read"] });
    await expect(client.getSubscriptionLimits({})).resolves.toEqual({ accounts: [] });
    await expect(client.useSubscriptionReset({ accountId: "codex", actionToken: "test-token" })).rejects.toThrow("settings access");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("allows read-only clients to discover installed subscription providers", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => rpcResponse(["codex-cli"]));
    const client = createRemoteBuildWardenClient({ fetch: fetcher, scopes: ["state:read"] });
    await expect(client.getSubscriptionLimitsAvailability()).resolves.toEqual(["codex-cli"]);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({ method: "getSubscriptionLimitsAvailability", args: [] });
  });

  it.each(["/host-a", "host-a", "https://example.com/host-a"])("accepts the fetch prefix %s and resolves a stable draft scope", async (baseUrl) => {
    const fetcher = vi.fn<typeof fetch>(async () => rpcResponse(snapshot));
    const client = createRemoteBuildWardenClient({ baseUrl, fetch: fetcher });
    const expected = baseUrl.startsWith("https:") ? baseUrl : "http://127.0.0.1:47831/host-a";
    expect(client.draftScopeId).toBe(`remote:${expected}`);
    await client.getSnapshot();
    expect(fetcher.mock.calls[0]?.[0]).toBe(`${baseUrl}/api/v1/rpc`);
    expect(createRemoteBuildWardenClient({ baseUrl: expected }).draftScopeId).toBe(client.draftScopeId);
    expect(createRemoteBuildWardenClient({ baseUrl: "/host-b" }).draftScopeId).not.toBe(client.draftScopeId);
  });

  it("falls back to a stable draft scope when URL resolution fails", () => {
    const client = createRemoteBuildWardenClient({ baseUrl: "http://[invalid" });
    expect(client.draftScopeId).toBe("remote:http://[invalid");
  });

  it("shares browser preferences between live instances without sharing host configuration", async () => {
    const first = createRemoteBuildWardenClient({ baseUrl: "https://first.ts.net", fetch: async () => rpcResponse(snapshot) });
    const second = createRemoteBuildWardenClient({ baseUrl: "https://second.ts.net", fetch: async () => rpcResponse(snapshot) });
    await first.setAppSetting(APP_SETTING_KEYS.darkMode, "true");
    await second.setAppSetting(APP_SETTING_KEYS.sidebarHideActiveRuns, "true");
    expect((await first.getSnapshot()).settings).toMatchObject({
      [APP_SETTING_KEYS.darkMode]: "true", [APP_SETTING_KEYS.sidebarHideActiveRuns]: "true",
    });
    expect((await second.getSnapshot()).settings[APP_SETTING_KEYS.darkMode]).toBe("true");
    await expect(second.setAppSetting(APP_SETTING_KEYS.shellAllowlistExtra, "[]")).rejects.toThrow();
  });

  it("blocks commands after an instance disconnects without blocking background recovery reads", async () => {
    let connected = false;
    const fetcher = vi.fn<typeof fetch>(async () => rpcResponse(snapshot));
    const client = createRemoteBuildWardenClient({ fetch: fetcher, scopes: ["state:read", "run:operate"], canSendMutations: () => connected, backgroundReadTimeoutMs: 15_000 });
    await expect(client.acknowledgeAttentionItems(["request"])).rejects.toThrow("not connected");
    expect(fetcher).not.toHaveBeenCalled();
    await client.refreshSnapshot();
    expect(fetcher).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    connected = true;
    await client.acknowledgeAttentionItems(["request"]);
    expect(fetcher.mock.calls.at(-1)?.[1]).not.toHaveProperty("signal");
  });

  it("requires run operation access and sends batch acknowledgements as one command", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string };
      return rpcResponse(undefined, request.requestId);
    });
    const readOnly = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });
    await expect(readOnly.acknowledgeAttentionItems(["a", "b"])).rejects.toThrow("read-only remote client");
    expect(fetcher).not.toHaveBeenCalled();
    const writable = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch, scopes: ["state:read", "run:operate"] });
    await writable.acknowledgeAttentionItems(["a", "b"]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      method: "acknowledgeAttentionItems", args: [["a", "b"]], idempotencyKey: "request-id",
    });
  });

  it("dispatches allowlisted reads through the versioned RPC envelope", async () => {
    const fetcher = vi.fn(async () => rpcResponse(snapshot));
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });

    await expect(client.getSnapshot()).resolves.toMatchObject({ projects: [], selectedRunId: null });
    expect(client.capabilities).toMatchObject({
      platform: "web",
      mutations: false,
      bookmarkMutations: false,
      runListVisibilityMutations: false,
      settings: false,
      liveEvents: true,
    });
    expect(fetcher).toHaveBeenCalledWith("/api/v1/rpc", expect.objectContaining({
      method: "POST",
      credentials: "same-origin",
      body: JSON.stringify({
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        requestId: "request-id",
        method: "getSnapshot",
        args: [],
      }),
    }));
  });

  it("allows read-only remote sessions to query filtered project activity", async () => {
    const queryResult = { summary: { commits: 0 }, groups: [], contributors: [], modules: [], weekdays: [], commits: [] };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string };
      return rpcResponse(queryResult, request.requestId);
    });
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });

    await expect(client.queryProjectActivity({ projectId: "project-1", groupBy: "month" })).resolves.toMatchObject({ summary: { commits: 0 } });
    expect(JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit | undefined)?.body))).toMatchObject({
      method: "queryProjectActivity",
      args: [{ projectId: "project-1", groupBy: "month" }],
    });
  });

  it("allows automation reads but rejects automation changes for read-only sessions", async () => {
    const automation = { id: "automation-1", projectId: "project-1", attachments: [] };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string };
      return rpcResponse(automation, request.requestId);
    });
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });

    expect(client.capabilities.automationMutations).toBe(false);
    await expect(client.getProjectAutomation("automation-1")).resolves.toEqual(automation);
    await expect(client.runProjectAutomationNow("automation-1")).rejects.toThrow("read-only remote client");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("sends automation mutations only for admin sessions", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string };
      return rpcResponse(undefined, request.requestId);
    });
    const client = createRemoteBuildWardenClient({
      fetch: fetcher as typeof fetch,
      scopes: ["state:read", "admin"],
    });

    expect(client.capabilities.automationMutations).toBe(true);
    await client.deleteProjectAutomation("automation-1");
    expect(JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit | undefined)?.body))).toMatchObject({
      method: "deleteProjectAutomation",
      args: ["automation-1"],
      idempotencyKey: "request-id",
    });
  });

  it("answers an unchanged refresh with the snapshot of the revision it sent, also when refreshes overlap", async () => {
    const answers: Array<(body: unknown) => void> = [];
    const sent: unknown[] = [];
    const fetcher = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      sent.push((JSON.parse(String(init?.body)) as { args: unknown[] }).args[0]);
      return new Promise<Response>((resolve) => { answers.push((body) => resolve(rpcResponse(body))); });
    });
    const named = (id: string) => ({ ...snapshot, projects: [{ project: { id }, runs: [], forLaterRuns: [], orchestratedRuns: [], tasks: [], insights: [], labThreads: [], loops: [] }] });
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });
    const older = client.refreshSnapshot();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const newer = client.refreshSnapshot();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!({ revision: "r2", snapshot: named("new") });
    await newer;
    const unchanged = client.refreshSnapshot();
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    expect(sent[2]).toBe("r2");
    // The older request answers last of the two that sent no revision.
    answers[0]!({ revision: "r1", snapshot: named("old") });
    await older;
    answers[2]!({ revision: "r2", snapshot: null });
    expect((await unchanged).projects[0]?.project.id).toBe("new");
  });

  it("skips the snapshot body while it is unchanged and falls back on older hosts", async () => {
    const project = { project: { id: "p" }, runs: [
      { id: "live", status: "running" }, { id: "done", status: "completed" }, { id: "coordinator", status: "completed", orchestrationStatus: "waiting" },
    ], forLaterRuns: [], orchestratedRuns: [], tasks: [], insights: [], labThreads: [], loops: [] };
    const sent: unknown[][] = [];
    let revision = "r1";
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { method: string; args: unknown[] };
      sent.push([request.method, ...request.args]);
      return rpcResponse({ revision, snapshot: request.args[0] === revision ? null : { ...snapshot, projects: [project] } });
    });
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });
    const first = await client.refreshSnapshot();
    expect(first.projects[0]?.activeRuns.map((run) => run.id)).toEqual(["live", "coordinator"]);
    expect(first.projects[0]?.recentRuns.map((run) => run.id)).toEqual(["live", "done", "coordinator"]);
    expect((await client.refreshSnapshot()).projects).toEqual(first.projects);
    revision = "r2";
    await client.refreshSnapshot();
    expect(sent).toEqual([["refreshSnapshotIfChanged", null], ["refreshSnapshotIfChanged", "r1"], ["refreshSnapshotIfChanged", "r1"]]);

    const older = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { method: string };
      return request.method === "refreshSnapshot" ? rpcResponse(snapshot) : new Response(JSON.stringify({
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, requestId: "request-id", ok: false,
        error: { code: "method-not-found", message: "The requested operation is not available." },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const olderClient = createRemoteBuildWardenClient({ fetch: older as typeof fetch });
    await olderClient.refreshSnapshot();
    await olderClient.refreshSnapshot();
    expect(older.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { method: string }).method))
      .toEqual(["refreshSnapshotIfChanged", "refreshSnapshot", "refreshSnapshot"]);
  });

  it("keeps navigation and UI preferences local without mutating the host", async () => {
    const fetcher = vi.fn(async () => rpcResponse({ revision: "r1", snapshot }));
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });

    await client.selectProject("project-1");
    await client.activateRun("run-1");
    await client.setAppSetting(APP_SETTING_KEYS.darkMode, "true");
    await client.setAppSetting(APP_SETTING_KEYS.sidebarHideActiveRuns, "true");
    await client.setAppSetting(APP_SETTING_KEYS.sidebarUncategorizedSection, "false");
    const loaded = await client.refreshSnapshot();

    expect(loaded.selectedProjectId).toBe("project-1");
    expect(loaded.selectedRunId).toBe("run-1");
    expect(loaded.settings[APP_SETTING_KEYS.darkMode]).toBe("true");
    expect(loaded.settings[APP_SETTING_KEYS.sidebarHideActiveRuns]).toBe("true");
    expect(loaded.settings[APP_SETTING_KEYS.sidebarUncategorizedSection]).toBe("false");
    expect(fetcher).toHaveBeenCalledOnce();
    const reopened = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });
    expect((await reopened.refreshSnapshot()).settings[APP_SETTING_KEYS.sidebarHideActiveRuns]).toBe("true");
    expect((await reopened.refreshSnapshot()).settings[APP_SETTING_KEYS.sidebarUncategorizedSection]).toBe("false");
  });

  it("reads only the asked settings, including browser preferences", async () => {
    const fetcher = vi.fn(async () => rpcResponse(snapshot));
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });
    await client.setAppSetting(APP_SETTING_KEYS.sidebarHideActiveRuns, "true");

    expect(await client.getAppSettings([APP_SETTING_KEYS.sidebarHideActiveRuns, "not-set"])).toEqual({ [APP_SETTING_KEYS.sidebarHideActiveRuns]: "true" });
  });

  it("omits trailing undefined optional arguments from RPC requests", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string };
      return rpcResponse({ path: null, parentPath: null, entries: [] }, request.requestId);
    });
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });

    await expect(client.listHostDirectories(undefined)).resolves.toEqual({ path: null, parentPath: null, entries: [] });
    expect(JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit | undefined)?.body))).toMatchObject({
      method: "listHostDirectories",
      args: [],
    });
  });

  it("rejects host setting writes when the session lacks settings capability", async () => {
    const fetcher = vi.fn(async () => rpcResponse(undefined));
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch });

    await expect(client.setAppSetting(APP_SETTING_KEYS.darkMode, "true")).resolves.toBeUndefined();
    await expect(client.setAppSetting(APP_SETTING_KEYS.shellAllowlistExtra, "[]"))
      .rejects.toThrow('"setAppSetting" is not available for this remote session.');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects unsupported mutations and reports revoked sessions", async () => {
    const expired = vi.fn();
    const client = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => new Response(JSON.stringify({ error: "Authentication required." }), { status: 401 })) as typeof fetch,
      onSessionExpired: expired,
    });

    await expect(client.createChat({ prompt: "no", modelId: "model", providerAccountId: "provider" })).rejects.toThrow("read-only remote client");
    await expect(client.getSnapshot()).rejects.toBeInstanceOf(RemoteSessionExpiredError);
    expect(expired).toHaveBeenCalledOnce();
  });

  it("derives mutation capabilities from scopes and retries commands with the same persisted key", async () => {
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new TypeError("connection reset"))
      .mockResolvedValueOnce(rpcResponse(undefined));
    const client = createRemoteBuildWardenClient({
      fetch: fetcher as typeof fetch,
      scopes: ["state:read", "run:operate"],
    });

    expect(client.capabilities).toMatchObject({
      mutations: true,
      runMutations: true,
      chatMutations: false,
      gitMutations: false,
      embeddedTerminal: false,
    });
    await expect(client.cancelRun("run-1")).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const firstBody = (fetcher.mock.calls[0]?.[1] as RequestInit | undefined)?.body;
    const retryBody = (fetcher.mock.calls[1]?.[1] as RequestInit | undefined)?.body;
    expect(retryBody).toBe(firstBody);
    expect(JSON.parse(String(firstBody))).toMatchObject({
      method: "cancelRun",
      args: ["run-1"],
      idempotencyKey: "request-id",
    });
    await expect(client.createChat({ prompt: "no", modelId: "model", providerAccountId: "provider" }))
      .rejects.toThrow("not available for this remote session");
  });

  it("dispatches mobile run helpers through their scoped remote operations", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { method: string; requestId: string };
      let result: unknown = null;
      if (request.method === "suggestCommitMessage") result = "Generated commit message";
      else if (request.method === "suggestRunPullRequestDraft") {
        result = { title: "Generated title", commitMessage: "Generated commit", description: "Generated description" };
      } else if (request.method === "suggestRunPullRequestDescription") result = "Generated PR description";
      return rpcResponse(result, request.requestId);
    });
    const client = createRemoteBuildWardenClient({
      fetch: fetcher as typeof fetch,
      scopes: ["state:read", "run:operate", "chat:operate", "git:write"],
    });

    await expect(client.suggestCommitMessage("run-1")).resolves.toBe("Generated commit message");
    await expect(client.suggestRunPullRequestDescription("run-1", "main", "Title"))
      .resolves.toBe("Generated PR description");
    await expect(client.suggestRunPullRequestDraft("run-1", "main")).resolves.toEqual({
      title: "Generated title",
      commitMessage: "Generated commit",
      description: "Generated description",
    });
    await client.createRunPullRequest(
      "run-1",
      "main",
      "Title",
      undefined,
      "Generated PR description",
      "Commit open changes",
    );
    await client.addRunNote("run-1", { content: "Remember this" });
    await client.updateRunNote("note-1", { status: "closed" });
    await client.deleteRunNote("note-1");
    await expect(client.getRunChat("run-1")).resolves.toBeNull();
    await client.createRunChat("run-1", { modelId: "model-1", prompt: "What changed?" });

    const requests = fetcher.mock.calls.map(([, init]) =>
      JSON.parse(String((init as RequestInit).body)) as { method: string; idempotencyKey?: string });
    expect(requests.map(({ method }) => method)).toEqual([
      "suggestCommitMessage",
      "suggestRunPullRequestDescription",
      "suggestRunPullRequestDraft",
      "createRunPullRequest",
      "addRunNote",
      "updateRunNote",
      "deleteRunNote",
      "getRunChat",
      "createRunChat",
    ]);
    expect(requests.filter(({ method }) => method !== "getRunChat"))
      .toSatisfy((items: Array<{ idempotencyKey?: string }>) => items.every((item) => item.idempotencyKey === "request-id"));
    expect(requests.find(({ method }) => method === "getRunChat")?.idempotencyKey).toBeUndefined();
    const createRequest = fetcher.mock.calls
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { method: string; args: unknown[] })
      .find(({ method }) => method === "createRunPullRequest");
    expect(createRequest?.args).toEqual([
      "run-1",
      "main",
      "Title",
      null,
      "Generated PR description",
      "Commit open changes",
    ]);
  });

  it("requires both run operation and admin scopes to refresh orchestration settings", () => {
    const adminOnly = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      scopes: ["state:read", "admin"],
    });
    const runAdmin = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      scopes: ["state:read", "run:operate", "admin"],
    });

    expect(adminOnly.capabilities.orchestrationSettings).toBe(false);
    expect(runAdmin.capabilities.orchestrationSettings).toBe(true);
  });

  it("keeps provider CLI updates local and unsubscribed for sessions without settings access", async () => {
    const fetcher = vi.fn(async () => rpcResponse(snapshot));
    const webSocketFactory = vi.fn();
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch, webSocketFactory });

    await expect(client.getProviderCliUpdates()).resolves.toMatchObject({ enabled: false, providers: [] });
    await expect(client.checkProviderCliUpdates()).rejects.toThrow("settings access");
    await expect(client.runProviderCliUpdate("claude-code")).rejects.toThrow("settings access");
    // Subscribing would make the host reject the whole event subscription for this session.
    client.onProviderCliUpdatesChanged(vi.fn())();
    expect(fetcher).not.toHaveBeenCalled();
    expect(webSocketFactory).not.toHaveBeenCalled();
  });

  it("runs provider CLI updates on the host for admin sessions and subscribes to their events", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string };
      return rpcResponse({ enabled: true, notify: true, checking: false, lastCheckedAt: null, providers: [] }, request.requestId);
    });
    const socket = { readyState: 0, addEventListener: vi.fn(), send: vi.fn(), close: vi.fn() };
    const webSocketFactory = vi.fn(() => socket as unknown as WebSocket);
    const client = createRemoteBuildWardenClient({
      fetch: fetcher as typeof fetch,
      scopes: ["state:read", "admin"],
      webSocketFactory,
    });

    await client.runProviderCliUpdate("codex-cli");
    expect(JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit | undefined)?.body))).toMatchObject({
      method: "runProviderCliUpdate",
      args: ["codex-cli"],
      idempotencyKey: "request-id",
    });
    const unsubscribe = client.onProviderCliUpdatesChanged(vi.fn());
    expect(webSocketFactory).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("reads host processes and routes actions through the owner's operate scope", async () => {
    const empty = { owner: { kind: "run", id: "run-1" }, supported: true, processes: [], updatedAt: "2026-11-18T00:00:00.000Z" };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string };
      return rpcResponse(empty, request.requestId);
    });
    const socket = { readyState: 0, addEventListener: vi.fn(), send: vi.fn(), close: vi.fn() };
    const webSocketFactory = vi.fn(() => socket as unknown as WebSocket);
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch, scopes: ["state:read", "run:operate"], webSocketFactory });
    const bodies = () => fetcher.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { method: string; args: unknown[]; idempotencyKey?: string });

    expect(client.capabilities.processInspection).toBe(true);
    await client.getOwnedProcesses({ kind: "run", id: "run-1" });
    await client.getOwnedProcessOutput({ kind: "run", id: "run-1" }, "4100-1");
    await client.manageOwnedProcesses({ owner: { kind: "run", id: "run-1" }, action: "stop", processId: "4100-1" });
    await expect(client.manageOwnedProcesses({ owner: { kind: "chat", id: "chat-1" }, action: "stop-all" })).rejects.toThrow("operate chats");
    expect(bodies()).toEqual([
      expect.objectContaining({ method: "getOwnedProcesses", args: [{ kind: "run", id: "run-1" }] }),
      expect.objectContaining({ method: "getOwnedProcessOutput", args: [{ kind: "run", id: "run-1" }, "4100-1"] }),
      expect.objectContaining({ method: "manageRunOwnedProcesses", idempotencyKey: "request-id" }),
    ]);
    expect(bodies()[0]?.idempotencyKey).toBeUndefined();

    const unsubscribe = client.onOwnedProcessesChanged(vi.fn());
    expect(webSocketFactory).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("routes chat process actions through the chat scope", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { requestId: string };
      return rpcResponse({ owner: { kind: "chat", id: "chat-1" }, supported: true, processes: [], updatedAt: "" }, request.requestId);
    });
    const client = createRemoteBuildWardenClient({ fetch: fetcher as typeof fetch, scopes: ["state:read", "chat:operate"] });
    await client.manageOwnedProcesses({ owner: { kind: "chat", id: "chat-1" }, action: "clear-exited" });
    await expect(client.manageOwnedProcesses({ owner: { kind: "run", id: "run-1" }, action: "kill-all" })).rejects.toThrow("operate runs");
    expect(JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({ method: "manageChatOwnedProcesses" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("disables live events when the session cannot read state", () => {
    const webSocketFactory = vi.fn();
    const client = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      scopes: ["admin"],
      webSocketFactory,
    });

    expect(client.capabilities.liveEvents).toBe(false);
    const unsubscribe = client.onRunEvent(vi.fn());
    expect(webSocketFactory).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("enables scoped project workflows and host settings for control sessions", async () => {
    const hostSnapshot = {
      ...snapshot,
      settings: { [APP_SETTING_KEYS.shellAllowlistExtra]: "[]" },
    } as AppSnapshot;
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { method: string; requestId: string };
      return rpcResponse(request.method === "getSnapshot" ? hostSnapshot : undefined, request.requestId);
    });
    const client = createRemoteBuildWardenClient({
      fetch: fetcher as typeof fetch,
      scopes: ["state:read", "run:operate", "chat:operate", "git:write", "admin"],
    });

    expect(client.capabilities).toMatchObject({
      settings: true,
      bookmarkMutations: true,
      runListVisibilityMutations: true,
      taskMutations: true,
      automationMutations: true,
      insightMutations: true,
      projectLabMutations: true,
      projectLoopMutations: true,
      prReview: true,
      projectSettingsMutations: true,
    });
    await expect(client.getSnapshot()).resolves.toMatchObject({
      settings: { [APP_SETTING_KEYS.shellAllowlistExtra]: "[]" },
    });
    await client.setAppSetting(APP_SETTING_KEYS.shellAllowlistExtra, JSON.stringify(["git status"]));
    await client.setRunListVisibility("run-1", "for-later");
    await client.createRunSection("This week", "#a78bfa");
    await client.setRunSectionColor("section-1", "#facc15");
    await client.renameRunSection("section-1", "Current");
    await client.reorderRunSections(["section-1"]);
    await client.updateRunOrganization("run-1", { sectionId: "section-1", tags: ["auth"] });
    await client.deleteRunSection("section-1");
    await client.addBookmark("run-1");
    await client.addChatBookmark("chat-1");
    await client.generateProjectInsight({ projectId: "project-1", kind: "activity" });

    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)).method)).toEqual([
      "getSnapshot",
      "setAppSetting",
      "setRunListVisibility",
      "createRunSection", "setRunSectionColor", "renameRunSection", "reorderRunSections", "updateRunOrganization", "deleteRunSection",
      "addBookmark",
      "addChatBookmark",
      "generateProjectInsight",
    ]);
  });

  it("uses an origin-bound bearer for hosted HTTP and authenticates WebSockets before subscribing", async () => {
    type SocketListener = (event: { data?: string; code?: number }) => void;
    const handlers = new Map<string, SocketListener[]>();
    const sent: string[] = [];
    const socket = {
      readyState: 0,
      addEventListener: (type: string, listener: SocketListener) => {
        handlers.set(type, [...(handlers.get(type) ?? []), listener]);
      },
      send: (message: string) => sent.push(message),
      close: vi.fn(),
    };
    const emit = (type: string, event: { data?: string; code?: number } = {}) =>
      handlers.get(type)?.forEach((handler) => handler(event));
    const fetcher = vi.fn(async () => rpcResponse(snapshot));
    const client = createRemoteBuildWardenClient({
      baseUrl: "https://host.tailnet.ts.net",
      sessionToken: "hosted-session-token",
      fetch: fetcher as typeof fetch,
      webSocketFactory: (url) => {
        expect(url).toBe(`wss://host.tailnet.ts.net/api/v1/events?protocolVersion=${String(REMOTE_ACCESS_PROTOCOL_VERSION)}&streamEncoding=step-delta-v1`);
        return socket as unknown as WebSocket;
      },
    });

    await client.getSnapshot();
    expect(fetcher).toHaveBeenCalledWith("https://host.tailnet.ts.net/api/v1/rpc", expect.objectContaining({
      credentials: "omit",
      headers: expect.objectContaining({ Authorization: "Bearer hosted-session-token" }),
    }));

    const unsubscribe = client.onRunEvent(vi.fn());
    socket.readyState = 1;
    emit("open");
    expect(JSON.parse(sent[0] ?? "{}")).toMatchObject({ type: "authenticate", token: "hosted-session-token" });
    expect(sent).toHaveLength(1);
    emit("message", { data: JSON.stringify({
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      type: "authenticated",
      requestId: "request-id",
      session: {
        id: "session-1",
        label: "Hosted browser",
        scopes: ["state:read"],
        createdAt: "2026-07-16T00:00:00.000Z",
        expiresAt: "2026-10-14T00:00:00.000Z",
        lastUsedAt: "2026-07-16T00:00:00.000Z",
        revokedAt: null,
        clientOrigin: "https://buildwarden.example.com",
      },
    }) });
    expect(JSON.parse(sent[1] ?? "{}")).toMatchObject({ type: "subscribe", events: ["run"] });
    unsubscribe();
  });

  it("asks for automation events only from hosts that announce them", () => {
    type SocketListener = (event: { data?: string; code?: number }) => void;
    const connect = () => {
      const handlers = new Map<string, SocketListener[]>();
      const sent: string[] = [];
      const socket = {
        readyState: 0,
        addEventListener: (type: string, listener: SocketListener) => {
          handlers.set(type, [...(handlers.get(type) ?? []), listener]);
        },
        send: (message: string) => sent.push(message),
        close: vi.fn(),
      };
      const emit = (type: string, event: { data?: string } = {}) => handlers.get(type)?.forEach((handler) => handler(event));
      const client = createRemoteBuildWardenClient({ fetch: vi.fn() as unknown as typeof fetch, webSocketFactory: () => socket as unknown as WebSocket });
      client.onRunEvent(vi.fn());
      client.onAutomationWorkflowChanged(vi.fn());
      socket.readyState = 1;
      emit("open");
      const hello = (capabilities: string[]) => emit("message", { data: JSON.stringify({
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, type: "hello", info: { capabilities },
      }) });
      return { sent: () => sent.map((message) => JSON.parse(message) as { events: string[] }), hello };
    };

    const current = connect();
    expect(current.sent()[0]?.events).toEqual(["run"]);
    current.hello(["rpc", "events:run", "events:automation"]);
    expect(current.sent()[1]?.events).toEqual(["run", "automation"]);

    const older = connect();
    older.hello(["rpc", "events:run"]);
    expect(older.sent().map((message) => message.events)).toEqual([["run"]]);
  });

  it("publishes validated live events from the authenticated WebSocket", () => {
    type SocketListener = (event: { data?: string; code?: number }) => void;
    const handlers = new Map<string, SocketListener[]>();
    const sent: string[] = [];
    const socket = {
      readyState: 0,
      addEventListener: (type: string, listener: SocketListener) => {
        handlers.set(type, [...(handlers.get(type) ?? []), listener]);
      },
      send: (message: string) => sent.push(message),
      close: vi.fn(),
    };
    const emit = (type: string, event: { data?: string; code?: number } = {}) =>
      handlers.get(type)?.forEach((handler) => handler(event));
    const client = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      webSocketFactory: (url) => {
        expect(url).toBe(`ws://127.0.0.1:47831/api/v1/events?protocolVersion=${String(REMOTE_ACCESS_PROTOCOL_VERSION)}&streamEncoding=step-delta-v1`);
        return socket as unknown as WebSocket;
      },
    });
    const onRunEvent = vi.fn();
    const unsubscribe = client.onRunEvent(onRunEvent);
    const onOrganizationChanged = vi.fn();
    const unsubscribeOrganization = client.onRunOrganizationChanged(onOrganizationChanged);

    socket.readyState = 1;
    emit("open");
    expect(JSON.parse(sent[0] ?? "{}")).toMatchObject({ type: "subscribe", events: ["run", "run-organization"] });

    emit("message", { data: JSON.stringify({
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      type: "event",
      sequence: 1,
      event: "run",
      payload: { runId: "run-1", type: "status", title: "Run completed", content: "Done", createdAt: new Date().toISOString() },
    }) });
    emit("message", { data: JSON.stringify({ protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, type: "event", sequence: 2, event: "run", payload: {} }) });

    expect(onRunEvent).toHaveBeenCalledOnce();
    emit("message", { data: JSON.stringify({ protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, type: "event", sequence: 3,
      event: "run-organization", payload: { changedAt: new Date().toISOString() } }) });
    emit("message", { data: JSON.stringify({ protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION, type: "event", sequence: 4,
      event: "run-organization", payload: { changedAt: 42 } }) });
    expect(onOrganizationChanged).toHaveBeenCalledOnce();
    unsubscribe();
    unsubscribeOrganization();
    expect(socket.close).toHaveBeenCalledWith(1000, "No active subscriptions");
  });

  it("rebuilds streamed step deltas per connection and reconnects when they cannot apply", () => {
    vi.useFakeTimers();
    type SocketListener = (event: { data?: string; code?: number }) => void;
    const createSocket = () => {
      const handlers = new Map<string, SocketListener[]>();
      const socket = {
        readyState: 0,
        addEventListener: (type: string, listener: SocketListener) => {
          handlers.set(type, [...(handlers.get(type) ?? []), listener]);
        },
        send: vi.fn(),
        close: vi.fn((code?: number) => handlers.get("close")?.forEach((handler) => handler({ code }))),
        emit: (type: string, event: { data?: string; code?: number } = {}) => handlers.get(type)?.forEach((handler) => handler(event)),
      };
      return socket;
    };
    const sockets: Array<ReturnType<typeof createSocket>> = [];
    const client = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      webSocketFactory: () => {
        const socket = createSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    const onRunEvent = vi.fn();
    const unsubscribe = client.onRunEvent(onRunEvent);
    const open = (socket: ReturnType<typeof createSocket>) => {
      socket.readyState = 1;
      socket.emit("open");
    };
    const metadata = { streamId: "answer", replace: true };
    const runEvent = (sequence: number, step: Record<string, unknown>, streamEncoding?: Record<string, unknown>) => ({
      data: JSON.stringify({
        protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
        type: "event",
        sequence,
        event: "run",
        payload: {
          runId: "run-1", type: "output", title: "Agent output", content: "", metadata, createdAt: "2026-11-19T10:00:00.000Z",
          step: { id: "step-1", runId: "run-1", eventType: "output", title: "Agent output", metadataJson: "{}", createdAt: "2026-11-19T10:00:00.000Z", ...step },
          ...(streamEncoding ? { streamEncoding } : {}),
        },
      }),
    });
    open(sockets[0]);
    sockets[0].emit("message", runEvent(1, { content: "Hello" }));
    sockets[0].emit("message", runEvent(2, { content: "" }, { delta: { baseLength: 5, start: 5, text: " world" } }));
    expect(onRunEvent.mock.calls.map(([event]) => (event as { step: { content: string } }).step.content)).toEqual(["Hello", "Hello world"]);
    expect(onRunEvent.mock.calls[1][0]).not.toHaveProperty("streamEncoding");

    // A delta against text this connection never received closes it; the next connection starts clean.
    sockets[0].emit("message", runEvent(3, { content: "" }, { delta: { baseLength: 99, start: 99, text: "!" } }));
    expect(sockets[0].close).toHaveBeenCalledWith(4000, "Stream encoding out of sync");
    expect(onRunEvent).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    open(sockets[1]);
    sockets[1].emit("message", runEvent(4, { content: "Hello world!" }));
    expect(onRunEvent).toHaveBeenLastCalledWith(expect.objectContaining({ step: expect.objectContaining({ content: "Hello world!" }) }));
    unsubscribe();
    vi.useRealTimers();
  });

  it("waits for a hidden page to show before reconnecting a lost event socket", () => {
    vi.useFakeTimers();
    // These tests run without a DOM; a stand-in document is enough here.
    const page = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("document", page);
    const setHidden = (hidden: boolean) => {
      page.hidden = hidden;
      page.dispatchEvent(new Event("visibilitychange"));
    };
    const sockets: Array<{ close: (code?: number) => void; addEventListener: (type: string, listener: (event: { code?: number }) => void) => void }> = [];
    const client = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      webSocketFactory: () => {
        const closeHandlers: Array<(event: { code?: number }) => void> = [];
        const socket = {
          readyState: 0,
          addEventListener: (type: string, listener: (event: { code?: number }) => void) => {
            if (type === "close") closeHandlers.push(listener);
          },
          send: vi.fn(),
          close: (code?: number) => closeHandlers.forEach((handler) => handler({ code })),
        };
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    try {
      const unsubscribe = client.onRunEvent(vi.fn());
      setHidden(true);
      sockets[0].close(1006);
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(1);
      setHidden(false);
      expect(sockets).toHaveLength(2);
      // Visible pages keep the usual backoff.
      sockets[1].close(1006);
      vi.advanceTimersByTime(500);
      expect(sockets).toHaveLength(3);
      unsubscribe();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("subscribes to validated terminal events only for terminal-enabled sessions", () => {
    type SocketListener = (event: { data?: string; code?: number }) => void;
    const handlers = new Map<string, SocketListener[]>();
    const sent: string[] = [];
    const socket = {
      readyState: 0,
      addEventListener: (type: string, listener: SocketListener) => {
        handlers.set(type, [...(handlers.get(type) ?? []), listener]);
      },
      send: (message: string) => sent.push(message),
      close: vi.fn(),
    };
    const emit = (type: string, event: { data?: string; code?: number } = {}) =>
      handlers.get(type)?.forEach((handler) => handler(event));
    const client = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      scopes: ["state:read", "terminal:operate"],
      webSocketFactory: () => socket as unknown as WebSocket,
    });
    const onTerminalData = vi.fn();
    const unsubscribe = client.onRunTerminalData(onTerminalData);

    socket.readyState = 1;
    emit("open");
    expect(JSON.parse(sent[0] ?? "{}")).toMatchObject({ events: ["terminal-data"] });
    emit("message", { data: JSON.stringify({
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      type: "event",
      sequence: 1,
      event: "terminal-data",
      payload: { sessionId: "buildwarden-run-terminal:run-1", data: "ready\r\n" },
    }) });
    emit("message", { data: JSON.stringify({
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      type: "event",
      sequence: 2,
      event: "terminal-data",
      payload: { sessionId: 12, data: "invalid" },
    }) });

    expect(client.capabilities.embeddedTerminal).toBe(true);
    expect(client.capabilities.mutations).toBe(true);
    expect(onTerminalData).toHaveBeenCalledOnce();
    unsubscribe();
  });

  it("subscribes to bounded browser runs and sends browser input only for scoped sessions", async () => {
    type SocketListener = (event: { data?: string; code?: number }) => void;
    const handlers = new Map<string, SocketListener[]>();
    const sent: string[] = [];
    const socket = {
      readyState: 0,
      addEventListener: (type: string, listener: SocketListener) => {
        handlers.set(type, [...(handlers.get(type) ?? []), listener]);
      },
      send: (message: string) => sent.push(message),
      close: vi.fn(),
    };
    const emit = (type: string, event: { data?: string; code?: number } = {}) =>
      handlers.get(type)?.forEach((handler) => handler(event));
    const client = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      scopes: ["state:read", "browser:operate"],
      webSocketFactory: () => socket as unknown as WebSocket,
    });
    const onBrowserEvent = vi.fn();
    const unsubscribe = client.onRunBrowserEvent(onBrowserEvent, ["run-1"]);

    expect(client.capabilities.browserControl).toBe(true);
    expect(client.capabilities.mutations).toBe(true);
    socket.readyState = 1;
    emit("open");
    expect(JSON.parse(sent[0] ?? "{}")).toMatchObject({
      type: "subscribe",
      events: ["browser"],
      browserRunIds: ["run-1"],
    });

    emit("message", { data: JSON.stringify({
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      type: "event",
      sequence: 1,
      event: "browser",
      payload: {
        type: "state",
        runId: "run-2",
        state: {
          runId: "run-2",
          currentUrl: "https://example.com/ignored",
          title: "Ignored",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          inspecting: false,
          viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
        },
      },
    }) });
    emit("message", { data: JSON.stringify({
      protocolVersion: REMOTE_ACCESS_PROTOCOL_VERSION,
      type: "event",
      sequence: 2,
      event: "browser",
      payload: {
        type: "state",
        runId: "run-1",
        state: {
          runId: "run-1",
          currentUrl: "https://example.com/selected",
          title: "Selected",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          inspecting: false,
          viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
        },
      },
    }) });
    expect(onBrowserEvent).toHaveBeenCalledOnce();
    expect(onBrowserEvent).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-1" }));

    await client.sendRunBrowserInput({
      runId: "run-1",
      input: { type: "wheel", x: 20, y: 30, deltaX: 0, deltaY: 120 },
    });
    expect(JSON.parse(sent.at(-1) ?? "{}")).toMatchObject({
      type: "browser-input",
      runId: "run-1",
      input: { type: "wheel", x: 20, y: 30, deltaX: 0, deltaY: 120 },
    });
    await client.ensureRunBrowser({ runId: "run-1", initialUrl: "about:blank", viewport: { width: 800, height: 600 } });
    await client.getRunBrowserPreview("run-1");
    const additionalUnsubscribes = Array.from({ length: 7 }, (_, index) =>
      client.onRunBrowserEvent(vi.fn(), [`run-${String(index + 2)}`]));
    expect(() => client.onRunBrowserEvent(vi.fn(), ["run-9"]))
      .toThrow("at most eight runs");
    expect(JSON.parse(sent.at(-1) ?? "{}").browserRunIds).toHaveLength(8);
    additionalUnsubscribes.forEach((dispose) => dispose());
    unsubscribe();

    const readOnlyFetch = vi.fn(async () => rpcResponse(snapshot)) as typeof fetch;
    const readOnlyClient = createRemoteBuildWardenClient({
      fetch: readOnlyFetch,
      scopes: ["state:read"],
    });
    expect(readOnlyClient.capabilities.browserControl).toBe(false);
    await expect(readOnlyClient.getRunBrowserPreview("run-1")).rejects.toThrow("Re-pair the device");
    await expect(readOnlyClient.sendRunBrowserInput({
      runId: "run-1",
      input: { type: "text", text: "blocked" },
    })).rejects.toThrow("Re-pair the device");
    await expect(readOnlyClient.ensureRunBrowser({
      runId: "run-1",
      initialUrl: "about:blank",
      viewport: { width: 800, height: 600 },
    })).rejects.toThrow("Re-pair the device");
    expect(readOnlyFetch).not.toHaveBeenCalled();
  });

  it("notifies onLiveStreamReconnected subscribers after a WebSocket drop and reconnect", () => {
    vi.useFakeTimers();
    const sockets: Array<{ emit: (event: string, data?: unknown) => void; readyState: number }> = [];
    const onReconnected = vi.fn();
    const client = createRemoteBuildWardenClient({
      fetch: vi.fn(async () => rpcResponse(snapshot)) as typeof fetch,
      scopes: ["state:read"],
      heartbeatIntervalMs: 0,
      onReconnected,
      webSocketFactory: () => {
        const listeners = new Map<string, Array<(event: unknown) => void>>();
        const socket = {
          readyState: 1,
          send: vi.fn(),
          close: vi.fn(),
          addEventListener: (event: string, listener: (payload: unknown) => void) => {
            listeners.set(event, [...(listeners.get(event) ?? []), listener]);
          },
          emit: (event: string, data?: unknown) => {
            for (const listener of listeners.get(event) ?? []) listener(data ?? {});
          },
        };
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    const detailReconnectListener = vi.fn();
    const disposeReconnect = client.onLiveStreamReconnected!(detailReconnectListener);
    const disposeChat = client.onChatEvent(vi.fn());
    try {
      expect(sockets).toHaveLength(1);
      sockets[0]!.emit("open");
      expect(onReconnected).not.toHaveBeenCalled();
      expect(detailReconnectListener).not.toHaveBeenCalled();

      sockets[0]!.emit("close", { code: 1006, reason: "network drop" });
      vi.advanceTimersByTime(1000);
      expect(sockets).toHaveLength(2);
      sockets[1]!.emit("open");
      expect(onReconnected).toHaveBeenCalledOnce();
      expect(detailReconnectListener).toHaveBeenCalledOnce();
    } finally {
      disposeReconnect();
      disposeChat();
      vi.useRealTimers();
    }
  });
});
