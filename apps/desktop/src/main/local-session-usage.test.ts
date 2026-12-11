import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalSessionUsageRecord, UsageCostReport } from "@buildwarden/shared";
import { LocalSessionUsage, compactSessionUsage, dedupeSessionUsage, sessionUsageRoots, type SessionUsageRoot } from "./local-session-usage";
import { parseClaudeLine } from "./claude-session-usage";
import { parseLiteLlmRateTable } from "./model-pricing";
import { buildUsageCostReport, localSessionUsageRows, usageReportWindow } from "./usage-cost-report";

const tempDirs: string[] = [];
const fixture = () => {
  const home = mkdtempSync(join(tmpdir(), "buildwarden-history-"));
  tempDirs.push(home);
  const roots = sessionUsageRoots([], {}, home);
  const cacheFilePath = join(home, "usage-cache.json");
  const service = new LocalSessionUsage({ cacheFilePath });
  return { home, roots, cacheFilePath, service };
};
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const write = (path: string, text: string) => { mkdirSync(resolve(path, ".."), { recursive: true }); writeFileSync(path, text); };
const time = "2026-10-30T12:00:00.000Z";
const claude = (id = "msg-1", extra: Record<string, unknown> = {}) => JSON.stringify({
  type: "assistant", timestamp: time, sessionId: "claude-1", requestId: `req-${id}`,
  message: { id, model: "claude-sonnet-4-5", content: [{ type: "text", text: "private answer" }], usage: { input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 50, output_tokens: 20 } }, ...extra,
});
const codexCount = (input: number, output: number, totalInput = input, totalOutput = output) => JSON.stringify({
  type: "event_msg", timestamp: time, payload: { type: "token_count", info: {
    last_token_usage: { input_tokens: input, output_tokens: output }, total_token_usage: { input_tokens: totalInput, output_tokens: totalOutput },
  } },
});
const codex = (id = "codex-1", counts = [codexCount(100, 20)]) => [
  JSON.stringify({ type: "session_meta", timestamp: time, payload: { id, model_provider: "openai" } }),
  JSON.stringify({ type: "turn_context", timestamp: time, payload: { model: "gpt-5", turn_id: "turn-1" } }),
  JSON.stringify({ type: "response_item", payload: { content: "private user prompt" } }),
  ...counts,
].join("\n") + "\n";

describe("local transcript discovery", () => {
  it("uses host environment homes and configured Codex homes without duplicate roots", () => {
    const home = resolve("fixture-home");
    const custom = join(home, "custom-codex");
    const roots = sessionUsageRoots([
      { providerType: "codex-cli", configJson: JSON.stringify({ codexHomePath: custom }) },
      { providerType: "codex-cli", configJson: JSON.stringify({ codexHomePath: "~/custom-codex" }) },
    ], { CODEX_HOME: custom, CLAUDE_CONFIG_DIR: join(home, "custom-claude") }, home);
    expect(roots).toEqual([
      { provider: "codex", path: join(custom, "sessions") },
      { provider: "codex", path: join(custom, "archived_sessions") },
      { provider: "claude", path: join(home, "custom-claude", "projects") },
    ]);
  });

  it("finds nested sessions, archives and Claude subagents, retaining only usage metadata", async () => {
    const f = fixture();
    write(join(f.roots[0]!.path, "2026", "10", "30", "session.jsonl"), codex());
    write(join(f.roots[1]!.path, "archived.jsonl"), codex("archived"));
    write(join(f.roots[2]!.path, "project", "session.jsonl"), `${claude()}\n${claude()}\n`);
    write(join(f.roots[2]!.path, "project", "session", "subagents", "agent.jsonl"), `${claude("advisor")}\n`);
    const result = await f.service.load(f.roots);
    expect(result.records).toHaveLength(4);
    expect(result.histories.every((history) => history.status === "fresh")).toBe(true);
    expect(result.histories.every((history) => history.status === "fresh")).toBe(true);
    const cached = readFileSync(f.cacheFilePath, "utf8");
    expect(cached).not.toContain("private answer");
    expect(cached).not.toContain("private user prompt");
    expect(cached).not.toContain('"content"');
  });

  it("deduplicates moved rollouts without deleting equal legitimate requests within a file", async () => {
    const f = fixture();
    const text = codex("shared", [codexCount(100, 20), codexCount(100, 20, 200, 40)]);
    write(join(f.roots[0]!.path, "a.jsonl"), text);
    write(join(f.roots[1]!.path, "b.jsonl"), text);
    const result = await f.service.load(f.roots);
    expect(result.records).toHaveLength(2);
    expect(result.records.reduce((sum, record) => sum + record.totals.outputTokens, 0)).toBe(40);
  });

  it("refreshes appends and partial JSON tails without adding old counts again", async () => {
    const f = fixture();
    const path = join(f.roots[0]!.path, "a.jsonl");
    const second = codexCount(50, 10, 150, 30);
    write(path, codex() + second.slice(0, 40));
    expect((await f.service.load(f.roots)).records).toHaveLength(1);
    appendFileSync(path, second.slice(40) + "\n");
    // An explicit dashboard refresh scans growing files even inside the normal scan interval.
    const refreshed = await f.service.load(f.roots, true);
    expect(refreshed.records).toHaveLength(2);
    expect(refreshed.records.reduce((sum, record) => sum + record.totals.outputTokens, 0)).toBe(30);
  });

  it("reparses rewritten and truncated files and persists refreshed statistics", async () => {
    const f = fixture();
    const path = join(f.roots[0]!.path, "a.jsonl");
    write(path, codex());
    await f.service.load(f.roots);
    writeFileSync(path, codex("codex-1", [codexCount(40, 8)]));
    expect((await f.service.load(f.roots, true)).records[0]?.totals.outputTokens).toBe(8);
    const relaunch = new LocalSessionUsage({ cacheFilePath: f.cacheFilePath });
    expect((await relaunch.load(f.roots)).records[0]?.totals.outputTokens).toBe(8);
    writeFileSync(path, "");
    expect((await f.service.load(f.roots, true)).records).toHaveLength(0);
  });

  it("retains history when logs are removed or archived, including across restarts", async () => {
    const f = fixture();
    const path = join(f.roots[0]!.path, "a.jsonl");
    write(path, codex());
    await f.service.load(f.roots);
    mkdirSync(f.roots[1]!.path, { recursive: true });
    const archive = join(f.roots[1]!.path, "a.jsonl");
    renameSync(path, archive);
    expect((await f.service.load(f.roots, true)).records).toHaveLength(1);
    rmSync(archive);
    expect((await new LocalSessionUsage({ cacheFilePath: f.cacheFilePath }).load(f.roots)).records).toHaveLength(1);
    expect((await f.service.load([], true)).records).toHaveLength(0);
  });

  it("reports unavailable history without a ledger fallback, and keeps providers independent", async () => {
    const f = fixture();
    const missing = await f.service.load(f.roots);
    expect(missing.records).toEqual([]);
    expect(missing.histories.every((history) => history.status === "unavailable")).toBe(true);
    write(join(f.roots[2]!.path, "claude.jsonl"), claude());
    const next = await f.service.load(f.roots, true);
    expect(next.histories.find((history) => history.providerType === "claude-code")?.status).toBe("fresh");
    expect(next.records).toHaveLength(1);
  });

  it("keeps cached usage when an entire root becomes unavailable", async () => {
    const f = fixture();
    write(join(f.roots[0]!.path, "a.jsonl"), codex());
    await f.service.load(f.roots);
    rmSync(f.roots[0]!.path, { recursive: true });
    const cached = await f.service.load(f.roots, true);
    expect(cached.records).toHaveLength(1);
    expect(cached.histories[0]?.status).toBe("cached");
  });

  it("does not scan relative configuration paths or count an unreadable root as complete", async () => {
    const f = fixture();
    const notADirectory = join(f.home, "file");
    writeFileSync(notADirectory, "");
    const roots: SessionUsageRoot[] = [{ provider: "codex", path: "relative/sessions" }, { provider: "claude", path: notADirectory }];
    const result = await f.service.load(roots);
    expect(result.records).toEqual([]);
    expect(result.histories.every((history) => history.status === "unavailable")).toBe(true);
  });

  it("ignores corrupt cache entries and rebuilds them from the original transcript", async () => {
    const f = fixture();
    write(join(f.roots[0]!.path, "a.jsonl"), codex());
    writeFileSync(f.cacheFilePath, '{"version":1,"files":{"bad":{"provider":"codex","records":[null]}}}');
    expect((await f.service.load(f.roots)).records).toHaveLength(1);
  });
});

describe("usage cache", () => {
  const cacheLines = (path: string) => readFileSync(path, "utf8").split("\n").slice(1).map((line) => (JSON.parse(line) as [string])[0]);

  it("adds only the transcripts that changed", async () => {
    const f = fixture();
    const path = (name: string) => join(f.roots[0]!.path, `${name}.jsonl`);
    for (const name of ["a", "b", "c"]) write(path(name), codex(name));
    await f.service.load(f.roots);
    const before = readFileSync(f.cacheFilePath, "utf8");
    appendFileSync(path("b"), codexCount(50, 10, 150, 30) + "\n");
    await f.service.load(f.roots, true);

    const after = readFileSync(f.cacheFilePath, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(cacheLines(f.cacheFilePath)).toHaveLength(4);
    await f.service.load(f.roots, true);
    expect(readFileSync(f.cacheFilePath, "utf8")).toBe(after);
    const relaunch = await new LocalSessionUsage({ cacheFilePath: f.cacheFilePath }).load(f.roots);
    expect(relaunch.records).toEqual((await f.service.load(f.roots, true)).records);
    expect(relaunch.records).toHaveLength(4);
  });

  it("writes the file anew once most of it is outdated", async () => {
    const f = fixture();
    const path = join(f.roots[0]!.path, "a.jsonl");
    write(path, codex());
    for (let index = 2; index < 12; index += 1) {
      await f.service.load(f.roots, true);
      appendFileSync(path, codexCount(100, 20, 100 * index, 20 * index) + "\n");
    }
    await f.service.load(f.roots, true);
    expect(cacheLines(f.cacheFilePath).length).toBeLessThan(4);
    expect((await new LocalSessionUsage({ cacheFilePath: f.cacheFilePath }).load(f.roots)).records).toHaveLength(11);
  });

  it("goes on after a write that was cut short", async () => {
    const f = fixture();
    const path = (name: string) => join(f.roots[0]!.path, `${name}.jsonl`);
    for (const name of ["a", "b", "c"]) write(path(name), codex(name));
    await f.service.load(f.roots);
    appendFileSync(f.cacheFilePath, '\n["cut/short.jsonl",{"root":');
    const relaunch = new LocalSessionUsage({ cacheFilePath: f.cacheFilePath });
    expect((await relaunch.load(f.roots)).records).toHaveLength(3);
    write(path("d"), codex("d"));
    expect((await relaunch.load(f.roots, true)).records).toHaveLength(4);
    for (const name of ["a", "b", "c", "d"]) rmSync(path(name));
    expect((await new LocalSessionUsage({ cacheFilePath: f.cacheFilePath }).load(f.roots)).records).toHaveLength(4);
  });

  it("takes over the cache of an earlier version, with the history it alone still has", async () => {
    const f = fixture();
    const path = join(f.roots[0]!.path, "a.jsonl");
    write(path, codex());
    await f.service.load(f.roots);
    const [, line] = readFileSync(f.cacheFilePath, "utf8").split("\n");
    const [key, file] = JSON.parse(line!) as [string, unknown];
    const legacyCacheFilePath = join(f.home, "legacy.json");
    writeFileSync(legacyCacheFilePath, JSON.stringify({ version: 1, files: { [key]: file } }));
    rmSync(f.cacheFilePath);
    rmSync(path);

    const options = { cacheFilePath: f.cacheFilePath, legacyCacheFilePath };
    expect((await new LocalSessionUsage(options).load(f.roots)).records).toHaveLength(1);
    expect(existsSync(legacyCacheFilePath)).toBe(false);
    expect((await new LocalSessionUsage(options).load(f.roots)).records).toHaveLength(1);
  });
});

describe("compacted usage", () => {
  const now = new Date(2026, 9, 19, 15, 30);
  const table = parseLiteLlmRateTable({
    "claude-sonnet-4-5": { input_cost_per_token: 3, output_cost_per_token: 15, cache_read_input_token_cost: 0.3, cache_creation_input_token_cost: 3.75 },
    "gpt-5": { input_cost_per_token: 1.25, output_cost_per_token: 10, input_cost_per_token_priority: 3, output_cost_per_token_priority: 6 },
  });
  // Spread over months and over the last two days, in no order.
  const records = Array.from({ length: 600 }, (_, index): LocalSessionUsageRecord => {
    const provider = index % 3 === 0 ? "codex" : "claude";
    const agoMs = index % 2 === 0 ? (index * 7_919_000) % (48 * 3_600_000) : (index * 100_003_000) % (200 * 24 * 3_600_000);
    return {
      provider,
      timestampMs: now.getTime() - agoMs,
      model: index % 11 === 0 ? "unpriced" : provider === "codex" ? "gpt-5" : "claude-sonnet-4-5",
      sessionId: `session-${String(index % 7)}`,
      totals: { uncachedInputTokens: index, cachedInputTokens: index * 3, cacheCreationTokens: index % 5, outputTokens: index % 13, reasoningTokens: index % 4 },
      reportedCostUsd: index % 17 === 0 ? index / 100 : null,
      speed: index % 5 === 0 ? "fast" : "standard",
      dedupeKey: `key-${String(index)}`,
    };
  });

  it.each([1, 2, 7, 30, null])("gives the same report for a range of %s days", (rangeDays) => {
    const window = usageReportWindow(rangeDays, now, new Date(Math.min(...records.map((record) => record.timestampMs))));
    const reportOf = (source: LocalSessionUsageRecord[]): UsageCostReport => buildUsageCostReport({
      rows: localSessionUsageRows(source, window), table, rangeDays, now, window,
      pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: table.size },
    });
    // Adding the same amounts in another order may differ in the last digit.
    const rounded = (report: UsageCostReport): unknown =>
      JSON.parse(JSON.stringify(report, (_key, value: unknown) => typeof value === "number" ? Number(value.toPrecision(12)) : value));
    const compacted = compactSessionUsage(records, window.exclude);

    expect(rounded(reportOf(compacted))).toEqual(rounded(reportOf(records)));
    expect(reportOf(records).rows.length).toBeGreaterThan(0);
    expect(Math.min(...compacted.map((record) => record.timestampMs))).toBe(Math.min(...records.map((record) => record.timestampMs)));
  });

  it("sums the requests of an hour without changing the records it was given", () => {
    const hour = records.slice(1, 2).flatMap((record) => [record, { ...record, timestampMs: record.timestampMs }, { ...record }]);
    const copy = structuredClone(hour);
    const compacted = compactSessionUsage(hour, null);
    expect(compacted).toHaveLength(1);
    expect(compacted[0]?.totals.cachedInputTokens).toBe(hour[0]!.totals.cachedInputTokens * 3);
    expect(hour).toEqual(copy);
  });
});

describe("Claude message dedupe", () => {
  it("deduplicates content blocks and copied sessions while retaining distinct requests", () => {
    const first = parseClaudeLine(claude());
    const second = parseClaudeLine(claude("msg-2"));
    expect(dedupeSessionUsage([[...first, ...first, ...second], first])).toHaveLength(2);
  });
});
