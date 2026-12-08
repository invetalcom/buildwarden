import { afterEach, describe, expect, it, vi } from "vitest";
import { requestExactContextWindowTokenCounts } from "./context-window-tokenizer-client";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("context window tokenizer client", () => {
  it("delegates exact counting to the supplied host counter", async () => {
    const counter = vi.fn(async () => ({ prompt: 7, history: 11 }));
    await expect(requestExactContextWindowTokenCounts("prompt", "history", counter)).resolves.toEqual({ prompt: 7, history: 11 });
    expect(counter).toHaveBeenCalledWith("prompt", "history");
  });

  it("short-circuits blank inputs without calling the host", async () => {
    const counter = vi.fn(async () => ({ prompt: 1, history: 1 }));
    await expect(requestExactContextWindowTokenCounts("   ", "", counter)).resolves.toEqual({ prompt: 0, history: 0 });
    expect(counter).not.toHaveBeenCalled();
  });

  it("falls back to null when no host counter is available or when it throws", async () => {
    vi.stubGlobal("window", {});
    await expect(requestExactContextWindowTokenCounts("prompt", "history")).resolves.toBeNull();
    await expect(
      requestExactContextWindowTokenCounts("prompt", "history", async () => {
        throw new Error("offline");
      }),
    ).resolves.toBeNull();
  });
});
