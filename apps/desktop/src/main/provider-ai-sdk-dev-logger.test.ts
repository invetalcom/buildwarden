import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDevLogger } from "../../../../packages/provider-ai-sdk/src/dev-logger";
import { createDevLogger as createAzureDevLogger } from "../../../../packages/provider-azure-legacy/src/dev-logger";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.each(["chat", "run"] as const)("AI SDK %s dev logging", (sessionType) => {
  it.each([
    ["google/gemini-3.1-flash-image", "google%2Fgemini-3.1-flash-image"],
    ["google/gemini-3.1-flash-image:free", "google%2Fgemini-3.1-flash-image%3Afree"],
    ["vendor\\model", "vendor%5Cmodel"],
    ['model<>:"|?*\u0000', "model%3C%3E%3A%22%7C%3F%2A%00"],
    ["google%2Fgemini-3.1-flash-image", "google%252Fgemini-3.1-flash-image"],
    ["gpt-5.5", "gpt-5.5"],
  ])("writes model %s directly into the log directory", (modelId, encodedModelId) => {
    const root = mkdtempSync(join(tmpdir(), "buildwarden-ai-sdk-logs-"));
    roots.push(root);
    const logDirPath = join(root, "logs");
    const logger = createDevLogger({ logDirPath, runId: "session-1", providerType: "openrouter", modelId, sessionType });

    logger.log("session.start", { modelId });
    logger.log("session.end", { modelId });

    const files = readdirSync(logDirPath, { withFileTypes: true });
    expect(files).toHaveLength(1);
    expect(files[0].isFile()).toBe(true);
    expect(files[0].name).toBe(`${sessionType}-session-1-openrouter-${encodedModelId}.jsonl`);
    const entries = readFileSync(join(logDirPath, files[0].name), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(entries).toEqual([
      { ts: expect.any(String), event: "session.start", data: { modelId } },
      { ts: expect.any(String), event: "session.end", data: { modelId } },
    ]);
  });
});

describe.each([
  ["AI SDK", createDevLogger],
  ["Azure Legacy", createAzureDevLogger],
] as const)("%s logged fetch", (_name, create) => {
  it("logs requests for slash model IDs without leaking credentials", async () => {
    const root = mkdtempSync(join(tmpdir(), "buildwarden-dev-fetch-logs-"));
    roots.push(root);
    const logDirPath = join(root, "logs");
    const logger = create({ logDirPath, runId: "run-1", providerType: "openrouter", modelId: "anthropic/claude-sonnet", sessionType: "run" });
    const baseFetch = (async () => new Response("{}", { status: 200, headers: { "set-cookie": "session=abc" } })) as typeof fetch;
    const loggedFetch = logger.createLoggedFetch(baseFetch);

    const response = await loggedFetch("https://example.test/v1/chat?key=secret-key&x=1", {
      method: "POST",
      headers: { Authorization: "Bearer sk-secret", "api-key": "azure-secret", "Ocp-Apim-Subscription-Key": "gateway-secret", "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(200);

    const [file] = readdirSync(logDirPath);
    expect(file).toBe("run-run-1-openrouter-anthropic%2Fclaude-sonnet.jsonl");
    // The response is logged once its body has been read; wait for that record.
    const records = await vi.waitFor(() => {
      const lines = readFileSync(join(logDirPath, file!), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; data: { headers?: Record<string, string> } });
      expect(lines.map((line) => line.event)).toContain("http.response");
      return lines;
    });
    expect(records.find((line) => line.event === "http.response")?.data.headers?.["set-cookie"]).toBe("[redacted]");
    const text = readFileSync(join(logDirPath, file!), "utf8");
    expect(text).not.toContain("sk-secret");
    expect(text).not.toContain("azure-secret");
    expect(text).not.toContain("gateway-secret");
    expect(text).not.toContain("secret-key");
    expect(text).not.toContain("session=abc");
    expect(text).toContain("application/json");
  });

  it("keeps requests working when the log folder cannot be written", async () => {
    const root = mkdtempSync(join(tmpdir(), "buildwarden-dev-fetch-logs-"));
    roots.push(root);
    const blocker = join(root, "not-a-folder");
    writeFileSync(blocker, "");
    const logger = create({ logDirPath: join(blocker, "logs"), runId: "run-1", providerType: "openai", modelId: "gpt", sessionType: "chat" });
    const baseFetch = (async () => new Response("ok")) as typeof fetch;
    const loggedFetch = logger.createLoggedFetch(baseFetch);
    // Nothing can be logged, so responses are not read a second time for the log.
    expect(logger.enabled).toBe(false);
    expect(loggedFetch).toBe(baseFetch);
    await expect((await loggedFetch("https://example.test")).text()).resolves.toBe("ok");
  });
});
