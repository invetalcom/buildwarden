/** @vitest-environment happy-dom */

import type { DesktopApi } from "@buildwarden/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { useShellApprovalQueue } from "./use-shell-approval-queue";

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

it("sends one decision per request and marks only that request as submitting", async () => {
  let finish: () => void = () => undefined;
  const respondToShellApproval = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const buildwarden = { respondToShellApproval } as unknown as DesktopApi;
  let queue: ReturnType<typeof useShellApprovalQueue> | null = null;
  const Harness = () => {
    queue = useShellApprovalQueue({ buildwarden, loadRunDetailForRun: async () => undefined, loadSnapshot: async () => undefined, selectedRunId: null, setError: vi.fn() });
    return null;
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<Harness />));
  const request = { runId: "run-1", requestId: "r1", command: "rm -rf build", requestedAt: Date.now() };
  await act(async () => {
    queue!.enqueue(request);
    queue!.enqueue({ ...request, requestId: "r2" });
  });

  let first: Promise<void> | undefined;
  await act(async () => {
    first = queue!.submitDecision(request, "allow-once");
    // A second click, or the auto-deny timer, while the first decision is still on its way.
    void queue!.submitDecision(request, "deny");
  });
  expect(respondToShellApproval).toHaveBeenCalledOnce();
  expect([...queue!.submittingIds]).toEqual(["r1"]);

  await act(async () => {
    finish();
    await first;
  });
  expect(queue!.submittingIds.size).toBe(0);
  expect(queue!.queue.map((entry) => entry.requestId)).toEqual(["r2"]);
});
