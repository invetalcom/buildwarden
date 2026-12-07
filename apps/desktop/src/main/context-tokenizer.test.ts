import { describe, expect, it } from "vitest";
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

  it("counts non-empty inputs within limits and returns zero for blank input", async () => {
    const service = createUsageService();

    await expect(service.countContextTokens("   ", "\n")).resolves.toEqual({ prompt: 0, history: 0 });
    const counts = await service.countContextTokens("Hello world", "Previous message");
    expect(counts).not.toBeNull();
    expect(counts!.prompt).toBeGreaterThan(0);
    expect(counts!.history).toBeGreaterThan(0);
  });
});
