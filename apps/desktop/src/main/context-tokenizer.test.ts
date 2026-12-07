import { describe, expect, it, vi } from "vitest";
import { ContextTokenizerWorkerClient } from "./context-tokenizer-worker-client";
import { MAX_TOKENIZER_HISTORY_CHARS, MAX_TOKENIZER_PROMPT_CHARS, UsageService } from "./services/usage-service";
import type { BuildWardenDb } from "@buildwarden/db";

const createUsageService = () =>
  new UsageService({
    db: {} as BuildWardenDb,
    userDataPath: "",
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    broadcast: () => undefined,
    getSetting: () => undefined,
    services: {} as never,
  });

describe("UsageService.countContextTokens", () => {
  it("returns null instead of truncated counts when prompt or history exceeds tokenizer limits", async () => {
    const service = createUsageService();
    const oversizedPrompt = `${" ".repeat(MAX_TOKENIZER_PROMPT_CHARS)}hello`;
    const oversizedHistory = `${" ".repeat(MAX_TOKENIZER_HISTORY_CHARS)}world`;

    await expect(service.countContextTokens(oversizedPrompt, "")).resolves.toBeNull();
    await expect(service.countContextTokens("", oversizedHistory)).resolves.toBeNull();
  });

  it("returns zero for blank input without invoking the worker", async () => {
    const service = createUsageService();
    await expect(service.countContextTokens("   ", "\n")).resolves.toEqual({ prompt: 0, history: 0 });
  });
});

describe("ContextTokenizerWorkerClient", () => {
  it("caches results and deduplicates identical in-flight requests", async () => {
    let release!: (value: { prompt: number; history: number }) => void;
    const runner = vi.fn(() => new Promise<{ prompt: number; history: number }>((resolve) => {
      release = resolve;
    }));
    const client = new ContextTokenizerWorkerClient({ runner });

    const first = client.count("hello", "world");
    const second = client.count("hello", "world");
    expect(runner).toHaveBeenCalledTimes(1);

    release({ prompt: 2, history: 3 });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { prompt: 2, history: 3 },
      { prompt: 2, history: 3 },
    ]);

    // Subsequent identical request hits the LRU cache without calling the worker again.
    await expect(client.count("hello", "world")).resolves.toEqual({ prompt: 2, history: 3 });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("enforces in-flight concurrency and sliding-window rate limits", async () => {
    let nowMs = 1_000;
    const pendingResolvers: Array<(value: { prompt: number; history: number }) => void> = [];
    const runner = vi.fn(() => new Promise<{ prompt: number; history: number }>((resolve) => {
      pendingResolvers.push(resolve);
    }));
    const client = new ContextTokenizerWorkerClient({
      maxInFlight: 1,
      maxRequestsPerWindow: 2,
      windowMs: 10_000,
      now: () => nowMs,
      runner,
    });

    const first = client.count("one", "");
    // Second distinct call while first is in-flight exceeds maxInFlight -> null.
    await expect(client.count("two", "")).resolves.toBeNull();

    pendingResolvers.shift()!({ prompt: 1, history: 0 });
    await expect(first).resolves.toEqual({ prompt: 1, history: 0 });

    const second = client.count("two", "");
    pendingResolvers.shift()!({ prompt: 2, history: 0 });
    await expect(second).resolves.toEqual({ prompt: 2, history: 0 });

    // Third distinct call within window exceeds maxRequestsPerWindow -> null.
    await expect(client.count("three", "")).resolves.toBeNull();

    // Advancing past the window restores capacity.
    nowMs += 10_001;
    const third = client.count("three", "");
    pendingResolvers.shift()!({ prompt: 3, history: 0 });
    await expect(third).resolves.toEqual({ prompt: 3, history: 0 });
  });
});
