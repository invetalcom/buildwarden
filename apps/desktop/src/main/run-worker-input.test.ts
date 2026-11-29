import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessToolContext } from "@buildwarden/shared";

const mocks = vi.hoisted(() => ({
  on: vi.fn<(event: string, callback: (message: Record<string, unknown>) => void) => void>(),
  postMessage: vi.fn(), run: vi.fn(),
  request: { runId: "run-1", providerType: "codex-cli", worktreePath: ".", mode: "code", prompt: "Ask me four questions", repoContext: "" },
}));
vi.mock("node:worker_threads", () => ({
  parentPort: { on: mocks.on, postMessage: mocks.postMessage }, workerData: { request: mocks.request },
}));
vi.mock("./harness-adapters", () => ({ createHarnessAdapter: () => ({ run: mocks.run }) }));
vi.mock("./logger", () => ({ logInfo: vi.fn(), logError: vi.fn() }));
vi.mock("./run-tools", () => ({
  createRunToolContext: () => ({ tools: [], executeTool: vi.fn() }),
  buildAgentShellEnv: () => ({}), authorizeShellCommand: vi.fn(),
}));
afterEach(() => { vi.resetModules(); vi.clearAllMocks(); });

const start = async () => {
  mocks.run.mockImplementation(async (_request: unknown, context: HarnessToolContext) => {
    expect(context.tools).toContainEqual(expect.objectContaining({ name: "buildwarden_ask_user" }));
    const result = await context.executeTool({ id: "question-tool", name: "buildwarden_ask_user", arguments: { questions:
      ["format", "version", "depth", "samples"].map((id) => ({
        id, header: id, question: `Choose ${id}`, options: [{ label: "First", description: "First choice" }, { label: "Second" }],
      })),
    } });
    return { summary: result.content, responseId: null, usage: { inputTokens: 0, outputTokens: 0 } };
  });
  await import("./run-worker");
  await vi.waitFor(() => expect(mocks.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "user-input-request" })));
  const request = mocks.postMessage.mock.calls.find(([payload]) => payload.type === "user-input-request")?.[0];
  expect(request.questions).toHaveLength(4);
  expect(request.questions[0].options[0]).toEqual({ label: "First", description: "First choice" });
  const listener = mocks.on.mock.calls.find(([event]) => event === "message")?.[1];
  if (!listener) throw Error("Missing worker listener");
  return { request, listener };
};

describe("run worker question tool", () => {
  it("keeps concurrent question answers isolated when a provider reuses a tool call ID", async () => {
    mocks.run.mockImplementation(async (_request: unknown, context: HarnessToolContext) => {
      const results = await Promise.all(["first", "second"].map((id) => context.executeTool({
        id: "reused-call-id", name: "buildwarden_ask_user", arguments: { questions: [{
          id, header: id, question: `Choose ${id}`, options: [{ label: "A" }, { label: "B" }],
        }] },
      })));
      return { summary: JSON.stringify(results.map((result) => JSON.parse(result.content))), responseId: null, usage: { inputTokens: 0, outputTokens: 0 } };
    });
    await import("./run-worker");
    const inputs = () => mocks.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === "user-input-request");
    await vi.waitFor(() => expect(inputs()).toHaveLength(2));
    const [first, second] = inputs();
    const listener = mocks.on.mock.calls.find(([event]) => event === "message")?.[1];
    if (!listener) throw Error("Missing worker listener");
    try {
      expect(first.requestId).not.toBe(second.requestId);
      listener({ type: "user-input-response", requestId: second.requestId, answers: { second: "B" } });
      expect(mocks.postMessage.mock.calls.some(([message]) => message.type === "done")).toBe(false);
      listener({ type: "user-input-response", requestId: first.requestId, answers: { first: "A" } });
      await vi.waitFor(() => expect(mocks.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "done", result: expect.objectContaining({ summary: JSON.stringify([{ answers: { first: "A" } }, { answers: { second: "B" } }]) }),
      })));
    } finally {
      listener({ type: "cancel" });
    }
  });

  it.each(["codex-cli", "cursor-agent"])("waits for UI selections and returns all four answers for %s", async (providerType) => {
    mocks.request.providerType = providerType;
    const { request, listener } = await start();
    listener({ type: "user-input-response", requestId: "stale", answers: {} });
    expect(mocks.postMessage.mock.calls.some(([message]) => message.type === "done")).toBe(false);
    const answers = { format: "First", version: "Second", depth: "First", samples: "Second" };
    listener({ type: "user-input-response", requestId: request.requestId, answers });
    await vi.waitFor(() => expect(mocks.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "done", result: expect.objectContaining({ summary: JSON.stringify({ answers }) }),
    })));
  });

  it("cancels a pending question without completing the run", async () => {
    const { listener } = await start();
    listener({ type: "cancel" });
    await vi.waitFor(() => expect(mocks.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "error" })));
    expect(mocks.postMessage.mock.calls.some(([message]) => message.type === "done")).toBe(false);
  });
});
