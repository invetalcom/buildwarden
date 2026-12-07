import type { AppSnapshot, ChatDetail, ChatEvent, ChatRecord, RunDetail, RunEvent, RunRecord, RunStepRecord } from "@buildwarden/shared";
import { describe, expect, it } from "vitest";
import {
  applyLiveChatEventToDetail,
  applyLiveChatToSnapshot,
  applyLiveRunEventToDetail,
  applyLiveRunToSnapshot,
  beginLiveRunEventCapture,
  chatEventNeedsDetailRefresh,
  clearLiveRunEventCapture,
  endLiveRunEventCapture,
  isTerminalChatEvent,
  mergeOrderedRecords,
  mergeRefreshedHistoryPage,
  recordLiveRunEvent,
  replayLiveRunEventsSince,
  runEventNeedsDetailRefresh,
  type RecordedRunEvents,
} from "./live-state";

const run = {
  id: "run-1",
  projectId: "project-1",
  kind: "standard",
  status: "running",
  listVisibility: "default",
  createdAt: "2026-08-28T10:00:00.000Z",
} as RunRecord;

const snapshot = {
  projects: [{
    project: { id: "project-1" },
    runs: [{ ...run, status: "queued" }],
    forLaterRuns: [],
    orchestratedRuns: [],
    activeRuns: [],
    recentRuns: [],
    tasks: [],
    insights: [],
    labThreads: [],
    loops: [],
  }],
  providerAccounts: [],
  models: [],
  selectedProjectId: null,
  selectedRunId: null,
  selectedChatId: null,
  settings: {},
  bookmarks: [],
  chatBookmarks: [],
  chats: [],
} as unknown as AppSnapshot;

describe("live remote state", () => {
  it("keeps the first record when merged pages contain the same id", () => {
    const fresh = { id: "step-1", createdAt: run.createdAt, content: "fresh" };
    const cached = { ...fresh, content: "cached" };

    expect(mergeOrderedRecords([fresh], [cached])).toEqual([fresh]);
  });

  it("drops discarded turns when refreshed history is complete and keeps only valid earlier prefixes when paginated", () => {
    const step = (id: string) => ({ id });
    const completePage = { beforeCursor: null, hasMore: false, snapshotRevision: "complete" };

    // Short or expanded run rewound to a complete history: authoritative fresh steps win.
    const rewoundComplete = mergeRefreshedHistoryPage(
      { steps: [step("t1"), step("t2"), step("t3")], historyPage: completePage },
      { steps: [step("t1")], historyPage: completePage },
    );
    expect(rewoundComplete).toEqual({ steps: [step("t1")], historyPage: completePage });

    // Expanded long run refreshed with new turns on a paginated tail: preserves expanded prefix.
    const expandedGrowth = mergeRefreshedHistoryPage(
      { steps: [step("t1"), step("t2"), step("t3"), step("t4"), step("t5")], historyPage: completePage },
      { steps: [step("t4"), step("t5"), step("t6")], historyPage: { beforeCursor: "c-t4", hasMore: true, snapshotRevision: "r1" } },
    );
    expect(expandedGrowth).toEqual({
      steps: [step("t1"), step("t2"), step("t3"), step("t4"), step("t5"), step("t6")],
      historyPage: completePage,
    });

    // Expanded long run rewound during disconnect (still paginated): keeps valid earlier prefix and drops rewound tail t6.
    const expandedRewind = mergeRefreshedHistoryPage(
      { steps: [step("t1"), step("t2"), step("t3"), step("t4"), step("t5"), step("t6")], historyPage: completePage },
      { steps: [step("t3"), step("t4"), step("t5")], historyPage: { beforeCursor: "c-t3", hasMore: true, snapshotRevision: "r2" } },
    );
    expect(expandedRewind).toEqual({
      steps: [step("t1"), step("t2"), step("t3"), step("t4"), step("t5")],
      historyPage: completePage,
    });

    // Disjoint refreshed tail (e.g. rewritten past the cached anchor): uses authoritative fresh page.
    const freshPage = { beforeCursor: "c-n3", hasMore: true, snapshotRevision: "r3" };
    const rewritten = mergeRefreshedHistoryPage(
      { steps: [step("t1"), step("t2"), step("t3")], historyPage: completePage },
      { steps: [step("n3"), step("n4")], historyPage: freshPage },
    );
    expect(rewritten).toEqual({ steps: [step("n3"), step("n4")], historyPage: freshPage });
  });

  it("replays live run events received while getRunDetail is in flight without keeping stale buffers", () => {
    const store: Record<string, RecordedRunEvents> = {};
    const step1: RunStepRecord = {
      id: "step-1", runId: run.id, eventType: "output", title: "Agent output", content: "first",
      metadataJson: "{}", createdAt: "2026-08-28T10:00:01.000Z",
    };
    const step2: RunStepRecord = {
      id: "step-2", runId: run.id, eventType: "output", title: "Agent output", content: "second",
      metadataJson: "{}", createdAt: "2026-08-28T10:00:02.000Z",
    };
    const completePage = { beforeCursor: null, hasMore: false, snapshotRevision: "complete" };

    // Events arriving when no load is active are not buffered.
    recordLiveRunEvent(store, {
      runId: run.id, type: "output", title: "Agent output", content: "ignored",
      createdAt: step1.createdAt, step: step1,
    });
    expect(store[run.id]).toBeUndefined();

    const startRevision = beginLiveRunEventCapture(store, run.id);
    // A new step arrives while getRunDetail is in flight.
    recordLiveRunEvent(store, {
      runId: run.id, type: "output", title: "Agent output", content: step2.content,
      createdAt: step2.createdAt, step: step2,
    });
    // The older getRunDetail response returns complete history without step2.
    const olderResponse = { run, steps: [step1], notes: [], diff: "", historyPage: completePage } as RunDetail;
    const replayed = replayLiveRunEventsSince(olderResponse, store, run.id, startRevision);
    const merged = mergeRefreshedHistoryPage({ steps: [step1, step2], historyPage: completePage }, replayed);
    expect(merged.steps.map((entry) => entry.id)).toEqual(["step-1", "step-2"]);

    // Clearing (e.g. on rewind) drops buffered events, and ending all captures empties the buffer.
    clearLiveRunEventCapture(store, run.id);
    expect(store[run.id]?.events).toEqual([]);
    endLiveRunEventCapture(store, run.id);
    expect(store[run.id]?.activeLoads).toBe(0);
  });

  it("preserves complete tool output and hydrated attachments when replaying shortened remote events for the same step", () => {
    const store: Record<string, RecordedRunEvents> = {};
    const fullToolOutput = "x".repeat(4_000);
    const truncatedToolOutput = `${"x".repeat(1_900)}\n\n… live preview truncated; full content is available after refresh.`;
    const fullToolStep: RunStepRecord = {
      id: "tool-1",
      runId: run.id,
      eventType: "tool-result",
      title: "Shell output",
      content: fullToolOutput,
      metadataJson: JSON.stringify({
        toolName: "run_shell",
        command: "pnpm test",
        attachments: [{ fileName: "shot.png", mimeType: "image/png", blobId: "a".repeat(64), byteLength: 512 }],
      }),
      createdAt: "2026-08-28T10:00:01.000Z",
    };
    const streamingOutputStep: RunStepRecord = {
      id: "out-1",
      runId: run.id,
      eventType: "output",
      title: "Agent output",
      content: "Hello",
      metadataJson: "{}",
      createdAt: "2026-08-28T10:00:02.000Z",
    };

    const startRevision = beginLiveRunEventCapture(store, run.id);
    // Remote live event for tool-1 arrives truncated and with attachments stripped.
    recordLiveRunEvent(store, {
      runId: run.id,
      type: "tool-result",
      title: "Shell output",
      content: "",
      createdAt: fullToolStep.createdAt,
      step: {
        ...fullToolStep,
        content: truncatedToolOutput,
        metadataJson: JSON.stringify({ toolName: "run_shell", command: "pnpm test", attachmentNames: ["shot.png"] }),
      },
    });
    // Meanwhile a newer non-truncated streaming update arrives for out-1.
    recordLiveRunEvent(store, {
      runId: run.id,
      type: "output",
      title: "Agent output",
      content: "Hello, world!",
      createdAt: streamingOutputStep.createdAt,
      step: { ...streamingOutputStep, content: "Hello, world!" },
    });

    const response = { run, steps: [fullToolStep, streamingOutputStep], notes: [], diff: "" } as RunDetail;
    const replayed = replayLiveRunEventsSince(response, store, run.id, startRevision);

    const replayedTool = replayed.steps.find((entry) => entry.id === "tool-1")!;
    expect(replayedTool.content).toBe(fullToolOutput);
    expect(JSON.parse(replayedTool.metadataJson)).toMatchObject({
      toolName: "run_shell",
      attachments: [{ fileName: "shot.png", mimeType: "image/png", blobId: "a".repeat(64), byteLength: 512 }],
    });
    expect(replayed.steps.find((entry) => entry.id === "out-1")?.content).toBe("Hello, world!");
    endLiveRunEventCapture(store, run.id);
  });

  it("drops stale metadata flags like shellStreaming when a command finishes during getRunDetail", () => {
    const store: Record<string, RecordedRunEvents> = {};
    const streamingProgressStep: RunStepRecord = {
      id: "shell-1",
      runId: run.id,
      eventType: "tool-progress",
      title: "Shell command",
      content: "running...",
      metadataJson: JSON.stringify({
        toolName: "run_shell",
        command: "pnpm test",
        shellStreaming: true,
        attachments: [{ fileName: "log.txt", mimeType: "text/plain", blobId: "b".repeat(64), byteLength: 64 }],
      }),
      createdAt: "2026-08-28T10:00:01.000Z",
    };

    const startRevision = beginLiveRunEventCapture(store, run.id);
    // The final tool-result omits `shellStreaming` to mark the command as finished.
    recordLiveRunEvent(store, {
      runId: run.id,
      type: "tool-result",
      title: "Shell command",
      content: "running...\ndone",
      createdAt: streamingProgressStep.createdAt,
      step: {
        ...streamingProgressStep,
        eventType: "tool-result",
        content: "running...\ndone",
        metadataJson: JSON.stringify({ toolName: "run_shell", command: "pnpm test", exitCode: 0, attachmentNames: ["log.txt"] }),
      },
    });

    const response = { run, steps: [streamingProgressStep], notes: [], diff: "" } as RunDetail;
    const replayed = replayLiveRunEventsSince(response, store, run.id, startRevision);
    const mergedStep = replayed.steps[0]!;
    const mergedMeta = JSON.parse(mergedStep.metadataJson) as Record<string, unknown>;

    expect(mergedStep.eventType).toBe("tool-result");
    expect(mergedStep.content).toBe("running...\ndone");
    expect(mergedMeta.shellStreaming).toBeUndefined();
    expect(mergedMeta.exitCode).toBe(0);
    expect(mergedMeta.attachments).toEqual([{ fileName: "log.txt", mimeType: "text/plain", blobId: "b".repeat(64), byteLength: 64 }]);
    endLiveRunEventCapture(store, run.id);
  });

  it("applies shorter non-truncated final replacements instead of retaining longer progress text", () => {
    const store: Record<string, RecordedRunEvents> = {};
    const verboseProgress: RunStepRecord = {
      id: "acp-tool-1",
      runId: run.id,
      eventType: "tool-progress",
      title: "Tool: search",
      content: "Scanning repository files with verbose intermediate progress output that is quite long...",
      metadataJson: JSON.stringify({ provider: "acp", toolName: "search", callId: "1" }),
      createdAt: "2026-08-28T10:00:01.000Z",
    };

    const startRevision = beginLiveRunEventCapture(store, run.id);
    const shortFinalMessage = "Tool cancelled when the ACP turn stopped.";
    recordLiveRunEvent(store, {
      runId: run.id,
      type: "tool-result",
      title: "Tool: search",
      content: shortFinalMessage,
      createdAt: verboseProgress.createdAt,
      step: {
        ...verboseProgress,
        eventType: "tool-result",
        content: shortFinalMessage,
        metadataJson: JSON.stringify({ provider: "acp", toolName: "search", callId: "1", ok: false, endedReason: "cancelled" }),
      },
    });

    const response = { run, steps: [verboseProgress], notes: [], diff: "" } as RunDetail;
    const replayed = replayLiveRunEventsSince(response, store, run.id, startRevision);
    expect(replayed.steps[0]?.eventType).toBe("tool-result");
    expect(replayed.steps[0]?.content).toBe(shortFinalMessage);
    endLiveRunEventCapture(store, run.id);
  });

  it("keeps a newer truncated preview when it contains more usable content than the older response", () => {
    const store: Record<string, RecordedRunEvents> = {};
    const sparseProgress: RunStepRecord = {
      id: "tool-2",
      runId: run.id,
      eventType: "tool-progress",
      title: "Shell output",
      content: "running...",
      metadataJson: JSON.stringify({ toolName: "run_shell", shellStreaming: true }),
      createdAt: "2026-08-28T10:00:01.000Z",
    };
    const newerTruncatedPreview = `${"y".repeat(1_900)}\n\n… live preview truncated; full content is available after refresh.`;

    const startRevision = beginLiveRunEventCapture(store, run.id);
    recordLiveRunEvent(store, {
      runId: run.id,
      type: "tool-result",
      title: "Shell output",
      content: "",
      createdAt: sparseProgress.createdAt,
      step: {
        ...sparseProgress,
        eventType: "tool-result",
        content: newerTruncatedPreview,
        metadataJson: JSON.stringify({ toolName: "run_shell", exitCode: 0 }),
      },
    });

    const response = { run, steps: [sparseProgress], notes: [], diff: "" } as RunDetail;
    const replayed = replayLiveRunEventsSince(response, store, run.id, startRevision);
    expect(replayed.steps[0]?.content).toBe(newerTruncatedPreview);
    endLiveRunEventCapture(store, run.id);
  });

  it("patches every derived run list from one authoritative row", () => {
    const next = applyLiveRunToSnapshot(snapshot, run).projects[0]!;
    expect(next.runs[0]).toBe(run);
    expect(next.activeRuns).toEqual([run]);
    expect(next.recentRuns).toEqual([run]);
  });

  it("prepends a newly observed standard run to the matching project", () => {
    const newRun = {
      ...run,
      id: "run-2",
      createdAt: "2026-08-28T10:01:00.000Z",
    };
    const next = applyLiveRunToSnapshot(snapshot, newRun).projects[0]!;
    expect(next.runs.map(({ id }) => id)).toEqual([newRun.id, run.id]);
    expect(next.activeRuns.map(({ id }) => id)).toEqual([newRun.id, run.id]);
    expect(next.recentRuns.map(({ id }) => id)).toEqual([newRun.id, run.id]);
  });

  it("updates the implementation run of a Project Lab thread", () => {
    const implementation = { ...run, id: "run-lab", kind: "lab-implementation", status: "completed" } as RunRecord;
    const other = { thread: { id: "thread-2", implementationRunId: null }, implementationRun: null };
    const withThreads = {
      ...snapshot,
      projects: [{
        ...snapshot.projects[0]!,
        labThreads: [{ thread: { id: "thread-1", implementationRunId: implementation.id }, implementationRun: { ...implementation, status: "running" } }, other],
      }],
    } as unknown as AppSnapshot;

    const next = applyLiveRunToSnapshot(withThreads, implementation).projects[0]!;

    expect(next.labThreads[0]!.implementationRun).toBe(implementation);
    expect(next.labThreads[1]).toBe(other);
    expect(next.runs.map(({ id }) => id)).toEqual([run.id]);
  });

  it("upserts durable run steps instead of duplicating streaming replacements", () => {
    const originalStep = {
      id: "step-1", runId: run.id, eventType: "output", title: "Agent output", content: "a",
      metadataJson: "{}", createdAt: "2026-08-28T10:00:01.000Z",
    } as const;
    const replacement = { ...originalStep, content: "accumulated output" };
    const detail = { run, steps: [originalStep], notes: [], diff: "" } as RunDetail;
    const event = {
      runId: run.id, type: "output", title: "Agent output", content: replacement.content,
      createdAt: replacement.createdAt, run, step: replacement,
    } satisfies RunEvent;
    const next = applyLiveRunEventToDetail(detail, event);
    expect(next.steps).toEqual([replacement]);
    expect(next.run).toBe(run);
  });

  it("patches chat summaries and durable chat steps", () => {
    const chat = {
      id: "chat-1", runId: null, prompt: "Hello", status: "running", createdAt: run.createdAt,
    } as ChatRecord;
    const withChat = {
      ...snapshot,
      chats: [{ id: chat.id, prompt: chat.prompt, status: "queued" as const, createdAt: chat.createdAt }],
    };
    expect(applyLiveChatToSnapshot(withChat, chat).chats[0]?.status).toBe("running");

    const step = {
      id: "chat-step-1", chatId: chat.id, eventType: "output", title: "Agent output", content: "Hi",
      metadataJson: "{}", createdAt: "2026-08-28T10:00:01.000Z",
    } as const;
    const detail = { chat, steps: [] } as ChatDetail;
    const event = {
      runId: chat.id, chatId: chat.id, type: "output", title: step.title, content: step.content,
      createdAt: step.createdAt, chat, step,
    } satisfies ChatEvent;
    expect(applyLiveChatEventToDetail(detail, event).steps).toEqual([step]);
  });

  it("prepends absent standalone chats and excludes run-scoped chats", () => {
    const standaloneChat = {
      id: "chat-new", runId: null, prompt: "New chat", status: "preparing", createdAt: run.createdAt,
    } as ChatRecord;
    const withStandalone = applyLiveChatToSnapshot(snapshot, standaloneChat);
    expect(withStandalone.chats).toEqual([expect.objectContaining({ id: standaloneChat.id })]);

    const runChat = { ...standaloneChat, id: "chat-run", runId: run.id };
    expect(applyLiveChatToSnapshot(withStandalone, runChat)).toBe(withStandalone);
  });

  it("replaces the follow-up queue from queue events and keeps it for other events", () => {
    const queued = {
      id: "queued-1", runId: run.id, chatId: null, position: 1, prompt: "Next", modelId: null, mode: null,
      updatesGoal: false, attachments: [], createdAt: run.createdAt, updatedAt: run.createdAt,
    };
    const detail = { run, steps: [], queuedFollowUps: [] } as unknown as RunDetail;
    const queueEvent = {
      runId: run.id, type: "status", title: "Follow-up queue updated", content: "", createdAt: run.createdAt, run,
      metadata: { silent: true, followUpQueue: true, queuedFollowUps: [queued] },
    } satisfies RunEvent;
    const withQueue = applyLiveRunEventToDetail(detail, queueEvent);
    expect(withQueue.queuedFollowUps).toEqual([queued]);
    const statusEvent = { runId: run.id, type: "status", title: "Run started", content: "", createdAt: run.createdAt, run } satisfies RunEvent;
    expect(applyLiveRunEventToDetail(withQueue, statusEvent).queuedFollowUps).toEqual([queued]);
  });

  it("reloads run detail for validation events, which carry a step but no round data", () => {
    const step = {} as NonNullable<RunEvent["step"]>;
    const event = { type: "status", title: "Validation", step } as Pick<RunEvent, "type" | "title" | "step" | "metadata">;
    expect(runEventNeedsDetailRefresh(event)).toBe(false);
    expect(runEventNeedsDetailRefresh({ ...event, metadata: { councilRoundId: "round" } })).toBe(true);
    expect(runEventNeedsDetailRefresh({ ...event, step: undefined })).toBe(true);
    expect(runEventNeedsDetailRefresh({ ...event, type: "diff-updated" })).toBe(true);
    expect(runEventNeedsDetailRefresh({ ...event, title: "Run completed" })).toBe(true);
  });

  it("reloads chat detail on terminal step events when the host omits the chat row", () => {
    const step = {} as NonNullable<ChatEvent["step"]>;
    const chat = { id: "chat-1", status: "completed" } as ChatRecord;
    expect(isTerminalChatEvent({ type: "status", title: "Chat completed" })).toBe(true);
    expect(isTerminalChatEvent({ type: "error", title: "Chat failed" })).toBe(true);
    expect(isTerminalChatEvent({ type: "output", title: "Agent output" })).toBe(false);
    expect(chatEventNeedsDetailRefresh({ type: "output", title: "Agent output", step })).toBe(false);
    expect(chatEventNeedsDetailRefresh({ type: "status", title: "Chat completed", step })).toBe(true);
    expect(chatEventNeedsDetailRefresh({ type: "status", title: "Chat completed", step, chat })).toBe(false);
  });
});
