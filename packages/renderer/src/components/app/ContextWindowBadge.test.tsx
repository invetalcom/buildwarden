/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const requestCounts = vi.hoisted(() => vi.fn(async () => null));
vi.mock("../../lib/context-window-tokenizer-client", () => ({ requestExactContextWindowTokenCounts: requestCounts }));

import { ContextWindowBadge } from "./ContextWindowBadge";

describe("ContextWindowBadge", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    vi.useFakeTimers();
    requestCounts.mockClear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const focusBadge = () => {
    act(() => container.querySelector("button")?.focus());
    act(() => vi.advanceTimersByTime(200));
  };

  it("counts tokens exactly only when it shows an estimate", () => {
    act(() => root.render(<ContextWindowBadge modelIds={["gpt-5"]} prompt="Review this change" />));
    focusBadge();
    expect(requestCounts).toHaveBeenCalledTimes(1);
  });

  it("does not load the tokenizer when the provider reports usage", () => {
    act(() => root.render(
      <ContextWindowBadge modelIds={["gpt-5"]} prompt="Review this change" tokenUsage={{ usedTokens: 1_000, maxTokens: 200_000 }} />,
    ));
    focusBadge();
    expect(requestCounts).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Reported by the active provider session.");
  });
});
