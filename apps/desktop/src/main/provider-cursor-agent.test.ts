import { EventEmitter } from "node:events";
import { sessionInstructionPrompt } from "@buildwarden/agent-runtime";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { RESPONSE_PRESENTATION_INSTRUCTIONS, type HarnessToolContext } from "@buildwarden/shared";
import {
  CursorAgentHarnessAdapter,
  CursorAgentProviderAdapter,
  CursorMcpToolNameMatcher,
  assertCursorAgentAvailable,
  buildCursorToolChunkForState,
  cursorSubagentStatusFromToolStatus,
  isCursorHostToolPermission,
  selectCursorPermissionOptions,
  isCursorSubagentToolState,
  mergeCursorPermissionToolState,
  readCursorTaskRequestInfo,
  readCursorToolName,
  buildCursorPlanProgressChunk,
  createCursorDevLogger,
  deriveCursorMaxTokensFromConfigOptions,
  enrichCursorToolState,
  extractCursorTodosAsPlanProgress,
  findCursorSessionStorePath,
  getCursorAgentBinaryPath,
  getCursorAgentBinaryPathCandidates,
  mapCursorUserInputAnswers,
  normalizeCursorTokenUsage,
  parseCursorToolState,
  parseCursorAboutOutput,
  parseCursorAvailableModelsResponse,
  resolveCursorAcpBaseModelId,
  resolveCursorAcpConfigUpdates,
  resolveCursorAgentProcessLaunch,
  readCursorStoredToolCall,
  readCursorStoredToolCallWithRetry,
  startCursorOrchestrationMcp,
  CursorShutdownCoordinator,
  endCursorProcessTree,
  terminateCursorProbeTree,
  type CursorStoredToolCall,
} from "@buildwarden/provider-cursor-agent";

describe("CursorAgentProviderAdapter", () => {
  it("accepts local Cursor Agent settings without an API key", () => {
    const adapter = new CursorAgentProviderAdapter();

    expect(() =>
      adapter.validateConfiguration({
        providerType: "cursor-agent",
        label: "Cursor Agent",
        apiKey: "",
        config: {
          cursorBinaryPath: "agent",
          cursorApiEndpoint: "https://cursor.example.test",
        },
      }),
    ).not.toThrow();
  });

  it("rejects blank Cursor binary path overrides", () => {
    const adapter = new CursorAgentProviderAdapter();

    expect(() =>
      adapter.validateConfiguration({
        providerType: "cursor-agent",
        label: "Cursor Agent",
        apiKey: "",
        config: {
          cursorBinaryPath: "   ",
        },
      }),
    ).toThrow("Cursor binary path cannot be blank");
  });

  it("rejects blank Cursor API endpoint overrides", () => {
    const adapter = new CursorAgentProviderAdapter();

    expect(() =>
      adapter.validateConfiguration({
        providerType: "cursor-agent",
        label: "Cursor Agent",
        apiKey: "",
        config: {
          cursorApiEndpoint: "   ",
        },
      }),
    ).toThrow("Cursor API endpoint cannot be blank");
  });

  it("allows configuration with no config object at all", () => {
    const adapter = new CursorAgentProviderAdapter();

    expect(() =>
      adapter.validateConfiguration({
        providerType: "cursor-agent",
        label: "Cursor Agent",
        apiKey: "",
      }),
    ).not.toThrow();
  });

  it("lists the Cursor Auto preset as the recommended fallback model", () => {
    const adapter = new CursorAgentProviderAdapter();

    expect(adapter.listRecommendedModels()).toEqual(["default"]);
  });

  it("wraps Windows command shims through cmd while preserving explicit exe paths", () => {
    const shim = resolveCursorAgentProcessLaunch("agent", ["acp"]);

    if (process.platform === "win32") {
      expect(shim).toEqual({
        command: process.env.ComSpec || "cmd.exe",
        args: ["/d", "/c", 'call agent "acp"'],
        windowsVerbatimArguments: true,
      });
      expect(resolveCursorAgentProcessLaunch("C:\\Users\\test\\AppData\\Local\\cursor-agent\\agent.cmd", ["about"])).toEqual({
        command: process.env.ComSpec || "cmd.exe",
        args: ["/d", "/c", 'call "C:\\Users\\test\\AppData\\Local\\cursor-agent\\agent.cmd" "about"'],
        windowsVerbatimArguments: true,
      });
      expect(resolveCursorAgentProcessLaunch("C:\\Tools\\agent.exe", ["acp"])).toEqual({
        command: "C:\\Tools\\agent.exe",
        args: ["acp"],
      });
      expect(() => resolveCursorAgentProcessLaunch("agent", ["-e", "https://cursor.example.test?a=1&b=2", "acp"])).toThrow(
        "shell metacharacters",
      );
    } else {
      expect(shim).toEqual({ command: "agent", args: ["acp"] });
    }
  });

  it("recovers MCP tool names from Cursor permission titles", () => {
    const permissionParams = {
      toolCall: {
        toolCallId: "tool-1",
        title: "buildwarden-orchestration-buildwarden_tasks_delegate: buildwarden_tasks_delegate",
        kind: "other",
        status: "pending",
      },
    };

    expect(readCursorToolName({}, "MCP: tool")).toBeUndefined();
    expect(readCursorToolName({ _toolName: "task" }, "MCP: tool")).toBe("task");
    expect(readCursorToolName({}, permissionParams.toolCall.title)).toBe("buildwarden_tasks_delegate");
    expect(mergeCursorPermissionToolState({
      id: "tool-1",
      kind: "other",
      title: "MCP: tool",
      status: "pending",
    }, permissionParams)).toMatchObject({
      id: "tool-1",
      title: permissionParams.toolCall.title,
      toolName: "buildwarden_tasks_delegate",
    });
  });

  it("recognizes only BuildWarden's own MCP tools in a permission request", () => {
    const hostTools = ["buildwarden_theme_set", "buildwarden_ask_user"];
    const own = { kind: "other", title: "buildwarden-orchestration-buildwarden_theme_set: buildwarden_theme_set" };
    expect(isCursorHostToolPermission(own, hostTools)).toBe(true);
    expect(isCursorHostToolPermission({ title: "buildwarden-orchestration-buildwarden_ask_user: buildwarden_ask_user" }, hostTools)).toBe(true);
    // Without `: <tool>`, the title could also be a server `buildwarden` with a tool `orchestration-buildwarden_ask_user`.
    expect(isCursorHostToolPermission({ kind: "other", title: "buildwarden-orchestration-buildwarden_ask_user" }, hostTools)).toBe(false);
    // A tool the bridge does not serve, another server, a command or a missing list never matches.
    expect(isCursorHostToolPermission({ kind: "other", title: "buildwarden-orchestration-buildwarden_theme_setx: x" }, hostTools)).toBe(false);
    expect(isCursorHostToolPermission({ kind: "other", title: "other-server-buildwarden_theme_set: buildwarden_theme_set" }, hostTools)).toBe(false);
    // A server named `buildwarden` whose tool is `orchestration-buildwarden_theme_set`.
    expect(isCursorHostToolPermission({ kind: "other", title: "buildwarden-orchestration-buildwarden_theme_set: orchestration-buildwarden_theme_set" }, hostTools)).toBe(false);
    expect(isCursorHostToolPermission({ kind: "execute", title: own.title }, hostTools)).toBe(false);
    expect(isCursorHostToolPermission(own, [])).toBe(false);
  });

  it("answers a permission request only with an option it offers", () => {
    const option = (optionId: string, kind: string) => ({ optionId, name: optionId, kind });
    expect(selectCursorPermissionOptions({ options: [option("once", "allow_once"), option("always", "allow_always"), option("no", "reject_once")] }))
      .toEqual({ allowOnce: "once", allowAlways: "always", reject: "no" });
    // A one-time approval never becomes a lasting one: without allow_once it is rejected.
    expect(selectCursorPermissionOptions({ options: [option("always", "allow_always"), option("no", "reject_once")] }))
      .toEqual({ allowOnce: "no", allowAlways: "always", reject: "no" });
    expect(selectCursorPermissionOptions({ options: [option("always", "allow_always")] }))
      .toEqual({ allowOnce: undefined, allowAlways: "always", reject: undefined });
    expect(selectCursorPermissionOptions({ options: [option("once", "allow_once")] })).toEqual({ allowOnce: "once", allowAlways: "once", reject: undefined });
    // A request that offers only a rejection gets that rejection for every decision.
    expect(selectCursorPermissionOptions({ options: [option("no", "reject_once")] })).toEqual({ allowOnce: "no", allowAlways: "no", reject: "no" });
    // The declared kind decides, whatever the id says; an option without a kind is read by its id.
    expect(selectCursorPermissionOptions({ options: [option("allow_once", "allow_always"), option("reject_once", "allow_once")] }))
      .toEqual({ allowOnce: "reject_once", allowAlways: "allow_once", reject: undefined });
    expect(selectCursorPermissionOptions({ options: [{ optionId: "allow-once", name: "Allow" }] }))
      .toEqual({ allowOnce: "allow-once", allowAlways: "allow-once", reject: undefined });
    // Nothing offered: no option id at all, so the answer is `cancelled`.
    expect(selectCursorPermissionOptions({})).toEqual({ allowOnce: undefined, allowAlways: undefined, reject: undefined });
  });

  it("does not persist Cursor's generic MCP placeholder as a tool name", () => {
    const genericChunk = buildCursorToolChunkForState({
      id: "tool-1",
      kind: "other",
      title: "MCP: tool",
      status: "pending",
    });
    const namedChunk = buildCursorToolChunkForState({
      id: "tool-1",
      kind: "other",
      title: "buildwarden-orchestration-buildwarden_tasks_delegate: buildwarden_tasks_delegate",
      toolName: "buildwarden_tasks_delegate",
      status: "completed",
    });

    expect(genericChunk.metadata).not.toHaveProperty("toolName");
    expect(namedChunk.metadata).toMatchObject({ toolName: "buildwarden_tasks_delegate" });
    expect(namedChunk.title).toContain("buildwarden_tasks_delegate");
  });

  it("recovers Cursor file paths and edit diffs from the session store", () => {
    const cursorDirectory = mkdtempSync(join(tmpdir(), "buildwarden-cursor-store-"));
    const sessionId = "session-1";
    const sessionDirectory = join(cursorDirectory, "acp-sessions", sessionId);
    const databasePath = join(sessionDirectory, "store.db");
    const workspacePath = join(cursorDirectory, "workspace");
    const readPath = join(workspacePath, "README.md");
    const editPath = join(workspacePath, "src", "app.ts");
    const editDiff = "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new";
    mkdirSync(sessionDirectory, { recursive: true });
    const database = new DatabaseSync(databasePath);
    database.exec("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)");
    const insert = database.prepare("INSERT INTO blobs (id, data) VALUES (?, ?)");
    insert.run("assistant", Buffer.from(JSON.stringify({
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "read-1", toolName: "Read", args: { path: readPath } },
        {
          type: "tool-call",
          toolCallId: "edit-1",
          toolName: "Write",
          args: { path: editPath, contents: "new" },
        },
      ],
    })));
    insert.run("edit-result", Buffer.from(JSON.stringify({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "edit-1", toolName: "Write", result: "updated" }],
      providerOptions: {
        cursor: {
          highLevelToolCallResult: {
            output: {
              success: {
                path: editPath,
                diffString: editDiff,
              },
            },
          },
        },
      },
    })));
    insert.run("newer-read", Buffer.from(JSON.stringify({
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "read-1", toolName: "Read", args: { path: join(workspacePath, "LATEST.md") } },
      ],
    })));
    database.close();

    try {
      expect(findCursorSessionStorePath(sessionId, cursorDirectory)).toBe(databasePath);
      const storedRead = readCursorStoredToolCall(databasePath, "read-1");
      const readState = parseCursorToolState({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "read-1",
          title: "Read File",
          kind: "read",
          status: "pending",
          rawInput: {},
        },
      });
      expect(readState).not.toBeNull();
      const readChunk = buildCursorToolChunkForState(enrichCursorToolState(readState!, storedRead, workspacePath));
      expect(readChunk).toMatchObject({
        type: "tool-call",
        value: "LATEST.md",
        metadata: {
          toolName: "read_file",
          path: "LATEST.md",
          arguments: { path: join(workspacePath, "LATEST.md") },
        },
      });

      const storedEdit = readCursorStoredToolCall(databasePath, "edit-1");
      const editState = parseCursorToolState({
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "edit-1",
          title: "Edit File",
          kind: "edit",
          status: "completed",
          content: [{ type: "diff", path: editPath, oldText: "old", newText: "new" }],
        },
      });
      expect(editState).not.toBeNull();
      const editChunk = buildCursorToolChunkForState(enrichCursorToolState(editState!, storedEdit, workspacePath));
      expect(editChunk).toMatchObject({
        type: "tool-result",
        value: editDiff,
        metadata: {
          toolName: "edit_file",
          path: "src/app.ts",
          arguments: { path: editPath },
          writeFileUnifiedDiff: editDiff,
          ok: true,
        },
      });
      expect(editChunk.metadata?.arguments).not.toHaveProperty("contents");
    } finally {
      rmSync(cursorDirectory, { recursive: true, force: true });
    }
  });

  it("continues past unusable Cursor diff entries", () => {
    const state = parseCursorToolState({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        title: "Edit File",
        kind: "edit",
        status: "completed",
        content: [
          { type: "diff" },
          { type: "diff", path: "src/app.ts", oldText: "old", newText: "new" },
        ],
      },
    });

    expect(state).toMatchObject({
      path: "src/app.ts",
      diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new",
    });
  });

  it("builds compact hunks for Cursor edits and keeps full file text out of the raw payload", () => {
    const original = Array.from({ length: 5000 }, (_, index) => `line ${String(index + 1)}`);
    const edited = original.map((line, index) => (index === 2499 ? "changed line" : line));
    const state = parseCursorToolState({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-large",
        title: "Edit File",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "src\\big.ts", oldText: original.join("\r\n"), newText: edited.join("\r\n") }],
      },
    });

    expect(state?.diff).toBe([
      "--- a/src/big.ts",
      "+++ b/src/big.ts",
      "@@ -2497,7 +2497,7 @@",
      " line 2497",
      " line 2498",
      " line 2499",
      "-line 2500",
      "+changed line",
      " line 2501",
      " line 2502",
      " line 2503",
    ].join("\n"));
    const raw = JSON.stringify(state?.raw);
    expect(raw).not.toContain("line 4999");
    expect(state?.raw).toMatchObject({
      update: { content: [{ type: "diff", path: "src\\big.ts", oldTextChars: original.join("\r\n").length }] },
    });
  });

  it("preserves ACP arguments when stored Cursor arguments are empty", () => {
    const state = parseCursorToolState({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "read-1",
        title: "Read File",
        kind: "read",
        status: "pending",
        rawInput: { path: "src/app.ts" },
      },
    });

    expect(state).not.toBeNull();
    expect(enrichCursorToolState(state!, {
      toolName: "Read",
      arguments: {},
    }, "C:\\workspace")).toMatchObject({
      path: "src/app.ts",
      arguments: { path: "src/app.ts" },
    });
  });

  it("retries session-store reads that are flushed after the ACP tool result", async () => {
    const stored: CursorStoredToolCall = {
      toolName: "Read",
      arguments: { path: "C:\\workspace\\README.md" },
    };
    let reads = 0;

    await expect(readCursorStoredToolCallWithRetry(() => {
      reads += 1;
      return reads >= 3 ? stored : null;
    }, [0, 0])).resolves.toEqual(stored);
    expect(reads).toBe(3);
  });

  it("makes terminal Cursor tool updates replaceable for late metadata enrichment", () => {
    const chunk = buildCursorToolChunkForState({
      id: "read-1",
      kind: "read",
      title: "Read File",
      status: "completed",
    });

    expect(chunk).toMatchObject({
      type: "tool-result",
      metadata: {
        callId: "read-1",
        streamId: "cursor-tool-result-read-1",
        replace: true,
      },
    });
  });

  it("correlates anonymous Cursor MCP calls with bridge tool names in either arrival order", () => {
    const cursorFirst = new CursorMcpToolNameMatcher();
    expect(cursorFirst.registerCursorTool("cursor-1")).toBeUndefined();
    expect(cursorFirst.registerToolName("buildwarden_orchestration_get")).toEqual({
      toolId: "cursor-1",
      toolName: "buildwarden_orchestration_get",
    });

    const bridgeFirst = new CursorMcpToolNameMatcher();
    expect(bridgeFirst.registerToolName("buildwarden_tasks_delegate")).toBeNull();
    expect(bridgeFirst.registerCursorTool("cursor-2")).toBe("buildwarden_tasks_delegate");
    expect(bridgeFirst.registerCursorTool("cursor-2")).toBeUndefined();
  });

  it("terminates the complete Cursor process tree on Windows and waits for it", async () => {
    const kill = vi.fn(() => true);
    const killWindowsTree = vi.fn(async () => true);

    await endCursorProcessTree({ pid: 1234, kill }, "win32", undefined, killWindowsTree);

    expect(killWindowsTree).toHaveBeenCalledWith(1234);
    expect(kill).not.toHaveBeenCalled();
  });

  it("ends a timed-out probe tree without blocking and falls back when taskkill fails", () => {
    const fakeKiller = () => {
      const emitter = new EventEmitter() as EventEmitter & { unref: () => void };
      emitter.unref = vi.fn();
      return emitter;
    };
    const kill = vi.fn(() => true);
    const succeeded = fakeKiller();
    terminateCursorProbeTree({ pid: 1234, kill }, "win32", () => succeeded);
    succeeded.emit("close", 0);
    expect(kill).not.toHaveBeenCalled();

    const failed = fakeKiller();
    terminateCursorProbeTree({ pid: 1234, kill }, "win32", () => failed);
    failed.emit("error", new Error("spawn taskkill.exe ENOENT"));
    failed.emit("close", 1);
    expect(kill).toHaveBeenCalledOnce();
  });

  it("falls back to ordinary Cursor process termination when tree cleanup fails", async () => {
    const kill = vi.fn(() => true);

    await endCursorProcessTree({ pid: 1234, kill }, "win32", undefined, async () => false);

    expect(kill).toHaveBeenCalledOnce();
  });

  it("ends the agent's whole tree on POSIX, not only the agent", async () => {
    const kill = vi.fn(() => true);
    const terminatePosixTree = vi.fn(async () => true);

    await endCursorProcessTree({ pid: 1234, kill }, "linux", terminatePosixTree);

    expect(terminatePosixTree).toHaveBeenCalledWith(1234);
    expect(kill).not.toHaveBeenCalled();
    // Without a process list (or with a possible survivor), the agent itself is still killed.
    await endCursorProcessTree({ pid: 1234, kill }, "darwin", async () => false);
    expect(kill).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  });

  describe("CursorShutdownCoordinator", () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => { resolve = done; });
      return { promise, resolve };
    };
    const agent = () => ({ pid: 1234, kill: vi.fn(() => true), exitCode: null });
    const settled = (promise: Promise<unknown>) => {
      const state = { done: false };
      void promise.then(() => { state.done = true; });
      return state;
    };
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("makes a later close() wait for a tree shutdown already running", async () => {
      const tree = deferred<void>();
      const coordinator = new CursorShutdownCoordinator({ snapshot: async () => null, endAgent: async () => true, endTree: () => tree.promise });
      // The abort handler starts the cancel without awaiting it; the run's finally then closes again.
      const cancel = settled(coordinator.close(agent(), "tree"));
      const later = settled(coordinator.close(null, "tree"));
      await flush();
      expect(later.done).toBe(false);
      tree.resolve();
      await flush();
      expect(cancel.done).toBe(true);
      expect(later.done).toBe(true);
    });

    it("escalates an agent-only shutdown with the tree read before the agent was signalled", async () => {
      const order: string[] = [];
      const earlier = [{ pid: 1234, ppid: 1, name: "cursor-agent", commandLine: null }];
      const agentEnded = deferred<boolean>();
      const tree = deferred<void>();
      const endTree = vi.fn(() => tree.promise);
      const coordinator = new CursorShutdownCoordinator({
        snapshot: async () => { order.push("snapshot"); return earlier; },
        endAgent: () => { order.push("endAgent"); return agentEnded.promise; },
        endTree,
      });
      const finished = settled(coordinator.close(agent(), "agent"));
      await flush();
      const cancel = settled(coordinator.close(null, "tree"));
      await flush();
      expect(order).toEqual(["snapshot", "endAgent"]);
      expect(endTree).toHaveBeenCalledWith(expect.objectContaining({ pid: 1234 }), earlier);
      agentEnded.resolve(true);
      await flush();
      // Both closes, the finished turn's included, wait for the escalated tree shutdown.
      expect(finished.done).toBe(false);
      expect(cancel.done).toBe(false);
      tree.resolve();
      await flush();
      expect(finished.done).toBe(true);
      expect(cancel.done).toBe(true);
    });

    it("waits for both steps when the escalated tree shutdown fails", async () => {
      const agentEnded = deferred<boolean>();
      const coordinator = new CursorShutdownCoordinator({
        snapshot: async () => null,
        endAgent: () => agentEnded.promise,
        endTree: async () => { throw new Error("tree failed"); },
      });
      const finished = coordinator.close(agent(), "agent");
      const finishedState = { settled: false };
      finished.catch(() => undefined).finally(() => { finishedState.settled = true; });
      await flush();
      const cancel = coordinator.close(null, "tree");
      cancel.catch(() => undefined);
      await flush();
      // The tree step already failed, but the agent-only step is still running.
      expect(finishedState.settled).toBe(false);
      const later = settled(coordinator.close(null, "agent").catch(() => undefined));
      await flush();
      expect(later.done).toBe(false);
      agentEnded.resolve(true);
      await expect(finished).rejects.toThrow("tree failed");
      await expect(cancel).rejects.toThrow("tree failed");
      await flush();
      expect(later.done).toBe(true);
    });

    it("lets a cancel join the tree fallback of an agent-only shutdown instead of starting another", async () => {
      const tree = deferred<void>();
      const endTree = vi.fn(() => tree.promise);
      const coordinator = new CursorShutdownCoordinator({ snapshot: async () => null, endAgent: async () => false, endTree });
      const finished = settled(coordinator.close(agent(), "agent"));
      await flush();
      expect(endTree).toHaveBeenCalledOnce();
      const cancel = settled(coordinator.close(null, "tree"));
      await flush();
      expect(endTree).toHaveBeenCalledOnce();
      expect(cancel.done).toBe(false);
      tree.resolve();
      await flush();
      expect(finished.done).toBe(true);
      expect(cancel.done).toBe(true);
    });

    it("ends only the agent when no cancel arrives", async () => {
      const endTree = vi.fn(async () => undefined);
      const coordinator = new CursorShutdownCoordinator({ snapshot: async () => [], endAgent: async () => true, endTree });
      await coordinator.close(agent(), "agent");
      await coordinator.close(null, "agent");
      expect(endTree).not.toHaveBeenCalled();
    });
  });

  it("launches a full Windows command-shim path without quoting it as a literal command", () => {
    if (process.platform !== "win32" || !process.env.LOCALAPPDATA) {
      return;
    }
    const binaryPath = join(process.env.LOCALAPPDATA, "cursor-agent", "agent.cmd");
    if (!existsSync(binaryPath)) {
      return;
    }

    const launch = resolveCursorAgentProcessLaunch(binaryPath, ["about"]);
    const result = spawnSync(launch.command, launch.args, {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("ist entweder falsch geschrieben");
    expect(result.stdout).toContain("Cursor CLI");
  });

  it("writes Cursor dev request logs as JSONL", () => {
    const logDir = mkdtempSync(join(tmpdir(), "buildwarden-cursor-logs-"));
    try {
      const logger = createCursorDevLogger({
        logDirPath: logDir,
        runId: "run-1",
        modelId: "composer-2.5",
        sessionType: "run",
      });

      expect(logger.enabled).toBe(true);
      logger.log("cursor.rpc.outbound", {
        method: "session/new",
        params: {
          protocolVersion: 1,
          mcpServers: [{
            headers: [{ name: "Authorization", value: "Bearer private-loopback-token" }],
          }],
          apiKey: "private-provider-key",
        },
      });

      const line = readFileSync(join(logDir, "run-run-1-cursor-agent-composer-2.5.jsonl"), "utf8").trim();
      expect(JSON.parse(line)).toMatchObject({
        event: "cursor.rpc.outbound",
        data: {
          method: "session/new",
          params: {
            protocolVersion: 1,
            mcpServers: [{
              headers: [{ name: "Authorization", value: "[REDACTED]" }],
            }],
            apiKey: "[REDACTED]",
          },
        },
      });
      expect(line).not.toContain("private-loopback-token");
      expect(line).not.toContain("private-provider-key");
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  });

  it.each([true, false])("restores policy only after failed resume and suppresses replay (resumed: %s)", async (resumed) => {
    const fakeAgentDir = mkdtempSync(join(tmpdir(), "buildwarden-fake-cursor-agent-"));
    const promptLog = join(fakeAgentDir, "prompt.json");
    const serverPath = join(fakeAgentDir, "fake-agent.cjs");
    const commandPath = join(fakeAgentDir, process.platform === "win32" ? "fake-agent.cmd" : "fake-agent");
    writeFileSync(
      serverPath,
      [
        'const { createInterface } = require("node:readline");',
        'const { writeFileSync } = require("node:fs");',
        'const lines = createInterface({ input: process.stdin });',
        'const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");',
        'const update = (sessionUpdate, details) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "existing-session", update: { sessionUpdate, ...details } } });',
        'lines.on("line", (line) => {',
        '  const message = JSON.parse(line);',
        '  const respond = (result) => send({ jsonrpc: "2.0", id: message.id, result });',
        '  if (message.method === "initialize") return respond({ protocolVersion: 1, agentCapabilities: { loadSession: true } });',
        '  if (message.method === "authenticate") return respond({});',
        '  if (message.method === "session/new") return respond({ sessionId: "existing-session", configOptions: [] });',
        '  if (message.method === "session/load") {',
        resumed ? '' : '    return send({ jsonrpc: "2.0", id: message.id, error: {code: -32000, message: "expired"} });',
        '    update("agent_message_chunk", { content: { type: "text", text: "Previous answer" } });',
        '    update("tool_call", { toolCallId: "replay-tool", title: "Old tool", status: "pending" });',
        '    update("tool_call_update", { toolCallId: "replay-tool", title: "Old tool", status: "completed" });',
        '    return respond({ sessionId: "existing-session", configOptions: [] });',
        '  }',
        '  if (message.method === "session/set_config_option") return respond({});',
        '  if (message.method === "session/prompt") {',
        `    writeFileSync(${JSON.stringify(promptLog)}, JSON.stringify(message.params));`,
        '    update("agent_message_chunk", { content: { type: "text", text: "Fresh" } });',
        '    update("agent_message_chunk", { content: { type: "text", text: " response" } });',
        '    update("tool_call", { toolCallId: "fresh-tool", title: "New tool", kind: "search", status: "pending", rawInput: {} });',
        '    update("tool_call_update", { toolCallId: "fresh-tool", status: "completed" });',
        '    update("agent_message_chunk", { content: { type: "text", text: "Finished" } });',
        '    update("agent_message_chunk", { content: { type: "text", text: " cleanly" } });',
        '    respond({ stopReason: "end_turn" });',
        '    return setImmediate(() => process.exit(0));',
        '  }',
        '  return respond({});',
        '});',
      ].join("\n"),
      "utf8",
    );
    if (process.platform === "win32") {
      writeFileSync(commandPath, `@echo off\r\n"${process.execPath}" "${serverPath}" %*\r\n`, "utf8");
    } else {
      writeFileSync(commandPath, `#!/bin/sh\nexec "${process.execPath}" "${serverPath}" "$@"\n`, "utf8");
      chmodSync(commandPath, 0o755);
    }

    try {
      const adapter = new CursorAgentHarnessAdapter();
      const chunks: Array<{ type: string; value: string }> = [];
      const result = await adapter.run(
        {
          runId: "run-follow-up",
          worktreePath: tmpdir(),
          mode: "code",
          prompt: "Follow up",
          instructions: "Unique cursor policy",
          providerType: "cursor-agent",
          modelId: "composer-2.5",
          apiKey: "",
          config: { cursorBinaryPath: commandPath },
          providerSessionRuntime: {
            ownerId: "run-follow-up",
            ownerKind: "run",
            providerAccountId: "cursor-account",
            providerType: "cursor-agent",
            harnessType: "cursor-acp",
            status: "ready",
            cwd: tmpdir(),
            modelId: "composer-2.5",
            runtimeMode: "code",
            resumeCursor: { schemaVersion: 1, sessionId: "existing-session" },
            runtimePayload: { sessionId: "existing-session", coordinatorPolicyHash: sessionInstructionPrompt({ prompt: "", instructions: `${RESPONSE_PRESENTATION_INSTRUCTIONS}

Unique cursor policy`, resumed: false }).hash },
            lastSeenAt: "2026-07-16T00:00:00.000Z",
            createdAt: "2026-07-16T00:00:00.000Z",
            updatedAt: "2026-07-16T00:00:00.000Z",
          },
        },
        {
          tools: [],
          executeTool: async () => {
            throw new Error("No BuildWarden tools are expected.");
          },
        },
        (chunk) => chunks.push({ type: chunk.type, value: chunk.value }),
        new AbortController().signal,
      );

      expect(result.summary).toBe("Finished cleanly");
      expect(readFileSync(promptLog, "utf8").includes("Unique cursor policy")).toBe(!resumed);
      expect(result.providerSessionRuntime?.runtimePayload.coordinatorPolicyHash).toBeDefined();
      expect(chunks.filter((chunk) => chunk.type === "message").map((chunk) => chunk.value)).toEqual([
        "Fresh",
        "Fresh response",
        "Finished",
        "Finished cleanly",
      ]);
      expect(chunks.some((chunk) => chunk.value.includes("Previous answer") || chunk.value.includes("Old tool"))).toBe(false);
    } finally {
      rmSync(fakeAgentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("skips optional project MCP servers an old agent cannot take, and checks required ones first", async () => {
    const fakeAgentDir = mkdtempSync(join(tmpdir(), "buildwarden-fake-cursor-agent-"));
    const serverPath = join(fakeAgentDir, "fake-agent.cjs");
    const logPath = join(fakeAgentDir, "session.json");
    const commandPath = join(fakeAgentDir, process.platform === "win32" ? "fake-agent.cmd" : "fake-agent");
    writeFileSync(
      serverPath,
      [
        'const { createInterface } = require("node:readline");',
        'const { writeFileSync } = require("node:fs");',
        'const lines = createInterface({ input: process.stdin });',
        'const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");',
        'lines.on("line", (line) => {',
        '  const message = JSON.parse(line);',
        '  const respond = (result) => send({ jsonrpc: "2.0", id: message.id, result });',
        '  if (message.method === "initialize") return respond({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: false } } });',
        `  if (message.method === "session/new") { writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(message.params)); return respond({ sessionId: "new-session", configOptions: [] }); }`,
        '  if (message.method === "session/prompt") { respond({ stopReason: "end_turn" }); return setImmediate(() => process.exit(0)); }',
        '  return respond({});',
        '});',
      ].join("\n"),
      "utf8",
    );
    if (process.platform === "win32") {
      writeFileSync(commandPath, `@echo off\r\n"${process.execPath}" "${serverPath}" %*\r\n`, "utf8");
    } else {
      writeFileSync(commandPath, `#!/bin/sh\nexec "${process.execPath}" "${serverPath}" "$@"\n`, "utf8");
      chmodSync(commandPath, 0o755);
    }
    const run = (required: boolean, chunks: Array<{ type: string; value: string }> = []) => new CursorAgentHarnessAdapter().run(
      {
        runId: "run-mcp", worktreePath: tmpdir(), mode: "code", prompt: "Go", providerType: "cursor-agent", modelId: "composer-2.5", apiKey: "",
        config: { cursorBinaryPath: commandPath },
        // Nothing listens on the discard port, so the connection is refused.
        mcpServers: [{ name: "tracker", url: "http://127.0.0.1:9/mcp", required }],
      },
      { tools: [], executeTool: async () => { throw new Error("No BuildWarden tools are expected."); } },
      (chunk) => chunks.push({ type: chunk.type, value: chunk.value }),
      new AbortController().signal,
    );

    try {
      await expect(run(true)).rejects.toThrow("Required project MCP server could not connect: tracker");
      expect(existsSync(logPath)).toBe(false);

      const chunks: Array<{ type: string; value: string }> = [];
      await run(false, chunks);
      expect(JSON.parse(readFileSync(logPath, "utf8"))).toMatchObject({ mcpServers: [] });
      expect(chunks.some((chunk) => chunk.type === "error" && chunk.value.includes("optional project MCP servers are skipped"))).toBe(true);
    } finally {
      rmSync(fakeAgentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("parses Cursor about output authentication state", () => {
    expect(parseCursorAboutOutput(JSON.stringify({ userEmail: "dev@example.com" }))).toEqual({
      authenticated: true,
      detail: "dev@example.com",
    });
    expect(parseCursorAboutOutput(JSON.stringify({ userEmail: null }))).toEqual({ authenticated: false });
    expect(parseCursorAboutOutput("not authenticated, please login")).toEqual({ authenticated: false });
  });

  it("returns no models when the response is missing a models array", () => {
    expect(parseCursorAvailableModelsResponse({})).toEqual([]);
    expect(parseCursorAvailableModelsResponse({ models: "not-an-array" })).toEqual([]);
    expect(parseCursorAvailableModelsResponse(null)).toEqual([]);
  });

  it("parses available models and preserves ACP config options", () => {
    const models = parseCursorAvailableModelsResponse({
      models: [
        {
          value: "composer-2.5",
          name: "Composer 2.5",
          configOptions: [
            {
              id: "context",
              name: "Context Window",
              category: "model_config",
              type: "select",
              currentValue: "1m",
              options: [{ value: "1m", name: "1M" }],
            },
          ],
        },
        { value: "composer-2.5", name: "Duplicate" },
        { name: "Missing ID" },
      ],
    });

    expect(models).toEqual([
      {
        modelId: "composer-2.5",
        displayName: "Composer 2.5",
        source: "provider",
        config: {
          buildwardenExecutionProfile: {
            source: "provider",
            controls: [{
              id: "contextMode",
              label: "Context",
              defaultValue: "auto",
              options: [
                { value: "auto", label: "Provider default" },
                { value: "1m", label: "1M" },
              ],
            }],
          },
          cursorAcpConfigOptions: [
            {
              id: "context",
              name: "Context Window",
              category: "model_config",
              type: "select",
              currentValue: "1m",
              options: [{ value: "1m", name: "1M" }],
            },
          ],
          cursorMaxTokens: 1_000_000,
        },
      },
    ]);
  });

  it("extracts Cursor context windows from config options", () => {
    expect(
      deriveCursorMaxTokensFromConfigOptions([
        {
          id: "contextWindow",
          name: "Context Window",
          category: "model_config",
          type: "select",
          currentValue: "272k",
        },
      ]),
    ).toBe(272_000);
  });

  it("returns undefined when no context window config option is present", () => {
    expect(deriveCursorMaxTokensFromConfigOptions(undefined)).toBeUndefined();
    expect(deriveCursorMaxTokensFromConfigOptions([])).toBeUndefined();
    expect(
      deriveCursorMaxTokensFromConfigOptions([
        { id: "reasoning", name: "Reasoning", category: "model_config", type: "select" },
      ]),
    ).toBeUndefined();
  });

  it("maps BuildWarden answer labels back to Cursor option ids", () => {
    expect(
      mapCursorUserInputAnswers(
        {
          language: "TypeScript",
          modes: ["Plan", "Agent"],
          custom: "free-form",
        },
        {
          language: { TypeScript: "ts" },
          modes: { Plan: "plan", Agent: "agent" },
        },
      ),
    ).toEqual({
      language: "ts",
      modes: ["plan", "agent"],
      custom: "free-form",
    });
  });

  it("passes through answers unchanged when no answer map exists for a question", () => {
    expect(
      mapCursorUserInputAnswers(
        { unmapped: "raw-value", list: ["a", "b"] },
        { language: { TypeScript: "ts" } },
      ),
    ).toEqual({ unmapped: "raw-value", list: ["a", "b"] });
  });

  it("resolves base model ids and reasoning config updates", () => {
    expect(resolveCursorAcpBaseModelId("composer-2.5[fast=true]")).toBe("composer-2.5");
    expect(
      resolveCursorAcpConfigUpdates(
        [
          {
            id: "reasoning",
            name: "Reasoning",
            category: "model_config",
            type: "select",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
        { reasoningEffort: "high" },
      ),
    ).toEqual([{ configId: "reasoning", value: "high" }]);
  });

  it("defaults an unset or blank model id to the Cursor default model", () => {
    expect(resolveCursorAcpBaseModelId(undefined)).toBe("default");
    expect(resolveCursorAcpBaseModelId(null)).toBe("default");
    expect(resolveCursorAcpBaseModelId("   ")).toBe("default");
    expect(resolveCursorAcpBaseModelId("plain-model")).toBe("plain-model");
  });

  it("returns no config updates when no model option is requested", () => {
    expect(resolveCursorAcpConfigUpdates(undefined, undefined)).toEqual([]);
    expect(resolveCursorAcpConfigUpdates([], { reasoningEffort: "auto" })).toEqual([]);
  });

  it("recognizes the standard ACP thought_level category without guessing speed", () => {
    const model = parseCursorAvailableModelsResponse({
      models: [{
        value: "cursor-model",
        configOptions: [
          {
            id: "depth",
            name: "Depth",
            category: "thought_level",
            type: "select",
            options: [{ value: "high", name: "High" }],
          },
          {
            id: "quality",
            name: "Quality",
            category: "model_config",
            type: "select",
            options: [{ value: "premium", name: "Premium" }],
          },
        ],
      }],
    }).at(0);
    const controls = (model?.config as {
      buildwardenExecutionProfile: { controls: Array<{ id: string }> };
    }).buildwardenExecutionProfile.controls;
    expect(controls.map((control) => control.id)).toEqual(["reasoningEffort"]);
  });

  it("warns and skips unsupported Cursor controls so stale settings do not block startup", () => {
    const warnings: string[] = [];
    expect(resolveCursorAcpConfigUpdates([], { reasoningEffort: "high" }, (warning) => warnings.push(warning))).toEqual([]);
    expect(resolveCursorAcpConfigUpdates(
      [{ id: "context", name: "Context Window", category: "model_config", type: "select" }],
      { reasoningEffort: "high" },
      (warning) => warnings.push(warning),
    )).toEqual([]);
    expect(resolveCursorAcpConfigUpdates(
      [
        {
          id: "reasoning",
          name: "Reasoning",
          category: "model_config",
          type: "select",
          options: [{ value: "low", name: "Low" }],
        },
      ],
      { reasoningEffort: "nonexistent" },
      (warning) => warnings.push(warning),
    )).toEqual([]);
    expect(warnings).toEqual([
      expect.stringMatching(/does not advertise/i),
      expect.stringMatching(/does not advertise/i),
      expect.stringMatching(/does not support/i),
    ]);
  });

  it("maps Cursor context and speed controls by their advertised ACP ids", () => {
    expect(resolveCursorAcpConfigUpdates([
      { id: "context_window", name: "Context", type: "select", options: [{ value: "1m", name: "1M" }] },
      { id: "speed_mode", name: "Speed", type: "select", options: [{ value: "fast", name: "Fast" }] },
    ], { contextMode: "1m", speed: "fast" })).toEqual([
      { configId: "context_window", value: "1m" },
      { configId: "speed_mode", value: "fast" },
    ]);
  });

  it("returns null when there are no todos to map", () => {
    expect(extractCursorTodosAsPlanProgress(null)).toBeNull();
    expect(extractCursorTodosAsPlanProgress({})).toBeNull();
    expect(extractCursorTodosAsPlanProgress({ todos: [] })).toBeNull();
  });

  it("maps Cursor todos to normalized plan progress", () => {
    expect(
      extractCursorTodosAsPlanProgress({
        todos: [
          { content: "Inspect ACP", status: "completed" },
          { title: "Wire renderer", status: "in_progress" },
          { content: "Run tests", status: "todo" },
        ],
        merge: true,
      }),
    ).toEqual({
      source: "cursor-acp",
      steps: [
        { title: "Inspect ACP", status: "completed" },
        { title: "Wire renderer", status: "inProgress" },
        { title: "Run tests", status: "pending" },
      ],
    });
  });

  it("builds replaceable Cursor plan-progress chunks", () => {
    const chunk = buildCursorPlanProgressChunk(
      {
        source: "cursor-acp",
        explanation: "Working",
        steps: [{ title: "Update shared types", status: "inProgress" }],
      },
      { method: "cursor/update_todos" },
    );

    expect(chunk).toMatchObject({
      type: "plan-progress",
      title: "Plan progress",
      value: "Working\n\n1. [-] Update shared types",
      metadata: {
        provider: "cursor-agent",
        streamId: "cursor-plan-progress",
        replace: true,
        planProgress: {
          source: "cursor-acp",
          explanation: "Working",
          steps: [{ title: "Update shared types", status: "inProgress" }],
        },
      },
    });
  });

  it("normalizes Cursor usage and context payloads", () => {
    expect(
      normalizeCursorTokenUsage({
        usage: {
          input_tokens: 120,
          output_tokens: 35,
          reasoning_tokens: 7,
          context_used_tokens: 512,
          context_window: 200_000,
        },
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 35,
      reasoningTokens: 7,
      lastReasoningTokens: 7,
      usedTokens: 512,
      lastUsedTokens: 512,
      maxTokens: 200_000,
      lastInputTokens: 120,
      lastOutputTokens: 35,
    });

    expect(
      normalizeCursorTokenUsage({
        update: {
          sessionUpdate: "usage_update",
          used: 4096,
          size: 200_000,
          input_tokens: 120,
          output_tokens: 35,
        },
      }),
    ).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      usedTokens: 4096,
      lastUsedTokens: 4096,
      maxTokens: 200_000,
    });
  });

  it("normalizes the ACP end-turn usage field names", () => {
    expect(
      normalizeCursorTokenUsage({
        usage: {
          inputTokens: 1200,
          outputTokens: 340,
          thoughtTokens: 90,
          cachedReadTokens: 800,
          cachedWriteTokens: 400,
          totalTokens: 1540,
        },
      }),
    ).toEqual({
      inputTokens: 1200,
      outputTokens: 340,
      reasoningTokens: 90,
      lastReasoningTokens: 90,
      cachedInputTokens: 800,
      lastCachedInputTokens: 800,
      cacheCreationInputTokens: 400,
      totalTokens: 1540,
      totalProcessedTokens: 1540,
      lastInputTokens: 1200,
      lastOutputTokens: 340,
    });
  });

  it("returns null when the payload has no recognizable usage fields", () => {
    expect(normalizeCursorTokenUsage(null)).toBeNull();
    expect(normalizeCursorTokenUsage("not-an-object")).toBeNull();
    expect(normalizeCursorTokenUsage({ unrelated: true })).toBeNull();
  });

  it("recurses into a nested update payload to find usage fields", () => {
    expect(
      normalizeCursorTokenUsage({
        update: {
          usage: { input_tokens: 10, output_tokens: 4 },
        },
      }),
    ).toMatchObject({
      inputTokens: 10,
      outputTokens: 4,
      lastInputTokens: 10,
      lastOutputTokens: 4,
    });
  });

  it("resolves the configured Cursor binary path over auto-detected candidates", () => {
    expect(getCursorAgentBinaryPath({ cursorBinaryPath: "/custom/path/to/agent" })).toBe("/custom/path/to/agent");
    expect(typeof getCursorAgentBinaryPath()).toBe("string");
    expect(getCursorAgentBinaryPath().length).toBeGreaterThan(0);
  });

  it("derives Cursor binary path candidates from the home directory or environment", () => {
    if (process.platform === "win32") {
      const env = { APPDATA: "C:\\Users\\test\\AppData\\Roaming", USERPROFILE: "C:\\Users\\test" } as NodeJS.ProcessEnv;
      const candidates = getCursorAgentBinaryPathCandidates(env);
      expect(candidates).toContain(join("C:\\Users\\test\\AppData\\Roaming", "npm", "agent.exe"));
      expect(candidates).toContain(join("C:\\Users\\test\\AppData\\Roaming", "npm", "cursor-agent.cmd"));
    } else {
      expect(getCursorAgentBinaryPathCandidates()).toEqual([
        join(homedir(), ".local", "bin", "agent"),
        join(homedir(), ".local", "bin", "cursor-agent"),
      ]);
    }
  });

  it("rejects when the configured Cursor binary cannot be found or executed", async () => {
    await expect(
      assertCursorAgentAvailable({ cursorBinaryPath: "buildwarden-nonexistent-cursor-agent-binary" }),
    ).rejects.toThrow(/Cursor Agent CLI was not found or is not available/);
  });
});

describe("Cursor Agent subagents", () => {
  it("detects task tool calls from rawInput tool names and Task titles", () => {
    expect(isCursorSubagentToolState({ toolName: "task", title: undefined })).toBe(true);
    expect(isCursorSubagentToolState({ toolName: undefined, title: "Task: Subagent task" })).toBe(true);
    expect(isCursorSubagentToolState({ toolName: undefined, title: "Read file" })).toBe(false);
    expect(isCursorSubagentToolState({ toolName: "shell", title: undefined })).toBe(false);
  });

  it("maps ACP tool statuses to subagent statuses", () => {
    expect(cursorSubagentStatusFromToolStatus("pending")).toBe("pending");
    expect(cursorSubagentStatusFromToolStatus("inProgress")).toBe("running");
    expect(cursorSubagentStatusFromToolStatus("completed")).toBe("completed");
    expect(cursorSubagentStatusFromToolStatus("failed")).toBe("failed");
    expect(cursorSubagentStatusFromToolStatus(undefined)).toBe("pending");
  });

  it("reads delegation metadata from cursor/task server requests", () => {
    const info = readCursorTaskRequestInfo({
      toolCallId: "tool_fa98baa2",
      description: "Count .txt files in directory",
      prompt: "Count the number of .txt files.\nReport only the count.",
      subagentType: { custom: { unspecified: {} } },
      model: "default",
      agentId: "d8d6daf7",
      durationMs: 6610,
    });

    expect(info).toEqual({
      toolCallId: "tool_fa98baa2",
      description: "Count .txt files in directory",
      prompt: "Count the number of .txt files.\nReport only the count.",
      durationMs: 6610,
    });
  });

  it("extracts named subagent types and non-default models", () => {
    const info = readCursorTaskRequestInfo({
      toolCallId: "tool_1",
      subagentType: "code-reviewer",
      model: "claude-sonnet-5",
    });
    expect(info.agentName).toBe("code-reviewer");
    expect(info.model).toBe("claude-sonnet-5");

    const keyed = readCursorTaskRequestInfo({
      toolCallId: "tool_2",
      subagentType: { generalPurpose: {} },
    });
    expect(keyed.agentName).toBe("generalPurpose");
  });
});

describe("Cursor private per-turn orchestration MCP", () => {
  it("returns screenshot image blocks through the authenticated browser tool bridge", async () => {
    const bridge = await startCursorOrchestrationMcp({
      tools: [{ name: "buildwarden_browser", description: "Shared browser", inputSchema: { type: "object", properties: { action: { type: "string" } } } }],
      executeTool: async (call) => ({ toolCallId: call.id, name: call.name, ok: true, content: "Preview", images: [{ mimeType: "image/png", data: "aGVsbG8=" }] }),
    });
    const config = bridge!.config as { url: string; headers: Array<{ name: string; value: string }> };
    try {
      const response = await fetch(config.url, { method: "POST", headers: Object.fromEntries(config.headers.map((header) => [header.name, header.value])), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "buildwarden_browser", arguments: { action: "screenshot" } } }) }).then((res) => res.json());
      expect(response).toMatchObject({ result: { content: [{ type: "text", text: "Preview" }, { type: "image", mimeType: "image/png", data: "aGVsbG8=" }], isError: false } });
    } finally { await bridge!.close(); }
  });
  it("reports a rejected BuildWarden tool as a tool error the model can read", async () => {
    const bridge = await startCursorOrchestrationMcp({
      tools: [{ name: "buildwarden_tasks_list", description: "List tasks", inputSchema: { type: "object", properties: {} } }],
      executeTool: () => Promise.reject(new Error("Timed out waiting for BuildWarden host tool call-1.")),
    });
    const config = bridge!.config as { url: string; headers: Array<{ name: string; value: string }> };
    try {
      const response = await fetch(config.url, { method: "POST", headers: Object.fromEntries(config.headers.map((header) => [header.name, header.value])), body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "buildwarden_tasks_list", arguments: {} } }) });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        id: 7,
        result: { content: [{ type: "text", text: "Timed out waiting for BuildWarden host tool call-1." }], isError: true },
      });
    } finally { await bridge!.close(); }
  });
  it("binds to loopback, requires the bearer token, exposes only BuildWarden tools, and closes cleanly", async () => {
    const executeTool = vi.fn(async () => ({
      toolCallId: "call-1",
      name: "buildwarden_tasks_list" as const,
      ok: true,
      content: "[]",
    }));
    const toolContext: HarnessToolContext = {
      tools: [
        {
          name: "buildwarden_tasks_list",
          description: "List durable tasks.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          name: "read_file",
          description: "Must remain private to the normal run harness.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
      executeTool,
    };
    const onToolCall = vi.fn();
    const transport = await startCursorOrchestrationMcp(toolContext, onToolCall);
    expect(transport).not.toBeNull();
    const config = transport!.config as {
      url: string;
      headers: Array<{ name: string; value: string }>;
    };
    expect(config.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    await expect(fetch(config.url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }).then((response) => response.status)).resolves.toBe(401);

    const headers = Object.fromEntries(config.headers.map((header) => [header.name, header.value]));
    const listed = await fetch(config.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    }).then((response) => response.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual(["buildwarden_tasks_list"]);

    const called = await fetch(config.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "buildwarden_tasks_list", arguments: {} },
      }),
    }).then((response) => response.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(called.result).toEqual({ content: [{ type: "text", text: "[]" }], isError: false });
    expect(executeTool).toHaveBeenCalledOnce();
    expect(onToolCall).toHaveBeenCalledWith("buildwarden_tasks_list");
    await transport!.close();
    await expect(fetch(config.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping", params: {} }),
    })).rejects.toThrow();
  });

});
