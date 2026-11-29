import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { RunUserInputAnswers, RunUserInputRequest } from "@buildwarden/shared";
import { CodexAppServerSession } from "@buildwarden/provider-codex-cli";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MINUTE = 60_000;
const sessions: CodexAppServerSession[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => { for (const session of sessions.splice(0)) session.stop(); vi.useRealTimers(); });

async function createSession(options: {
  hang?: string;
  failStart?: boolean;
  holdContinuationStart?: boolean;
  readResponse?: Record<string, unknown>;
  requestUserInput?: (request: RunUserInputRequest) => Promise<RunUserInputAnswers>;
} = {}) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const methods: string[] = [];
  const requests: Array<{ id?: number; method?: string; params?: Record<string, unknown> }> = [];
  const child = Object.assign(new EventEmitter(), {
    stdout, stdin, stderr: new PassThrough(), killed: true, kill: vi.fn(() => true),
  }) as unknown as ChildProcessWithoutNullStreams;
  stdin.on("data", (chunk) => {
    const request = JSON.parse(String(chunk)) as typeof requests[number];
    if (!request.method || request.id === undefined) return;
    methods.push(request.method);
    requests.push(request);
    if (request.method === options.hang) return;
    const turnCount = methods.filter((method) => method === "turn/start").length;
    if (options.holdContinuationStart && request.method === "turn/start" && turnCount > 1) return;
    const response = request.method === "thread/read" && options.readResponse ? options.readResponse : options.failStart && request.method === "turn/start"
      ? { error: { message: "Cannot start turn" } }
      : { result: { thread: { id: "thread" }, turn: { id: turnCount > 1 ? `turn-${turnCount}` : "turn" } } };
    stdout.write(`${JSON.stringify({ id: request.id, ...response })}\n`);
  });
  const session = new CodexAppServerSession(child, "thread", "C:\\repo", undefined, options.requestUserInput, vi.fn());
  sessions.push(session);
  await session.initialize("gpt-5", "C:\\repo");
  const controller = new AbortController();
  const start = () => session.startTurn({ prompt: "Work", modelId: "gpt-5", mode: "code", signal: controller.signal });
  const notify = (method: string, params: unknown = {}) => stdout.write(`${JSON.stringify({ method, params })}\n`);
  const complete = () => notify("turn/completed", { threadId: "thread", turn: { id: "turn", status: "completed" } });
  return { session, child, stdout, methods, requests, controller, start, notify, complete };
}

const asyncQuestionItem = {
  type: "agentMessage", id: "async-questions", delivery: "async", phase: "final_answer", text: "Choose your preferences",
  questions: ["Format?", "Version?", "Depth?", "Samples?"].map((title) => ({ title, options: ["First", "Second", "Third"] })),
};

describe("Codex asynchronous questions", () => {
  it("rejects an interrupted native turn without presenting or continuing its questions", async () => {
    const requestUserInput = vi.fn(async () => ({ question_1: "First" }));
    const { start, notify, methods } = await createSession({ requestUserInput });
    const rejected = vi.fn();
    const turn = start().catch(rejected);
    await vi.advanceTimersByTimeAsync(0);
    notify("item/completed", { threadId: "thread", item: asyncQuestionItem });
    notify("turn/completed", { threadId: "thread", turn: { id: "turn", status: "interrupted", items: [asyncQuestionItem] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestUserInput).not.toHaveBeenCalled();
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(1);
    await turn;
    expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Codex turn was interrupted." }));
  });

  it("ignores answered question items repeated in later turns while accepting distinct new questions", async () => {
    const requestUserInput = vi.fn(async () => ({ question_1: "First" }));
    const { start, notify, complete, methods } = await createSession({ requestUserInput });
    const finished = vi.fn();
    const turn = start().then(finished);
    void turn.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    notify("item/completed", { threadId: "thread", item: asyncQuestionItem });
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(requestUserInput).toHaveBeenCalledOnce();
    const nextQuestion = { ...asyncQuestionItem, id: "next-question", questions: [{ title: "Anything else?", options: ["First", "Second"] }] };
    notify("item/completed", { threadId: "thread", item: asyncQuestionItem });
    notify("item/completed", { threadId: "thread", item: nextQuestion });
    notify("turn/completed", { threadId: "thread", turn: { id: "turn-2", status: "completed", items: [asyncQuestionItem, nextQuestion] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestUserInput).toHaveBeenCalledTimes(2);
    expect(requestUserInput).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: "next-question" }));
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(3);
    notify("item/completed", { threadId: "thread", item: { type: "agentMessage", id: "result", phase: "final_answer", text: "Done" } });
    notify("item/completed", { threadId: "thread", item: asyncQuestionItem });
    notify("item/completed", { threadId: "thread", item: nextQuestion });
    notify("turn/completed", { threadId: "thread", turn: { id: "turn-3", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestUserInput).toHaveBeenCalledTimes(2);
    await turn;
    expect(finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summary: "Done" }));
  });

  it.each([false, true])("ignores an earlier turn while starting, and accepts a new completion before its start response: %s", async (completeBeforeResponse) => {
    const { start, complete, notify, stdout, requests } = await createSession({ holdContinuationStart: true });
    const first = start();
    await vi.advanceTimersByTimeAsync(0);
    complete();
    await first;
    const finished = vi.fn();
    const second = start().then(finished);
    void second.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    complete(); // A duplicate for the previous turn, while turnId is still unknown.
    notify("item/completed", { threadId: "thread", item: { type: "agentMessage", id: "new-result", phase: "final_answer", text: "New turn result" } });
    const completeSecond = () => notify("turn/completed", { threadId: "thread", turn: { id: "turn-2", status: "completed" } });
    if (completeBeforeResponse) completeSecond();
    const startRequest = requests.filter((request) => request.method === "turn/start").at(-1);
    stdout.write(`${JSON.stringify({ id: startRequest?.id, result: { turn: { id: "turn-2" } } })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    if (!completeBeforeResponse) {
      expect(finished).not.toHaveBeenCalled();
      completeSecond();
    }
    await second;
    expect(finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summary: "New turn result" }));
  });

  it("keeps the synchronous requestUserInput RPC working without starting another turn", async () => {
    const requestUserInput = vi.fn(async () => ({ format: "Markdown" }));
    const { start, stdout, child, complete, methods } = await createSession({ requestUserInput });
    const outgoing = vi.fn();
    child.stdin.on("data", (chunk) => outgoing(JSON.parse(String(chunk))));
    const turn = start();
    await vi.advanceTimersByTimeAsync(0);
    stdout.write(`${JSON.stringify({ id: 10, method: "item/tool/requestUserInput", params: { questions: [{
      id: "format", header: "Format", question: "Which format?", options: [{ label: "Markdown", description: "Repository-ready" }],
    }] } })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(requestUserInput).toHaveBeenCalledWith(expect.objectContaining({ questions: [expect.objectContaining({
      id: "format", options: [{ label: "Markdown", description: "Repository-ready" }],
    })] }));
    expect(outgoing).toHaveBeenCalledWith({ id: 10, result: { answers: { format: { answers: ["Markdown"] } } } });
    complete();
    await turn;
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(1);
  });

  it.each([false, true])("waits for four selectable answers and continues the same thread (snapshot only: %s)", async (snapshotOnly) => {
    let answer!: (value: RunUserInputAnswers) => void;
    const requestUserInput = vi.fn(() => new Promise<RunUserInputAnswers>((resolve) => { answer = resolve; }));
    const { start, notify, methods, requests } = await createSession({ requestUserInput });
    const finished = vi.fn();
    const turn = start().then(finished);
    await vi.advanceTimersByTimeAsync(0);
    if (!snapshotOnly) {
      notify("item/started", { threadId: "thread", item: asyncQuestionItem });
      notify("item/completed", { threadId: "thread", item: asyncQuestionItem });
    }
    notify("turn/completed", { threadId: "thread", turn: { id: "turn", status: "completed", items: [asyncQuestionItem] } });
    await vi.advanceTimersByTimeAsync(90 * MINUTE);
    expect(finished).not.toHaveBeenCalled();
    expect(methods).not.toContain("thread/read");
    expect(requestUserInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestId: "async-questions", questions: asyncQuestionItem.questions.map((question, index) => ({
        id: `question_${index + 1}`, header: `Question ${index + 1}`, question: question.title,
        options: question.options.map((label) => ({ label })), multiSelect: false, allowCustomAnswer: true,
      })),
    }));
    answer({ question_1: "First", question_2: "Second", question_3: "Third", question_4: "Custom answer" });
    await vi.advanceTimersByTimeAsync(0);
    const starts = requests.filter((request) => request.method === "turn/start");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.params).toMatchObject({ threadId: "thread", model: "gpt-5", input: [expect.objectContaining({
      type: "text", text: expect.stringContaining('"question":"Format?","answer":"First"'),
    })] });
    expect(JSON.stringify(starts[1])).toContain("Custom answer");
    notify("turn/completed", { threadId: "thread", turn: { id: "turn", status: "completed", items: [asyncQuestionItem] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).not.toHaveBeenCalled();
    notify("item/completed", { threadId: "thread", item: { type: "agentMessage", id: "result", phase: "final_answer", text: "Used your choices." } });
    notify("turn/completed", { threadId: "thread", turn: { id: "turn-2", status: "completed" } });
    await turn;
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({ summary: "Used your choices." }));
    expect(requestUserInput).toHaveBeenCalledOnce();
  });

  it.each(["cancel", "disconnect", "stop"])("rejects a waiting async question on %s without continuing", async (action) => {
    let answer!: (value: RunUserInputAnswers) => void;
    const requestUserInput = vi.fn(() => new Promise<RunUserInputAnswers>((resolve) => { answer = resolve; }));
    const { start, notify, complete, controller, child, session, methods } = await createSession({ requestUserInput });
    const result = expect(start()).rejects.toThrow(/abort|exited early|stopped/i);
    await vi.advanceTimersByTimeAsync(0);
    notify("item/completed", { threadId: "thread", item: asyncQuestionItem });
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(requestUserInput).toHaveBeenCalledOnce();
    if (action === "cancel") controller.abort();
    else if (action === "stop") void session.stop();
    else child.emit("exit", 1, null);
    await result;
    answer({ question_1: "Late answer" });
    await vi.advanceTimersByTimeAsync(0);
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not treat a subagent's asynchronous questions as the parent's", async () => {
    const requestUserInput = vi.fn();
    const { start, notify, complete } = await createSession({ requestUserInput });
    const turn = start();
    await vi.advanceTimersByTimeAsync(0);
    notify("item/completed", { threadId: "child", item: asyncQuestionItem });
    notify("turn/completed", { threadId: "child", turn: { status: "completed", items: [asyncQuestionItem] } });
    complete();
    await turn;
    expect(requestUserInput).not.toHaveBeenCalled();
  });
});

describe("Codex turn lifecycle", () => {
  it.each([
    { code: -32601, message: "Method not found" },
    { code: -32602, message: "Invalid parameters" },
  ])("keeps a turn alive when the optional probe returns an RPC error: $code", async (error) => {
    const { start, complete, methods } = await createSession({ readResponse: { error } });
    const turn = start();
    await vi.advanceTimersByTimeAsync(41 * MINUTE);
    expect(methods.filter((method) => method === "thread/read")).toHaveLength(2);
    complete();
    await expect(turn).resolves.toBeDefined();
  });

  it.each(["completed", "failed", "interrupted"])("recovers a missed %s notification from the active turn", async (status) => {
    const { start } = await createSession({ readResponse: { result: { thread: { turns: [{ id: "turn", status }] } } } });
    const result = status === "completed" ? expect(start()).resolves.toBeDefined() : expect(start()).rejects.toThrow(/failed|interrupted/);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores terminal state for an older turn", async () => {
    const { start, complete } = await createSession({ readResponse: { result: { thread: { turns: [{ id: "old-turn", status: "failed" }, { id: "turn", status: "inProgress" }] } } } });
    const turn = start();
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    complete();
    await expect(turn).resolves.toBeDefined();
  });

  it("keeps active turns running past twenty minutes and clears monitoring on completion", async () => {
    const { start, notify, complete, methods } = await createSession();
    const turn = start();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(19 * MINUTE);
      notify("item/agentMessage/delta", { threadId: "thread", itemId: "message", delta: "Working" });
    }
    expect(methods).not.toContain("thread/read");
    complete();
    await expect(turn).resolves.toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows long silent work when the app-server responds to a bounded health check", async () => {
    const { start, complete, methods } = await createSession();
    const turn = start();
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    expect(methods.filter((method) => method === "thread/read")).toHaveLength(3);
    complete();
    await expect(turn).resolves.toBeDefined();
  });

  it("pauses idle checks while waiting for the user and resumes after their answer", async () => {
    let answer!: (value: RunUserInputAnswers) => void;
    const requestUserInput = vi.fn(() => new Promise<RunUserInputAnswers>((resolve) => { answer = resolve; }));
    const { start, stdout, methods, complete } = await createSession({ requestUserInput });
    const turn = start();
    stdout.write(`${JSON.stringify({ id: "approval", method: "item/fileChange/requestApproval", params: {} })}\n`);
    await vi.advanceTimersByTimeAsync(90 * MINUTE);
    expect(requestUserInput).toHaveBeenCalledOnce();
    expect(methods).not.toContain("thread/read");
    answer({ approval: "Allow once" });
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    expect(methods).toContain("thread/read");
    complete();
    await turn;
  });

  it("fails a silent unresponsive app-server after the health request deadline", async () => {
    const { start } = await createSession({ hang: "thread/read" });
    const result = expect(start()).rejects.toThrow(/stopped responding.*thread\/read/);
    await vi.advanceTimersByTimeAsync(20 * MINUTE + 20_000);
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["exit", "output", "error"])("rejects promptly on transport failure: %s", async (kind) => {
    const { start, child, stdout } = await createSession({ hang: "turn/start" });
    const result = expect(start()).rejects.toThrow(/exited early|output disconnected|broken pipe/);
    if (kind === "exit") child.emit("exit", 1, null);
    else if (kind === "error") child.emit("error", new Error("broken pipe"));
    else stdout.end();
    await vi.advanceTimersByTimeAsync(0);
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up turn monitoring when turn/start fails", async () => {
    const { start } = await createSession({ failStart: true });
    await expect(start()).rejects.toThrow("Cannot start turn");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not start a turn with an already cancelled signal", async () => {
    const { start, controller, methods } = await createSession();
    controller.abort();
    await expect(start()).rejects.toThrow("Run cancelled");
    expect(methods).not.toContain("turn/start");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a turn while it is waiting for a user answer", async () => {
    const { start, controller, stdout, methods } = await createSession({ requestUserInput: () => new Promise(() => {}) });
    const result = expect(start()).rejects.toThrow("Run cancelled");
    await vi.advanceTimersByTimeAsync(0);
    stdout.write(`${JSON.stringify({ id: 9, method: "item/fileChange/requestApproval", params: {} })}\n`);
    controller.abort();
    await result;
    expect(methods).toContain("turn/interrupt");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a stalled graceful interruption before closing the session", async () => {
    const { start, controller, session } = await createSession({ hang: "turn/interrupt" });
    const stop = vi.spyOn(session, "stop");
    const result = expect(start()).rejects.toThrow("Run cancelled");
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(stop).toHaveBeenCalledOnce();
  });
});
