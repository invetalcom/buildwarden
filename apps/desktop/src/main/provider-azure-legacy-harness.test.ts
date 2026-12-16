import type { RunExecutionRequest } from "@buildwarden/shared";
import { describe, expect, it } from "vitest";
import {
  beginToolRound,
  buildAzureAgentSetup,
  buildContinuationPrompt,
  createCompletionState,
  isLikelyValidationCommand,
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
    updateCompletionStateFromToolResult(state, "run_shell", { ok: false, metadata: { command: "pnpm test e\\  f" } });
    beginToolRound(state);
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm test --testNamePattern='a b'" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: 'pnpm test -t "c d"' } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm test e\\ f" } });
    expect(shouldForceContinuation("code", state)).toBe(true);

    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm  test   --testNamePattern='a  b'" } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: 'pnpm test  -t "c  d" ' } });
    updateCompletionStateFromToolResult(state, "run_shell", { ok: true, metadata: { command: "pnpm  test e\\  f" } });
    expect(shouldForceContinuation("code", state)).toBe(false);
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
