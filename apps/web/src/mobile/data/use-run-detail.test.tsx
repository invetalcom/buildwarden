/** @vitest-environment happy-dom */

import type { RunDetail, RunEvent, RunForgeRequestChangedPayload, RunRecord, RunStepRecord, RunWorktreeDiffResult } from "@buildwarden/shared";
import type { BuildWardenClient } from "@buildwarden/renderer";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useRunDetail } from "./use-run-detail";

const deferred = <Value,>() => {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((next) => { resolve = next; });
  return { promise, resolve };
};

const run = {
  id: "run-1",
  projectId: "project-1",
  kind: "standard",
  status: "running",
  listVisibility: "default",
  createdAt: "2026-08-29T06:00:00.000Z",
} as RunRecord;

const step = (id: string, content: string): RunStepRecord => ({
  id,
  runId: run.id,
  eventType: "output",
  title: "Agent output",
  content,
  metadataJson: "{}",
  createdAt: `2026-08-29T06:00:0${id === "step-old" ? "1" : "2"}.000Z`,
});

const detail = (steps: RunStepRecord[]): RunDetail => ({
  run,
  steps,
  notes: [],
  diff: "",
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const RunDetailHarness = ({ client }: { client: BuildWardenClient }) => {
  const { detail: current } = useRunDetail(client, run.id);
  return <output>{current?.steps.map(({ id }) => id).join(",") ?? "loading"}</output>;
};

describe("useRunDetail", () => {
  it.each([false, true])("patches PR status without reloading history, including during a pending load (%s)", async (pendingLoad) => {
    const pending = deferred<RunDetail>();
    let publish!: (event: RunForgeRequestChangedPayload) => void;
    const client = {
      getRunDetail: vi.fn(() => pendingLoad ? pending.promise : Promise.resolve(detail([step("step-old", "history")]))),
      refreshRunForgeRequest: vi.fn(() => new Promise<void>(() => undefined)),
      onRunEvent: vi.fn(() => vi.fn()),
      onRunForgeRequestChanged: vi.fn((listener: typeof publish) => { publish = listener; return vi.fn(); }),
    } as unknown as BuildWardenClient;
    const Harness = () => {
      const { detail: current } = useRunDetail(client, run.id);
      return <output>{current?.run.forgeRequest?.state ?? "none"}:{current?.steps.length ?? 0}</output>;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    const event = { runId: run.id, projectId: run.projectId, forgeRequest: { state: "merged" } } as RunForgeRequestChangedPayload;
    await act(async () => publish(event));
    if (pendingLoad) await act(async () => { pending.resolve(detail([step("step-old", "history")])); await pending.promise; });
    expect(container.textContent).toBe("merged:1");
    await act(async () => publish({ ...event, forgeRequest: null }));
    expect(container.textContent).toBe("none:1");
    expect(client.getRunDetail).toHaveBeenCalledOnce();
  });
  it("polls PR status without reloading run history every minute", async () => {
    vi.useFakeTimers();
    try {
      const client = {
        getRunDetail: vi.fn(async () => detail([])),
        refreshRunForgeRequest: vi.fn(() => new Promise<void>(() => undefined)),
        onRunEvent: vi.fn(() => vi.fn()), onRunForgeRequestChanged: vi.fn(() => vi.fn()),
      } as unknown as BuildWardenClient;
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      await act(async () => root?.render(<RunDetailHarness client={client} />));
      expect(client.getRunDetail).toHaveBeenCalledOnce();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(client.refreshRunForgeRequest).toHaveBeenCalledTimes(2);
      expect(client.getRunDetail).toHaveBeenCalledOnce();
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      expect(client.getRunDetail).toHaveBeenCalledTimes(2);
      await act(async () => root?.unmount());
      root = null;
    } finally { vi.useRealTimers(); }
  });
  it("requests an immediate PR check when switching runs, including switching back", async () => {
    const client = {
      getRunDetail: vi.fn(async (id: string) => ({ ...detail([]), run: { ...run, id } })),
      refreshRunForgeRequest: vi.fn(() => new Promise<void>(() => undefined)),
      onRunEvent: vi.fn(() => vi.fn()), onRunForgeRequestChanged: vi.fn(() => vi.fn()),
    } as unknown as BuildWardenClient;
    const Harness = ({ id }: { id: string }) => { useRunDetail(client, id); return null; };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Harness id="a" />));
    await act(async () => root?.render(<Harness id="a" />));
    await act(async () => root?.render(<Harness id="b" />));
    await act(async () => root?.render(<Harness id="a" />));
    expect(client.refreshRunForgeRequest).toHaveBeenCalledTimes(3);
    expect(client.refreshRunForgeRequest).toHaveBeenNthCalledWith(1, "a", { automatic: true, onOpen: true });
    expect(client.refreshRunForgeRequest).toHaveBeenNthCalledWith(2, "b", { automatic: true, onOpen: true });
    expect(client.refreshRunForgeRequest).toHaveBeenNthCalledWith(3, "a", { automatic: true, onOpen: true });
  });

  it.each(["resolve", "reject"])("ignores an old run's diff %s after navigation without loading the new diff", async (outcome) => {
    let reject!: (error: Error) => void;
    const pending = deferred<RunWorktreeDiffResult>();
    const response = Promise.race([pending.promise, new Promise<never>((_, fail) => { reject = fail; })]);
    const client = {
      getRunDetail: vi.fn(async (id: string) => ({ ...detail([]), run: { ...run, id } })),
      getRunWorktreeDiff: vi.fn(() => response),
      refreshRunForgeRequest: vi.fn(() => new Promise<void>(() => undefined)),
      onRunEvent: vi.fn(() => vi.fn()),
      onRunForgeRequestChanged: vi.fn(() => vi.fn()),
    } as unknown as BuildWardenClient;
    let loadDiff!: () => Promise<void>;
    const Harness = ({ id }: { id: string }) => {
      const state = useRunDetail(client, id);
      loadDiff = state.loadDiff;
      return <output>{JSON.stringify({ diff: state.diff, revision: state.diffRevision, loading: state.diffLoading, error: state.diffError, unavailable: state.diffUnavailable })}</output>;
    };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Harness id="run-1" />));
    let request!: Promise<void>;
    await act(async () => { request = loadDiff(); });
    expect(container.textContent).toContain('"loading":true');
    await act(async () => root?.render(<Harness id="run-2" />));
    const emptyState = JSON.stringify({ diff: "", loading: false, error: null, unavailable: false });
    expect(container.textContent).toBe(emptyState);
    await act(async () => {
      if (outcome === "resolve") pending.resolve({ diff: "old patch", diffRevision: { fingerprint: "git:old", head: "old" }, worktreeUnavailable: true });
      else reject(new Error("old request failed"));
      await request;
    });
    expect(container.textContent).toBe(emptyState);
    expect(client.getRunWorktreeDiff).toHaveBeenCalledTimes(1);
  });

  it("replays a durable step that arrives while an older detail request is in flight", async () => {
    const pendingDetail = deferred<RunDetail>();
    let publishRunEvent: ((event: RunEvent) => void) | undefined;
    const client = {
      getRunDetail: vi.fn(() => pendingDetail.promise),
      refreshRunForgeRequest: vi.fn(() => new Promise<void>(() => undefined)),
      onRunEvent: vi.fn((listener: (event: RunEvent) => void) => {
        publishRunEvent = listener;
        return vi.fn();
      }),
      onRunForgeRequestChanged: vi.fn(() => vi.fn()),
    } as unknown as BuildWardenClient;

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<RunDetailHarness client={client} />));

    const liveStep = step("step-new", "new output");
    await act(async () => publishRunEvent?.({
      runId: run.id,
      type: "output",
      title: liveStep.title,
      content: liveStep.content,
      createdAt: liveStep.createdAt,
      step: liveStep,
    }));
    await act(async () => {
      pendingDetail.resolve(detail([step("step-old", "old output")]));
      await pendingDetail.promise;
    });

    expect(container.textContent).toBe("step-old,step-new");
  });

  it.each([true, false])("drops an old run's earlier history (stale %s) after navigation", async (stale) => {
    const pending = deferred<{ stale: boolean; steps: RunStepRecord[]; page: { beforeCursor: string | null; hasMore: boolean; snapshotRevision: string } }>();
    const page = { beforeCursor: "cursor-1", hasMore: true, snapshotRevision: "r1" };
    const client = {
      getRunDetail: vi.fn(async (id: string) => ({ ...detail([{ ...step(`${id}-step`, id), runId: id }]), run: { ...run, id }, historyPage: page })),
      getEarlierRunHistory: vi.fn(() => pending.promise),
      refreshRunForgeRequest: vi.fn(() => new Promise<void>(() => undefined)),
      onRunEvent: vi.fn(() => vi.fn()),
      onRunForgeRequestChanged: vi.fn(() => vi.fn()),
    } as unknown as BuildWardenClient;
    let loadEarlierHistory!: () => Promise<void>;
    const Harness = ({ id }: { id: string }) => {
      const state = useRunDetail(client, id);
      loadEarlierHistory = state.loadEarlierHistory;
      return <output>{state.detail?.run.id}:{state.detail?.steps.map(({ id: stepId }) => stepId).join(",")}:{String(state.historyLoading)}</output>;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root?.render(<Harness id="a" />));
    let request!: Promise<void>;
    await act(async () => { request = loadEarlierHistory(); });
    await act(async () => root?.render(<Harness id="b" />));
    expect(container.textContent).toBe("b:b-step:false");

    await act(async () => {
      pending.resolve({ stale, steps: [{ ...step("a-old", "old"), runId: "a" }], page: { ...page, hasMore: false } });
      await request;
    });

    expect(container.textContent).toBe("b:b-step:false");
    expect(vi.mocked(client.getRunDetail).mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it("keeps the loaded copy of a step when an earlier history page repeats it", async () => {
    const page = { beforeCursor: "cursor-1", hasMore: true, snapshotRevision: "r1" };
    const client = {
      getRunDetail: vi.fn(async () => ({ ...detail([step("step-new", "updated live")]), historyPage: page })),
      getEarlierRunHistory: vi.fn(async () => ({ stale: false, steps: [step("step-old", "old"), step("step-new", "older copy")], page: { ...page, hasMore: false } })),
      refreshRunForgeRequest: vi.fn(() => new Promise<void>(() => undefined)),
      onRunEvent: vi.fn(() => vi.fn()),
      onRunForgeRequestChanged: vi.fn(() => vi.fn()),
    } as unknown as BuildWardenClient;
    let store!: ReturnType<typeof useRunDetail>;
    const Harness = () => {
      store = useRunDetail(client, run.id);
      return <output>{store.detail?.steps.map((s) => `${s.id}=${s.content}`).join(",") ?? ""}</output>;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    await act(async () => { await store.loadEarlierHistory(); });
    expect(container.textContent).toBe("step-old=old,step-new=updated live");
  });

  it("clears an earlier-history error when a later history load succeeds without clearing a detail load error", async () => {
    const page1 = { beforeCursor: "cursor-1", hasMore: true, snapshotRevision: "r1" };
    const page2 = { beforeCursor: "cursor-2", hasMore: true, snapshotRevision: "r1" };
    let failDetail = false;
    let historyCall = 0;
    const client = {
      getRunDetail: vi.fn(async () => {
        if (failDetail) throw new Error("detail refresh failed");
        return { ...detail([{ ...step("step-new", "new"), createdAt: "2026-10-18T10:00:03.000Z" }]), historyPage: page1 };
      }),
      getEarlierRunHistory: vi.fn(async () => {
        historyCall += 1;
        if (historyCall === 1) throw new Error("earlier history failed");
        if (historyCall === 2) return { stale: false, steps: [{ ...step("step-mid", "mid"), createdAt: "2026-10-18T10:00:02.000Z" }], page: page2 };
        if (historyCall === 3) throw new Error("second history failed");
        return { stale: false, steps: [{ ...step("step-old", "old"), createdAt: "2026-10-18T10:00:01.000Z" }], page: { ...page2, hasMore: false } };
      }),
      refreshRunForgeRequest: vi.fn(() => new Promise<void>(() => undefined)),
      onRunEvent: vi.fn(() => vi.fn()),
      onRunForgeRequestChanged: vi.fn(() => vi.fn()),
    } as unknown as BuildWardenClient;
    let store!: ReturnType<typeof useRunDetail>;
    const Harness = () => {
      store = useRunDetail(client, "run-1");
      return <output>{store.detail?.steps.map((s) => s.id).join(",") ?? ""}|{store.error ?? ""}</output>;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    expect(container.textContent).toBe("step-new|");

    // First earlier-history request fails and sets the history error.
    await act(async () => { await store.loadEarlierHistory(); });
    expect(container.textContent).toBe("step-new|earlier history failed");

    // Retrying earlier history succeeds and clears the earlier-history error.
    await act(async () => { await store.loadEarlierHistory(); });
    expect(container.textContent).toBe("step-mid,step-new|");

    // A full detail reload failure is NOT replaced by a history failure nor cleared when a history retry succeeds.
    failDetail = true;
    await act(async () => { await store.reload(); });
    expect(container.textContent).toBe("step-mid,step-new|detail refresh failed");

    await act(async () => { await store.loadEarlierHistory(); });
    expect(container.textContent).toBe("step-mid,step-new|detail refresh failed");

    await act(async () => { await store.loadEarlierHistory(); });
    expect(container.textContent).toBe("step-old,step-mid,step-new|detail refresh failed");
  });
});
