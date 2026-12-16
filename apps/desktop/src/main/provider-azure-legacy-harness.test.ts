import type { RunExecutionRequest } from "@buildwarden/shared";
import { describe, expect, it } from "vitest";
import {
  beginToolRound,
  buildAzureAgentSetup,
  buildContinuationPrompt,
  createCompletionState,
  isLikelyValidationCommand,
  normalizeShellCommand,
  noteContinuationSent,
  serializeCheckpointMessage,
  shouldForceContinuation,
  updateCompletionStateFromToolResult,
} from "../../../../packages/provider-azure-legacy/src";

describe("Azure Legacy harness completion gate", () => {
  it("does not force continuation when no files changed", () => {
    const state = createCompletionState();
    expect(shouldForceContinuation("code", state)).toBe(false);
  });

  it("forces continuation after edits without verification", () => {
    const state = createCompletionState();
    updateCompletionStateFromToolResult(state, "write_file", {
      ok: true,
      metadata: { path: "src/example.ts" },
    });

    expect(shouldForceContinuation("code", state)).toBe(true);
    expect(buildContinuationPrompt(state)).toContain("must verify completeness");
  });

  it("allows completion after successful validation", () => {
    const state = createCompletionState();
    updateCompletionStateFromToolResult(state, "write_file", {
      ok: true,
      metadata: { path: "src/example.ts" },
    });
    updateCompletionStateFromToolResult(state, "run_shell", {
      ok: true,
      metadata: { command: "pnpm typecheck" },
    });

    expect(shouldForceContinuation("code", state)).toBe(false);
  });

  it("forces continuation after failed validation", () => {
    const state = createCompletionState();
    updateCompletionStateFromToolResult(state, "write_file", {
      ok: true,
      metadata: { path: "src/example.ts" },
    });
    updateCompletionStateFromToolResult(state, "run_shell", {
      ok: false,
      metadata: { command: "pnpm typecheck" },
    });

    expect(shouldForceContinuation("code", state)).toBe(true);
    expect(buildContinuationPrompt(state)).toContain("Validation failed");
  });

  it("lets a failed tool call earlier in the run not block later answers", () => {
    const state = createCompletionState();
    beginToolRound(state);
    updateCompletionStateFromToolResult(state, "read_file", { ok: false, metadata: { path: "missing.ts" } });
    beginToolRound(state);
    updateCompletionStateFromToolResult(state, "write_file", { ok: true, metadata: { path: "src/example.ts" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm test" } });

    expect(shouldForceContinuation("code", state)).toBe(false);
  });

  it("asks once about a failed tool call in the latest round", () => {
    const state = createCompletionState();
    beginToolRound(state);
    updateCompletionStateFromToolResult(state, "write_file", { ok: true, metadata: { path: "src/example.ts" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm test" } });
    updateCompletionStateFromToolResult(state, "read_file", { ok: false, metadata: { path: "missing.ts" } });

    expect(shouldForceContinuation("code", state)).toBe(true);
    expect(buildContinuationPrompt(state)).toContain("tool calls failed");
    noteContinuationSent(state);
    expect(shouldForceContinuation("code", state)).toBe(false);
  });

  it("clears a failed validation once a later validation passes", () => {
    const state = createCompletionState();
    updateCompletionStateFromToolResult(state, "write_file", { ok: true, metadata: { path: "src/example.ts" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: false, metadata: { command: "pnpm typecheck" } });
    beginToolRound(state);
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm typecheck" } });

    expect(shouldForceContinuation("code", state)).toBe(false);
  });

  it("keeps a failed validation until that same validation passes", () => {
    const state = createCompletionState();
    updateCompletionStateFromToolResult(state, "write_file", { ok: true, metadata: { path: "src/example.ts" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: false, metadata: { command: "pnpm test" } });
    beginToolRound(state);
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm lint" } });

    expect(shouldForceContinuation("code", state)).toBe(true);
    expect(buildContinuationPrompt(state)).toContain("Validation failed");
    noteContinuationSent(state);
    expect(shouldForceContinuation("code", state)).toBe(true);

    beginToolRound(state);
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: " pnpm  test " } });
    expect(shouldForceContinuation("code", state)).toBe(false);
  });

  it("tells validations apart that differ only in spacing inside an argument", () => {
    const state = createCompletionState();
    updateCompletionStateFromToolResult(state, "write_file", { ok: true, metadata: { path: "src/example.ts" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: false, metadata: { command: "pnpm test --testNamePattern='a  b'" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: false, metadata: { command: 'pnpm test -t "c  d"' } });
    beginToolRound(state);
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm test --testNamePattern='a b'" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: 'pnpm test -t "c d"' } });
    expect(shouldForceContinuation("code", state)).toBe(true);

    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm  test   --testNamePattern='a  b'" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: 'pnpm test  -t "c  d" ' } });
    expect(shouldForceContinuation("code", state)).toBe(false);
  });

  it("reads escapes as the shell that runs the command does", () => {
    // sh, where \ escapes and ^ and ` are literal.
    const sh = (command: string) => normalizeShellCommand(command, "linux");
    expect(sh("pnpm test --testNamePattern=foo^'a  b'")).not.toBe(sh("pnpm test --testNamePattern=foo^'a b'"));
    expect(sh("pnpm test e`'a  b'")).not.toBe(sh("pnpm test e`'a b'"));
    expect(sh("pnpm test e\\  f")).not.toBe(sh("pnpm test e\\ f"));
    expect(sh('pnpm test "a\\"  b  c"')).not.toBe(sh('pnpm test "a\\" b c"'));
    expect(sh("  pnpm   test  e\\  f ")).toBe(sh("pnpm test e\\  f"));

    // PowerShell, where ` escapes and \ and ^ are literal.
    const powershell = (command: string) => normalizeShellCommand(command, "win32");
    expect(powershell("pnpm test foo^'a  b'")).not.toBe(powershell("pnpm test foo^'a b'"));
    expect(powershell("pnpm test foo\\'a  b'")).not.toBe(powershell("pnpm test foo\\'a b'"));
    expect(powershell("pnpm test e`  f")).not.toBe(powershell("pnpm test e` f"));
    expect(powershell('pnpm test "a`"  b  c"')).not.toBe(powershell('pnpm test "a`" b c"'));
    expect(powershell("pnpm  test   C:\\work\\  x")).toBe(powershell("pnpm test C:\\work\\ x"));
  });

  it("collapses only the characters that separate arguments in the shell that runs the command", () => {
    const sh = (command: string) => normalizeShellCommand(command, "linux");
    // A no-break space is part of an argument in sh; a line break ends a command in both shells.
    expect(sh("pnpm test --testNamePattern=a\u00a0b")).not.toBe(sh("pnpm test --testNamePattern=a b"));
    expect(sh("pnpm test\nrm x")).not.toBe(sh("pnpm test rm x"));
    expect(sh("pnpm\t test \t-t x")).toBe(sh("pnpm test -t x"));

    const powershell = (command: string) => normalizeShellCommand(command, "win32");
    expect(powershell("pnpm test\nrm x")).not.toBe(powershell("pnpm test rm x"));
    expect(powershell("pnpm\u00a0test\u2003\u3000-t\u0085\v\fx")).toBe(powershell("pnpm test -t x"));
    expect(powershell("pnpm test a\u200bb")).not.toBe(powershell("pnpm test a b"));
  });

  it("reads PowerShell's typographic quotes as quotes", () => {
    const powershell = (command: string) => normalizeShellCommand(command, "win32");
    for (const [open, close] of [["\u2018", "\u2019"], ["\u201A", "'"], ["'", "\u201B"], ["\u201C", "\u201D"], ["\u201E", '"'], ['"', "\u201D"]]) {
      expect(powershell(`pnpm test -t ${open}a  b${close}`)).not.toBe(powershell(`pnpm test -t ${open}a b${close}`));
      expect(powershell(`pnpm  test  -t ${open}a  b${close}`)).toBe(powershell(`pnpm test -t ${open}a  b${close}`));
    }
    // A double quote does not end a single-quoted string, nor the other way round.
    expect(powershell("pnpm test -t \u2018a\u201D  b\u2019")).not.toBe(powershell("pnpm test -t \u2018a\u201D b\u2019"));
    // sh has no such quotes.
    expect(normalizeShellCommand("pnpm test \u2018a  b\u2019", "linux")).toBe(normalizeShellCommand("pnpm test \u2018a b\u2019", "linux"));
  });

  it("keeps the task text in a checkpoint and restores it on resume", () => {
    const input = { mode: "code", prompt: "Rename the helper", repoContext: "repo summary", isChat: false } as RunExecutionRequest;
    const { messages } = buildAzureAgentSetup(input, { tools: [], executeTool: async () => ({ ok: true, content: "" }) } as never);
    const chatMessages = messages.map(serializeCheckpointMessage);
    const user = chatMessages.find((message) => message.role === "user");
    expect(user?.content).toContain("<task>\nRename the helper\n</task>");

    const resumed = buildAzureAgentSetup({ ...input, resumeCheckpoint: { chatMessages, round: 2, memo: "" } } as RunExecutionRequest,
      { tools: [], executeTool: async () => ({ ok: true, content: "" }) } as never);
    expect(resumed.startingRound).toBe(2);
    expect(JSON.stringify(resumed.messages.find((message) => message.role === "user")?.content)).toContain("Rename the helper");
  });

  it("recognizes follow-up inspection after edits", () => {
    const state = createCompletionState();
    updateCompletionStateFromToolResult(state, "write_file", {
      ok: true,
      metadata: { path: "src/example.ts" },
    });
    updateCompletionStateFromToolResult(state, "read_file", {
      ok: true,
      metadata: { path: "src/example.ts" },
    });

    expect(shouldForceContinuation("code", state)).toBe(false);
  });

  it("detects likely validation commands", () => {
    expect(isLikelyValidationCommand("pnpm typecheck")).toBe(true);
    expect(isLikelyValidationCommand(".\\gradlew.bat test")).toBe(true);
    expect(isLikelyValidationCommand(" .\\gradlew build")).toBe(true);
    expect(isLikelyValidationCommand("git status -sb")).toBe(false);
  });

  it("allows completion after successful Gradle wrapper build", () => {
    const state = createCompletionState();
    updateCompletionStateFromToolResult(state, "write_file", {
      ok: true,
      metadata: { path: "src/main/java/example/Example.java" },
    });
    updateCompletionStateFromToolResult(state, "run_shell", {
      ok: true,
      metadata: { command: " .\\gradlew build" },
    });

    expect(shouldForceContinuation("code", state)).toBe(false);
  });
});
