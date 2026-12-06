/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useThrottledValue } from "./use-throttled-value";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("applies the first change at once and the newest of later ones when the interval ends", async () => {
  const seen: string[] = [];
  const Probe = ({ value }: { value: string }) => {
    seen.push(useThrottledValue(value, 1_000));
    return null;
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<Probe value="a" />));
  await act(async () => root.render(<Probe value="b" />));
  await act(async () => root.render(<Probe value="c" />));
  await act(async () => root.render(<Probe value="d" />));
  expect(seen.at(-1)).toBe("b");
  await act(async () => { vi.advanceTimersByTime(1_000); });
  expect(seen.at(-1)).toBe("d");
  expect(seen).not.toContain("c");
  await act(async () => root.unmount());
});
