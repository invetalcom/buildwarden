/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ChatStepRecord, RunDetail, RunStepRecord } from "@buildwarden/shared";
import { ActivityTimeline } from "./ActivityTimeline";
import { MobileChatStep } from "./ChatTranscriptStep";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
});

const step = (id: string, eventType: RunStepRecord["eventType"], metadata: Record<string, unknown>, content = ""): RunStepRecord => ({
  id, runId: "run", eventType, title: id, content, metadataJson: JSON.stringify(metadata), createdAt: "2026-12-01T10:00:00Z",
} as RunStepRecord);

/** A message, then a shell command, per turn: each pair is two timeline entries. */
const turn = (index: number): RunStepRecord[] => [
  step(`message-${String(index)}`, "output", {}, `Message ${String(index)}`),
  step(`call-${String(index)}`, "tool-call", { callId: String(index), toolName: "run_shell", command: `echo ${String(index)}` }),
  step(`result-${String(index)}`, "tool-result", { callId: String(index), toolName: "run_shell", command: `echo ${String(index)}`, ok: true }, `output ${String(index)}`),
];

const detail = (turns: number): RunDetail => ({
  run: { id: "run", status: "running", summary: null },
  steps: Array.from({ length: turns }, (_, index) => turn(index)).flat(),
} as unknown as RunDetail);

it("keeps an opened row open while new steps slide the visible page", async () => {
  // 30 turns fill the 60-entry page exactly; the next turn pushes the oldest entries out.
  await act(() => root.render(<ActivityTimeline detail={detail(30)} />));
  const toggle = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent.includes("echo 5"));
  expect(toggle).toBeTruthy();
  await act(() => toggle!.click());
  expect(container.textContent).toContain("output 5");

  await act(() => root.render(<ActivityTimeline detail={detail(31)} />));
  // With positional keys, the open state would move to the row that took this position.
  expect(container.textContent).toContain("output 5");
  expect(container.textContent).not.toContain("output 6");
});

it("renders a reasoning body only once it is opened", async () => {
  const reasoning: ChatStepRecord = {
    id: "reasoning", chatId: "chat", eventType: "output", title: "Reasoning", content: "Hidden chain",
    metadataJson: JSON.stringify({ assistantKind: "reasoning" }), createdAt: "2026-12-01T10:00:00Z",
  };
  await act(() => root.render(<MobileChatStep step={reasoning} />));
  const details = container.querySelector("details")!;
  expect(container.textContent).not.toContain("Hidden chain");
  details.open = true;
  await act(() => details.dispatchEvent(new Event("toggle")));
  expect(container.textContent).toContain("Hidden chain");
});
