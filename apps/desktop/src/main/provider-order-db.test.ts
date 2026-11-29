import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BuildWardenDatabase } from "@buildwarden/db";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const makeDb = async () => {
  const dir = mkdtempSync(join(tmpdir(), "buildwarden-provider-order-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = new BuildWardenDatabase(join(dir, "buildwarden.sqlite"));
  await db.init();
  cleanups.push(() => db.close());
  return db;
};

it("lists providers and models newest first, also when they were written in the same millisecond", async () => {
  const db = await makeDb();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-29T10:00:00.000Z"));
  const provider = (label: string) =>
    db.addProviderAccount({ providerType: "ai-sdk", label, apiBaseUrl: null, apiKeyRef: "", configJson: "{}" });
  const first = provider("First");
  provider("Second");
  const model = (modelId: string) =>
    db.addModel({ providerAccountId: first.id, modelId, displayName: modelId, config: {}, capabilities: {}, enabled: true });
  model("first-model");
  model("second-model");

  expect(db.listProviderAccounts().map((record) => record.label)).toEqual(["Second", "First"]);
  expect(db.listModels().map((record) => record.modelId)).toEqual(["second-model", "first-model"]);

  vi.setSystemTime(new Date("2026-11-29T10:00:01.000Z"));
  db.addProviderAccount({ providerType: "ai-sdk", label: "Third", apiBaseUrl: null, apiKeyRef: "", configJson: "{}" });
  expect(db.listProviderAccounts().map((record) => record.label)).toEqual(["Third", "Second", "First"]);
});
