import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeCodeSpawnOptions, discoverClaudeCodeModels, listClaudeCodeSlashCommands, readClaudeSubscription } from "@buildwarden/provider-claude-code";

const mocks = vi.hoisted(() => ({ query: vi.fn(), close: vi.fn(), usage: vi.fn(), spawn: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mocks.query, createSdkMcpServer: vi.fn(), tool: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn, spawnSync: vi.fn(), execFile: vi.fn() }));
// The shim launch warms up the Windows process list, which would start PowerShell through the mock.
vi.mock("@buildwarden/agent-runtime", () => ({ agentProcessChain: vi.fn(), listProcesses: vi.fn(), prewarmProcessList: vi.fn(), processTree: vi.fn(), terminateAgentProcesses: vi.fn() }));
/** What the shim launch uses of the child process it starts. */
const fakeChild = (stderr = new PassThrough()) => Object.assign(new EventEmitter(), { stderr, kill: vi.fn(), pid: undefined, exitCode: null, signalCode: null });
afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("Claude subscription SDK probe", () => {
  it("reads the control endpoint without sending a prompt, resuming a run, or persisting a session", async () => {
    mocks.usage.mockResolvedValue({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 25 } } });
    mocks.query.mockReturnValue({ initializationResult: async () => ({ account: { subscriptionType: "pro" } }), usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: mocks.usage, close: mocks.close });
    // A missing version binary must not discard the successfully read limits.
    mocks.spawn.mockImplementation(() => { throw new Error("not found"); });
    const result = await readClaudeSubscription({ cwd: ".", config: { claudeBinaryPath: "test-claude", claudeLaunchArgs: "--resume old-run --settings hooks.json --mcp-config servers.json" } });
    expect(result).toMatchObject({ account: { subscriptionType: "pro" }, version: null, usage: { rate_limits_available: true } });
    expect(mocks.usage).toHaveBeenCalledExactlyOnceWith({ skipBehaviors: true });
    const input = mocks.query.mock.calls[0]![0];
    expect(input.options).toMatchObject({ persistSession: false, tools: [], allowedTools: [], settings: { disableAllHooks: true }, mcpServers: {}, env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_AUTO_CONNECT_IDE: "0" } });
    expect(input.options.extraArgs).toBeUndefined();
    expect(await input.prompt.next()).toEqual({ done: true, value: undefined });
    expect(input.options.abortController.signal.aborted).toBe(true);
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it("closes and aborts the process after failed initialization", async () => {
    mocks.query.mockReturnValue({ initializationResult: async () => { throw new Error("init failed"); }, close: mocks.close });
    await expect(readClaudeSubscription({ cwd: "." })).rejects.toThrow("init failed");
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(mocks.query.mock.calls[0]![0].options.abortController.signal.aborted).toBe(true);
  });
  it("clears the deadline when the SDK throws before creating a query", async () => {
    vi.useFakeTimers();
    mocks.query.mockImplementation(() => { throw new Error("cannot spawn"); });
    await expect(readClaudeSubscription({ cwd: "." })).rejects.toThrow("cannot spawn");
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("launches Windows npm shims through the Windows command resolver", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  mocks.query.mockReturnValue({ initializationResult: async () => { throw new Error("stop"); }, close: mocks.close });
  const binary = "C:/Program Files/Claude/claude.cmd";
  await expect(readClaudeSubscription({ cwd: ".", config: { claudeBinaryPath: binary } })).rejects.toThrow("stop");
  const launch = mocks.query.mock.calls[0]![0].options.spawnClaudeCodeProcess;
  mocks.spawn.mockReturnValue(fakeChild());
  launch({ command: "node", args: [binary, "--output-format", "stream-json"], cwd: ".", env: {}, signal: new AbortController().signal });
  expect(mocks.spawn).toHaveBeenCalledWith(expect.stringMatching(/cmd.exe$/i), ["/d", "/s", "/c", expect.stringContaining('"C:/Program Files/Claude/claude.cmd"')], expect.objectContaining({ windowsHide: true }));
  expect(mocks.spawn.mock.calls[0]![1][3]).not.toContain("node");
});

it("gives every SDK launch of a Windows npm shim the command resolver", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  mocks.query.mockImplementation(() => { throw new Error("stop"); });
  const binary = "C:/Users/dev/AppData/Roaming/npm/claude.cmd";
  await discoverClaudeCodeModels({ config: { claudeBinaryPath: binary }, timeoutMs: 1_000 }).catch(() => undefined);
  await listClaudeCodeSlashCommands({ config: { claudeBinaryPath: binary }, timeoutMs: 1_000 }).catch(() => undefined);

  expect(mocks.query).toHaveBeenCalledTimes(2);
  for (const [input] of mocks.query.mock.calls) expect(typeof input.options.spawnClaudeCodeProcess).toBe("function");
  expect(claudeCodeSpawnOptions("C:/tools/claude.exe")).toEqual({});
  expect(claudeCodeSpawnOptions(binary).spawnClaudeCodeProcess).toBeTypeOf("function");
});

it("reads the stderr of a Windows npm shim it starts, so the CLI cannot block on a full pipe", () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const stderr = new PassThrough();
  mocks.spawn.mockReturnValue(fakeChild(stderr));
  const received: string[] = [];
  const binary = "C:/Users/dev/AppData/Roaming/npm/claude.cmd";
  const { spawnClaudeCodeProcess } = claudeCodeSpawnOptions(binary, (data) => received.push(data));
  spawnClaudeCodeProcess!({ command: binary, args: ["--print"], cwd: ".", env: {}, signal: new AbortController().signal });

  stderr.write("warning: slow network\n");
  expect(received).toEqual(["warning: slow network\n"]);
  // Without a callback the pipe is still drained.
  const quiet = new PassThrough();
  mocks.spawn.mockReturnValue(fakeChild(quiet));
  claudeCodeSpawnOptions(binary).spawnClaudeCodeProcess!({ command: binary, args: [], cwd: ".", env: {}, signal: new AbortController().signal });
  expect(quiet.listenerCount("data")).toBe(1);
});
