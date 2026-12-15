import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PROVIDER_CONFIG_CODEX_HOME_PATH_KEY, type LocalSessionUsageRecord, type ProviderAccountRecord, type UsageHistoryStatus } from "@buildwarden/shared";
import { initialCodexScanState, parseCodexLine } from "./codex-session-usage";
import { parseClaudeLine } from "./claude-session-usage";
import type { UsageReportWindow } from "./usage-cost-report";

type HistoryProvider = LocalSessionUsageRecord["provider"];
export interface SessionUsageRoot { provider: HistoryProvider; path: string }
export interface SessionUsageResult {
  records: LocalSessionUsageRecord[];
  histories: UsageHistoryStatus[];
}
interface CachedFile {
  root: string;
  provider: HistoryProvider;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  malformedRecords: number;
  records: LocalSessionUsageRecord[];
}
const SCAN_TTL_MS = 30_000;
const CACHE_HEADER = JSON.stringify({ version: 2 });
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const pathKey = (path: string): string => process.platform === "win32" ? path.toLowerCase() : path;

/** Only homes on this host: no linked environments, account credentials, or remote discovery. */
export const sessionUsageRoots = (
  providers: readonly Pick<ProviderAccountRecord, "providerType" | "configJson">[],
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): SessionUsageRoot[] => {
  const expand = (path: string): string => {
    const value = path.trim();
    const expanded = value === "~" ? home : /^~[/\\]/.test(value) ? join(home, value.slice(2)) : value;
    // Relative CLI homes depend on the process's cwd, so cannot be reliably scanned globally.
    return isAbsolute(expanded) ? resolve(expanded) : expanded;
  };
  const codexHomes = [env.CODEX_HOME?.trim() || join(home, ".codex")];
  for (const provider of providers) {
    if (provider.providerType !== "codex-cli") continue;
    let config: Record<string, unknown>;
    try { config = object(JSON.parse(provider.configJson)); } catch { continue; }
    const configured = config[PROVIDER_CONFIG_CODEX_HOME_PATH_KEY];
    if (typeof configured === "string" && configured.trim()) codexHomes.push(configured);
  }
  const roots: SessionUsageRoot[] = [
    ...codexHomes.flatMap((home): SessionUsageRoot[] => [
      { provider: "codex", path: join(expand(home), "sessions") },
      { provider: "codex", path: join(expand(home), "archived_sessions") },
    ]),
    { provider: "claude", path: join(expand(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude")), "projects") },
  ];
  return [...new Map(roots.map((root) => [`${root.provider}:${pathKey(root.path)}`, root])).values()];
};

const validUsageRecord = (value: unknown): value is LocalSessionUsageRecord => {
  const row = object(value);
  const totals = object(row.totals);
  return (row.provider === "codex" || row.provider === "claude") && finite(row.timestampMs) && row.timestampMs <= 8.64e15
    && typeof row.model === "string" && row.model.length > 0 && typeof row.sessionId === "string"
    && ["uncachedInputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningTokens"].every((key) => finite(totals[key]))
    && (row.reportedCostUsd === null || finite(row.reportedCostUsd))
    && (row.speed === "standard" || row.speed === "fast" || row.speed === "ultrafast")
    && (row.dedupeKey === null || typeof row.dedupeKey === "string");
};

/** T3's occurrence-based cross-file dedupe retains equal real requests within one rollout. */
export const dedupeSessionUsage = (files: Iterable<readonly LocalSessionUsageRecord[]>): LocalSessionUsageRecord[] => {
  const seen = new Set<string>();
  const records: LocalSessionUsageRecord[] = [];
  for (const file of files) {
    const occurrences = new Map<string, number>();
    for (const record of file) {
      if (record.model === "<synthetic>") continue;
      let key: string | null = record.dedupeKey === null ? null : `${record.provider}:${record.dedupeKey}`;
      if (record.provider === "codex" && record.sessionId) {
        const base = JSON.stringify([record.provider, record.sessionId, record.timestampMs, record.model, record.totals]);
        const occurrence = (occurrences.get(base) ?? 0) + 1;
        occurrences.set(base, occurrence);
        key = `${base}:${occurrence}`;
      }
      if (key !== null) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      records.push(record);
    }
  }
  return records;
};

/**
 * Sums the records of each hour, so a report of a year takes hundreds of records instead of one per request.
 * Reports count by hours at the finest, and price tokens alike within a group: at the same rates, and on the
 * same side of the `exclude` gap. A record with a cost of its own is priced on its own.
 */
export const compactSessionUsage = (
  records: readonly LocalSessionUsageRecord[],
  exclude: UsageReportWindow["exclude"],
): LocalSessionUsageRecord[] => {
  const compacted: LocalSessionUsageRecord[] = [];
  const groups = new Map<string, LocalSessionUsageRecord>();
  for (const record of records) {
    if (record.reportedCostUsd !== null) {
      compacted.push(record);
      continue;
    }
    const time = record.timestampMs;
    const localHour = Math.floor((time - new Date(time).getTimezoneOffset() * 60_000) / 3_600_000);
    const inGap = exclude !== null && time >= exclude.from.getTime() && time < exclude.to.getTime();
    const key = JSON.stringify([localHour, inGap, record.provider, record.model, record.speed]);
    const group = groups.get(key);
    if (!group) {
      const first = { ...record, totals: { ...record.totals }, sessionId: "", dedupeKey: null };
      groups.set(key, first);
      compacted.push(first);
      continue;
    }
    group.timestampMs = Math.min(group.timestampMs, time);
    for (const name of Object.keys(group.totals) as Array<keyof typeof group.totals>) group.totals[name] += record.totals[name];
  }
  return compacted;
};

const readTranscript = async (path: string, provider: HistoryProvider, size: number): Promise<Pick<CachedFile, "records" | "malformedRecords">> => {
  if (size === 0) return { records: [], malformedRecords: 0 };
  // A bounded file snapshot makes concurrent appends appear on the next scan. No conversation
  // content is retained; only usage records are cached. Changed files are parsed from the start
  // so compaction, truncation, or replacement cannot leave stale parser counters behind.
  const stream = createReadStream(path, { end: size - 1 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const state = initialCodexScanState();
  const records: LocalSessionUsageRecord[] = [];
  const seen = new Set<string>();
  try {
    for await (const line of lines) {
      const relevant = provider === "claude" ? line.includes('"usage"')
        : /"(?:token_count|token_usage_record|turn_context|thread_settings_applied|session_meta)"/.test(line);
      if (!relevant) continue;
      const parsed = provider === "claude" ? parseClaudeLine(line) : parseCodexLine(line, state);
      for (const record of parsed) {
        if (record.dedupeKey !== null) {
          if (seen.has(record.dedupeKey)) continue;
          seen.add(record.dedupeKey);
        }
        records.push(record);
      }
    }
  } finally { lines.close(); stream.destroy(); }
  return { records, malformedRecords: state.malformedRecords };
};

export class LocalSessionUsage {
  private files = new Map<string, CachedFile>();
  private diskChecked = false;
  /** Length of each transcript's newest line in the cache file. */
  private cachedLines = new Map<string, number>();
  private cacheFileLength = 0;
  /** True while the cache file is missing, unreadable or possibly incomplete. */
  private rewriteCache = true;
  private lastScan: { key: string; at: number; result: SessionUsageResult } | null = null;
  private inFlight: Promise<SessionUsageResult> | null = null;

  constructor(private readonly options: {
    cacheFilePath: string;
    /** The cache file of earlier versions, replaced on the first write. */
    legacyCacheFilePath?: string;
    now?: () => number;
  }) {}

  async load(roots: readonly SessionUsageRoot[], force = false): Promise<SessionUsageResult> {
    while (this.inFlight) await this.inFlight;
    const key = JSON.stringify(roots);
    const now = (this.options.now ?? Date.now)();
    if (!force && this.lastScan?.key === key && now - this.lastScan.at < SCAN_TTL_MS) return this.lastScan.result;
    const task = this.scan(roots);
    this.inFlight = task;
    try {
      const result = await task;
      this.lastScan = { key, at: now, result };
      return result;
    } finally { if (this.inFlight === task) this.inFlight = null; }
  }

  private async scan(roots: readonly SessionUsageRoot[]): Promise<SessionUsageResult> {
    if (!this.diskChecked) { this.diskChecked = true; await this.loadCache(); }
    const activeRoots = new Set<string>();
    const ready = new Set<HistoryProvider>();
    const failed = new Set<HistoryProvider>();
    const visited = new Set<string>();
    const changed = new Set<string>();
    const walk = async (directory: string, root: string, provider: HistoryProvider): Promise<boolean> => {
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); }
      catch { failed.add(provider); return false; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) { await walk(path, root, provider); continue; }
        // Do not follow directory/file symlinks: roots are canonicalized, traversal stays bounded.
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        const key = pathKey(path);
        if (visited.has(key)) continue;
        visited.add(key);
        try {
          const info = await stat(path);
          const cached = this.files.get(key);
          if (cached?.provider === provider && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) {
            if (cached.root !== root) { this.files.set(key, { ...cached, root }); changed.add(key); }
            continue;
          }
          const parsed = await readTranscript(path, provider, info.size);
          this.files.set(key, { root, provider, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ...parsed });
          changed.add(key);
        } catch { failed.add(provider); }
      }
      return true;
    };
    for (const source of roots) {
      if (!isAbsolute(source.path)) { failed.add(source.provider); continue; }
      let root: string;
      try { root = pathKey(await realpath(source.path)); }
      catch (error) {
        root = pathKey(resolve(source.path));
        activeRoots.add(`${source.provider}:${root}`);
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed.add(source.provider);
        continue;
      }
      const identity = `${source.provider}:${root}`;
      if (activeRoots.has(identity)) continue;
      activeRoots.add(identity);
      if (await walk(root, root, source.provider)) ready.add(source.provider);
    }
    // Retain saved statistics for removed transcripts, like T3; never include disabled homes.
    const files = [...this.files.values()].filter((file) => activeRoots.has(`${file.provider}:${file.root}`));
    const histories: UsageHistoryStatus[] = [];
    for (const provider of ["codex", "claude"] as const) {
      const own = files.filter((file) => file.provider === provider);
      const providerType = provider === "codex" ? "codex-cli" : "claude-code";
      const malformed = own.reduce((sum, file) => sum + file.malformedRecords, 0);
      const usable = ready.has(provider) || own.length > 0;
      const message = !usable ? "No local session history is available. This provider is excluded from account-wide usage."
        : failed.has(provider) || !ready.has(provider) ? "Some local history could not be read. Previously cached usage is retained where available."
          : malformed > 0 ? `${malformed} inconsistent usage records were skipped.` : undefined;
      histories.push({ providerType, status: !usable ? "unavailable" : !ready.has(provider) ? "cached" : message ? "partial" : "fresh", scannedFiles: own.length, ...(message ? { message } : {}) });
    }
    if (changed.size > 0 || (this.rewriteCache && this.files.size > 0)) {
      // What a failed write left behind is unknown, so the next one starts the file over.
      await this.persist(changed).catch(() => { this.rewriteCache = true; });
    }
    return { records: dedupeSessionUsage(files.map((file) => file.records)), histories };
  }

  private restore(path: string, raw: unknown): void {
    const file = object(raw);
    if ((file.provider !== "claude" && file.provider !== "codex") || typeof file.root !== "string"
      || ![file.size, file.mtimeMs, file.ctimeMs, file.malformedRecords].every(finite) || !Array.isArray(file.records)
      || !file.records.every((record) => validUsageRecord(record) && record.provider === file.provider)) return;
    this.files.set(path, file as unknown as CachedFile);
  }

  /** Missing and corrupt usage caches are rebuilt from transcripts. */
  private async loadCache(): Promise<void> {
    const [header, ...lines] = (await readFile(this.options.cacheFilePath, "utf8").catch(() => "")).split("\n");
    if (header !== CACHE_HEADER) return this.loadLegacyCache();
    this.rewriteCache = false;
    this.cacheFileLength = header.length;
    for (const line of lines) {
      if (!line) continue;
      this.cacheFileLength += line.length + 1;
      try {
        const [path, file] = JSON.parse(line) as [unknown, unknown];
        if (typeof path !== "string") continue;
        this.cachedLines.set(path, line.length + 1);
        this.restore(path, file);
      } catch { /* A write that was cut short. */ }
    }
  }

  private async loadLegacyCache(): Promise<void> {
    if (!this.options.legacyCacheFilePath) return;
    try {
      const document = object(JSON.parse(await readFile(this.options.legacyCacheFilePath, "utf8")));
      if (document.version !== 1) return;
      for (const [path, file] of Object.entries(object(document.files))) this.restore(path, file);
    } catch { /* There is none. */ }
  }

  /**
   * The cache has one line per transcript, and a changed transcript adds a newer one. The file grows to many
   * megabytes, so it is only written anew once half of it is outdated.
   */
  private async persist(changed: ReadonlySet<string>): Promise<void> {
    const lineFor = (path: string): string => `\n${JSON.stringify([path, this.files.get(path)])}`;
    const added = this.rewriteCache ? [] : [...changed].map((path) => [path, lineFor(path)] as const);
    for (const [path, line] of added) {
      this.cachedLines.set(path, line.length);
      this.cacheFileLength += line.length;
    }
    const current = [...this.cachedLines.values()].reduce((sum, length) => sum + length, 0);
    if (!this.rewriteCache && current * 2 >= this.cacheFileLength) {
      await appendFile(this.options.cacheFilePath, added.map(([, line]) => line).join(""), "utf8");
      return;
    }
    const lines = [...this.files.keys()].map((path) => [path, lineFor(path)] as const);
    await mkdir(dirname(this.options.cacheFilePath), { recursive: true });
    const temp = `${this.options.cacheFilePath}.tmp`;
    await writeFile(temp, CACHE_HEADER + lines.map(([, line]) => line).join(""), "utf8");
    await rename(temp, this.options.cacheFilePath);
    this.cachedLines = new Map(lines.map(([path, line]) => [path, line.length]));
    this.cacheFileLength = CACHE_HEADER.length + lines.reduce((sum, [, line]) => sum + line.length, 0);
    this.rewriteCache = false;
    if (this.options.legacyCacheFilePath) await rm(this.options.legacyCacheFilePath, { force: true });
  }
}
