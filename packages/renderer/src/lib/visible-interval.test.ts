/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { setVisibleInterval } from "./visible-interval";

const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event("visibilitychange"));
};

describe("setVisibleInterval", () => {
  afterEach(() => {
    vi.useRealTimers();
    setHidden(false);
  });

  it("skips ticks while hidden and catches up once when the page shows", () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    const stop = setVisibleInterval(callback, 1_000);
    vi.advanceTimersByTime(1_000);
    expect(callback).toHaveBeenCalledTimes(1);

    setHidden(true);
    vi.advanceTimersByTime(5_000);
    expect(callback).toHaveBeenCalledTimes(1);
    setHidden(false);
    expect(callback).toHaveBeenCalledTimes(2);

    // Showing again without a missed tick does not call it.
    setHidden(true);
    setHidden(false);
    expect(callback).toHaveBeenCalledTimes(2);

    stop();
    vi.advanceTimersByTime(5_000);
    setHidden(true);
    vi.advanceTimersByTime(1_000);
    setHidden(false);
    expect(callback).toHaveBeenCalledTimes(2);
  });
});
