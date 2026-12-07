/** @vitest-environment happy-dom */

import type { ChatDetail, ChatStepRecord } from "@buildwarden/shared";
import type { BuildWardenClient } from "@buildwarden/renderer";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useChatDetail } from "./use-chat-detail";

type EarlierHistory = Awaited<ReturnType<BuildWardenClient["getEarlierChatHistory"]>>;

const deferred = <Value,>() => {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((next, fail) => { resolve = next; reject = fail; });
  return { promise, resolve, reject };
};

const page = { beforeCursor: "cursor-1", hasMore: true, snapshotRevision: "r1" };
const step = (chatId: string, id: string) => ({ id, chatId, eventType: "output", title: "Agent", content: id, metadataJson: "{}", createdAt: "2026-11-29T10:00:00.000Z" }) as ChatStepRecord;
const chatDetail = (chatId: string) => ({ chat: { id: chatId }, steps: [step(chatId, `${chatId}-step`)], historyPage: page }) as unknown as ChatDetail;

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

describe("useChatDetail", () => {
  it.each(["stale", "merge", "error"] as const)("drops an old chat's earlier history (%s) after navigation", async (outcome) => {
    const pending = deferred<EarlierHistory>();
    const client = {
      getChatDetail: vi.fn(async (id: string) => chatDetail(id)),
      getEarlierChatHistory: vi.fn(() => pending.promise),
      onChatEvent: vi.fn(() => vi.fn()),
    } as unknown as BuildWardenClient;
    let loadEarlierHistory!: () => Promise<void>;
    const Harness = ({ id }: { id: string }) => {
      const state = useChatDetail(client, id);
      loadEarlierHistory = state.loadEarlierHistory;
      return <output>{state.detail?.chat.id}:{state.detail?.steps.map(({ id: stepId }) => stepId).join(",")}:{String(state.historyLoading)}:{state.error ?? ""}</output>;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root?.render(<Harness id="a" />));
    let request!: Promise<void>;
    await act(async () => { request = loadEarlierHistory(); });
    await act(async () => root?.render(<Harness id="b" />));
    expect(container.textContent).toBe("b:b-step:false:");

    await act(async () => {
      if (outcome === "error") pending.reject(new Error("old request failed"));
      else pending.resolve({ stale: outcome === "stale", steps: [step("a", "a-old")], page: { ...page, hasMore: false } } as EarlierHistory);
      await request;
    });

    expect(container.textContent).toBe("b:b-step:false:");
    expect(vi.mocked(client.getChatDetail).mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it("transitions a running chat to completed on a terminal step event even when event.chat is omitted", async () => {
    let status: "running" | "completed" = "running";
    let emitChat!: (event: unknown) => void;
    const client = {
      getChatDetail: vi.fn(async (id: string) => ({
        chat: { id, status },
        steps: [step(id, `${id}-step`)],
        historyPage: page,
      }) as unknown as ChatDetail),
      getEarlierChatHistory: vi.fn(),
      onChatEvent: vi.fn((listener: (event: unknown) => void) => {
        emitChat = listener;
        return vi.fn();
      }),
    } as unknown as BuildWardenClient;
    const Harness = () => {
      const state = useChatDetail(client, "chat-1");
      return <output>{state.detail?.chat.status ?? "none"}</output>;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    expect(container.textContent).toBe("running");

    status = "completed";
    await act(async () => {
      emitChat({
        runId: "chat-1",
        chatId: "chat-1",
        type: "status",
        title: "Chat completed",
        content: "",
        createdAt: "2026-11-29T10:00:05.000Z",
        step: {
          id: "done-step",
          chatId: "chat-1",
          eventType: "status",
          title: "Chat completed",
          content: "Chat completed successfully.",
          metadataJson: "{}",
          createdAt: "2026-11-29T10:00:05.000Z",
        },
      });
    });

    expect(container.textContent).toBe("completed");
    expect(vi.mocked(client.getChatDetail)).toHaveBeenCalledTimes(2);
  });

  it("reloads an open chat when the live stream reconnects while the page stays visible", async () => {
    let status: "running" | "completed" = "running";
    let steps = [step("chat-1", "initial-step")];
    let emitReconnected!: () => void;
    const client = {
      getChatDetail: vi.fn(async (id: string) => ({
        chat: { id, status },
        steps,
        historyPage: page,
      }) as unknown as ChatDetail),
      getEarlierChatHistory: vi.fn(),
      onChatEvent: vi.fn(() => vi.fn()),
      onLiveStreamReconnected: vi.fn((listener: () => void) => {
        emitReconnected = listener;
        return vi.fn();
      }),
    } as unknown as BuildWardenClient;
    const Harness = () => {
      const state = useChatDetail(client, "chat-1");
      return <output>{state.detail?.chat.status}:{state.detail?.steps.map((entry) => entry.id).join(",")}</output>;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    expect(container.textContent).toBe("running:initial-step");

    // Chat finishes during a silent WebSocket drop while the tab stays visible.
    status = "completed";
    steps = [step("chat-1", "initial-step"), step("chat-1", "final-step")];
    await act(async () => {
      emitReconnected();
    });

    expect(container.textContent).toBe("completed:initial-step,final-step");
    expect(vi.mocked(client.getChatDetail)).toHaveBeenCalledTimes(2);
  });
});
