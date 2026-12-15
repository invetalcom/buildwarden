import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { HarnessRunChunk, RunUserInputAnswers, RunUserInputRequest, ShellApprovalDecision } from "@buildwarden/shared";
import { CodexAppServerSession } from "@buildwarden/provider-codex-cli";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Holds the next read of a file with this name after it has read the file, until `release` resolves. */
const readGate = vi.hoisted(() => ({ hold: null as null | { name: string; release: Promise<void> } }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const content = await actual.readFile(...args);
    const hold = readGate.hold;
    if (hold && String(args[0]).endsWith(hold.name)) {
      readGate.hold = null;
      await hold.release;
    }
    return content;
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const sessions: CodexAppServerSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.stop(); });

function createSession(
  requestUserInput?: (request: RunUserInputRequest) => Promise<RunUserInputAnswers>,
  requestShellApproval?: (command: string) => Promise<ShellApprovalDecision>,
) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const responses: unknown[] = [];
  stdin.on("data", (chunk) => { responses.push(JSON.parse(String(chunk))); });
  const child = Object.assign(new EventEmitter(), {
    stdout, stdin, stderr: new PassThrough(), killed: true, kill: () => true,
  }) as unknown as ChildProcessWithoutNullStreams;
  const session = new CodexAppServerSession(child, "thread", "C:\\repo", requestShellApproval, requestUserInput, vi.fn());
  sessions.push(session);
  const send = (method: string, params: unknown = {}, id: string | number = 7) => {
    stdout.write(`${JSON.stringify({ id, method, params })}\n`);
  };
  return { session, responses, send };
}

describe("Codex approval requests", () => {
  it.each(["item/fileRead/requestApproval", "item/fileChange/requestApproval"])("waits for explicit approval of %s", async (method) => {
    let resolveAnswer!: (answers: RunUserInputAnswers) => void;
    const requestUserInput = vi.fn(() => new Promise<RunUserInputAnswers>((resolve) => { resolveAnswer = resolve; }));
    const { send, responses } = createSession(requestUserInput);
    const params = { threadId: "thread", itemId: "item", reason: "Update config", grantRoot: "C:\\outside" };
    send(method, params, "file-approval");
    await vi.waitFor(() => expect(requestUserInput).toHaveBeenCalledOnce());
    expect(responses).toEqual([]);
    expect(requestUserInput).toHaveBeenCalledWith(expect.objectContaining({
      questions: [expect.objectContaining({
        question: expect.stringContaining("C:\\\\outside"),
        allowCustomAnswer: false,
        options: [{ label: "Deny" }, { label: "Allow once" }],
      })],
      metadata: expect.objectContaining({ rawRequestMethod: method, rawRequestParams: params }),
    }));
    resolveAnswer({ approval: "Allow once" });
    await vi.waitFor(() => expect(responses).toEqual([{ id: "file-approval", result: { decision: "accept" } }]));
  });

  it.each(["Deny", "yes", "Allow for this turn", [], ["Allow once", "Deny"]])("denies non-approval answers: %j", async (answer) => {
    const { send, responses } = createSession(async () => ({ approval: answer }));
    send("item/fileChange/requestApproval");
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { decision: "decline" } }]));
  });

  it.each(["item/fileRead/requestApproval", "item/fileChange/requestApproval", "item/commandExecution/requestApproval"])("fails closed without a UI for %s", async (method) => {
    const { send, responses } = createSession();
    send(method);
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { decision: "decline" } }]));
  });

  it("denies failed or cancelled approval prompts", async () => {
    const { send, responses } = createSession(async () => { throw new Error("Cancelled"); });
    send("item/fileChange/requestApproval");
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { decision: "decline" } }]));
  });

  it("grants only the requested permissions for the current turn", async () => {
    const permissions = {
      network: { enabled: true },
      fileSystem: { read: ["C:\\read"], write: ["C:\\write"], entries: [{ path: { type: "glob", pattern: "C:/logs/*.log" }, access: "read" }] },
    };
    const requestUserInput = vi.fn(async () => ({ approval: ["Allow for this turn"] }));
    const { send, responses } = createSession(requestUserInput);
    send("item/permissions/requestApproval", { permissions, cwd: "C:\\repo", reason: "Read logs and fetch dependencies" });
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { permissions, scope: "turn" } }]));
    expect(requestUserInput.mock.calls[0]).toBeDefined();
  });

  it.each(["Deny", "Allow once", "acceptForSession"])("returns an empty grant when permissions are not explicitly approved (%s)", async (approval) => {
    const { send, responses } = createSession(async () => ({ approval }));
    send("item/permissions/requestApproval", { permissions: { network: { enabled: true } } });
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { permissions: {}, scope: "turn" } }]));
  });

  it.each([undefined, null, [], "all"])("denies missing or malformed permissions (%j)", async (permissions) => {
    const requestUserInput = vi.fn(async () => ({ approval: "Allow for this turn" }));
    const { send, responses } = createSession(requestUserInput);
    send("item/permissions/requestApproval", { permissions });
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { permissions: {}, scope: "turn" } }]));
    expect(requestUserInput).not.toHaveBeenCalled();
  });

  it("denies permissions when no prompt handler exists", async () => {
    const { send, responses } = createSession();
    send("item/permissions/requestApproval", { permissions: { network: { enabled: true } } });
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { permissions: {}, scope: "turn" } }]));
  });

  it.each([
    { answer: "Allow once", decision: "accept" },
    { answer: "Deny", decision: "cancel" },
  ])("waits for chat approval before responding with $decision to a sandbox retry", async ({ answer, decision }) => {
    let resolveAnswer!: (answers: RunUserInputAnswers) => void;
    const requestUserInput = vi.fn<(request: RunUserInputRequest) => Promise<RunUserInputAnswers>>(
      () => new Promise((resolve) => { resolveAnswer = resolve; }),
    );
    const { send, responses } = createSession(requestUserInput);
    const reason = "May I resolve the Google reference link so I can match its visual style?";
    const command = 'curl.exe -I -L --max-time 30 "https://share.google/reference"';
    send("item/commandExecution/requestApproval", {
      kind: "command", command, reason, cwd: "C:\\repo",
      availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["curl.exe", "-I", "-L"] } }, "cancel"],
    });
    await vi.waitFor(() => expect(requestUserInput).toHaveBeenCalledOnce());
    expect(responses).toEqual([]);
    const question = requestUserInput.mock.calls[0]?.[0]?.questions?.[0];
    expect(question?.question).toContain(reason);
    expect(question?.question).toContain("curl.exe");
    expect(question?.options).toEqual([{ label: "Deny" }, { label: "Allow once" }]);
    resolveAnswer({ approval: answer });
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { decision } }]));
  });

  it.each([
    { networkApprovalContext: { host: "example.com", protocol: "https", port: 443 } },
    { additionalPermissions: { fileSystem: { write: ["C:\\outside"] } } },
    { kind: "stdin" },
  ])("does not reuse shell allowlist decisions for additional scope: %j", async (scope) => {
    const requestShellApproval = vi.fn(async () => "allow-for-run" as const);
    const requestUserInput = vi.fn(async () => ({ approval: "Deny" }));
    const { send, responses } = createSession(requestUserInput, requestShellApproval);
    send("item/commandExecution/requestApproval", { command: "echo test", ...scope });
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { decision: "decline" } }]));
    expect(requestShellApproval).not.toHaveBeenCalled();
    expect(requestUserInput).toHaveBeenCalledOnce();
  });

  it.each([
    { approval: "deny" as const, availableDecisions: undefined, expected: "decline" },
    { approval: "deny" as const, availableDecisions: ["accept", "decline", "cancel"], expected: "decline" },
    { approval: "deny" as const, availableDecisions: ["accept", "cancel"], expected: "cancel" },
    { approval: "allow-once" as const, availableDecisions: ["cancel"], expected: "cancel" },
    { approval: "allow-once" as const, availableDecisions: ["accept", "decline"], expected: "accept" },
  ])("respects supported command decisions: $expected", async ({ approval, availableDecisions, expected }) => {
    const requestShellApproval = vi.fn(async () => approval);
    const { send, responses } = createSession(undefined, requestShellApproval);
    send("item/commandExecution/requestApproval", { command: "echo test", availableDecisions });
    await vi.waitFor(() => expect(responses).toEqual([{ id: 7, result: { decision: expected } }]));
    expect(requestShellApproval).toHaveBeenCalledWith("echo test");
  });

  it("discards approval replies after the session stops", async () => {
    let resolveAnswer!: (answers: RunUserInputAnswers) => void;
    const requestUserInput = vi.fn(() => new Promise<RunUserInputAnswers>((resolve) => { resolveAnswer = resolve; }));
    const { send, responses, session } = createSession(requestUserInput);
    send("item/fileChange/requestApproval");
    await vi.waitFor(() => expect(requestUserInput).toHaveBeenCalledOnce());
    session.stop();
    resolveAnswer({ approval: "Allow once" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(responses).toEqual([]);
  });
});

describe("Codex file change snapshots", () => {
  it("reads a changed file before accepting the change, so its diff keeps the old text", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "buildwarden-codex-change-"));
    try {
      writeFileSync(join(cwd, "notes.txt"), "old line\n");
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const chunks: HarnessRunChunk[] = [];
      // Codex applies the patch as soon as BuildWarden accepts it.
      let accepted = false;
      stdin.on("data", (data) => {
        if (!String(data).includes("\"accept\"")) return;
        writeFileSync(join(cwd, "notes.txt"), "new line\n");
        accepted = true;
      });
      const child = Object.assign(new EventEmitter(), {
        stdout, stdin, stderr: new PassThrough(), killed: true, kill: () => true,
      }) as unknown as ChildProcessWithoutNullStreams;
      const session = new CodexAppServerSession(child, "thread", cwd, undefined, async () => ({ approval: "Allow once" }), (chunk) => chunks.push(chunk));
      sessions.push(session);
      const item = { type: "fileChange", id: "change-1", status: "inProgress", changes: [{ path: join(cwd, "notes.txt"), kind: { type: "update" } }] };
      stdout.write(`${JSON.stringify({ method: "item/started", params: { threadId: "thread", item } })}\n`);
      stdout.write(`${JSON.stringify({ id: "approve", method: "item/fileChange/requestApproval", params: { threadId: "thread", itemId: "change-1" } })}\n`);
      await vi.waitFor(() => expect(accepted).toBe(true));
      stdout.write(`${JSON.stringify({ method: "item/completed", params: { threadId: "thread", item: { ...item, status: "completed" } } })}\n`);

      await vi.waitFor(() => expect(chunks.some((chunk) => chunk.type === "diff-updated")).toBe(true));
      const diff = chunks.find((chunk) => chunk.type === "diff-updated");
      expect(diff?.value).toContain("-old line");
      expect(diff?.value).toContain("+new line");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("builds the diff of a change applied without approval only after its old text was read", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "buildwarden-codex-change-"));
    let release!: () => void;
    try {
      writeFileSync(join(cwd, "notes.txt"), "old line\n");
      // The read of the old text has its content but has not finished when the completion arrives.
      readGate.hold = { name: "notes.txt", release: new Promise<void>((resolve) => { release = resolve; }) };
      const stdout = new PassThrough();
      const chunks: HarnessRunChunk[] = [];
      const child = Object.assign(new EventEmitter(), {
        stdout, stdin: new PassThrough(), stderr: new PassThrough(), killed: true, kill: () => true,
      }) as unknown as ChildProcessWithoutNullStreams;
      sessions.push(new CodexAppServerSession(child, "thread", cwd, undefined, undefined, (chunk) => chunks.push(chunk)));
      const item = { type: "fileChange", id: "change-2", status: "inProgress", changes: [{ path: join(cwd, "notes.txt"), kind: { type: "update" } }] };
      stdout.write(`${JSON.stringify({ method: "item/started", params: { threadId: "thread", item } })}\n`);
      await vi.waitFor(() => expect(readGate.hold).toBeNull());
      writeFileSync(join(cwd, "notes.txt"), "new line\n");
      stdout.write(`${JSON.stringify({ method: "item/completed", params: { threadId: "thread", item: { ...item, status: "completed" } } })}\n`);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(chunks.some((chunk) => chunk.type === "diff-updated")).toBe(false);
      release();
      await vi.waitFor(() => expect(chunks.some((chunk) => chunk.type === "diff-updated")).toBe(true));
      const diff = chunks.find((chunk) => chunk.type === "diff-updated");
      expect(diff?.value).toContain("-old line");
      expect(diff?.value).toContain("+new line");
    } finally {
      release?.();
      readGate.hold = null;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
