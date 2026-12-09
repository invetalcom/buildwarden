import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorAgentHarnessAdapter } from "@buildwarden/provider-cursor-agent";
import type { RunUserInputAnswers, RunUserInputRequest } from "@buildwarden/shared";
import { describe, expect, it, vi } from "vitest";

describe("Cursor chat approvals", () => {
  it.each([
    { kind: "other", answer: "Allow once", expected: "yes", prompts: 1 },
    { kind: "other", answer: "Deny", expected: "no", prompts: 1 },
    { kind: "edit", answer: "Allow once", expected: "no", prompts: 0 },
    { kind: "fetch", answer: "Deny", expected: "yes", prompts: 0 },
  ])("handles $kind with answer $answer", async ({ kind, answer, expected, prompts }) => {
    const root = mkdtempSync(join(tmpdir(), "bw-cursor-approval-"));
    const scriptPath = join(root, "agent.cjs");
    const binaryPath = join(root, process.platform === "win32" ? "agent.cmd" : "agent");
    writeFileSync(scriptPath, `
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      let promptId;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        const respond = (result) => send({ id: message.id, result });
        if (message.id === "approval") {
          send({ method: "session/update", params: { sessionId: "chat", update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: message.result.outcome.optionId }
          } } });
          send({ id: promptId, result: { stopReason: "end_turn" } });
          return;
        }
        if (message.method === "initialize") return respond({ protocolVersion: 1, agentCapabilities: {} });
        if (message.method === "session/new") return respond({ sessionId: "chat", configOptions: [] });
        if (message.method === "session/prompt") {
          promptId = message.id;
          return send({ id: "approval", method: "session/request_permission", params: {
            sessionId: "chat", toolCall: { toolCallId: "tool", title: "External reference", kind: ${JSON.stringify(kind)}, rawInput: { url: "https://example.com" } },
            options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }]
          } });
        }
        if (message.id !== undefined) respond({});
      });
    `);
    writeFileSync(binaryPath, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
    if (process.platform !== "win32") chmodSync(binaryPath, 0o755);
    try {
      const requestUserInput = vi.fn<(request: RunUserInputRequest) => Promise<RunUserInputAnswers>>(async () => ({ approval: answer }));
      const result = await new CursorAgentHarnessAdapter(undefined, requestUserInput).run({
        runId: "chat", worktreePath: root, mode: "ask", isChat: true, prompt: "Use this reference",
        providerType: "cursor-agent", modelId: "default", apiKey: "", config: { cursorBinaryPath: binaryPath },
      }, { tools: [], executeTool: vi.fn() }, () => undefined, new AbortController().signal);
      expect(result.summary).toBe(expected);
      expect(requestUserInput).toHaveBeenCalledTimes(prompts);
      if (prompts) expect(requestUserInput.mock.calls[0]?.[0].questions?.[0].question).toContain("https://example.com");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);
});
