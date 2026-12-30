import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

/** One process as the operating system reports it. */
export interface ProcessTableEntry {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string | null;
  /** Exact argument vector, when the platform exposes it (Linux). */
  argv: string[] | null;
  /** Creation time; 0 when unknown. */
  startedAtMs: number;
  memoryBytes: number | null;
  /** Cumulative CPU time, for platforms that report it (Windows). */
  cpuTimeMs: number | null;
  /** Ready-made CPU share, for platforms that report it directly (ps). */
  cpuPercent: number | null;
}

export interface ProcessTableSnapshot {
  takenAtMs: number;
  processes: ProcessTableEntry[];
  /** Listening TCP ports by PID; null when ports were not sampled. */
  ports: Map<number, number[]> | null;
  /** How far a start time may differ from a time measured elsewhere (a reported spawn, a parent). */
  startTimeToleranceMs: number;
  /**
   * How far two samples of the same process may differ. Both platforms read a fixed creation time,
   * so any difference means the PID now belongs to another process.
   */
  identityToleranceMs: number;
}

export interface ProcessTableReader {
  readonly supported: boolean;
  snapshot(options: { ports: boolean }): Promise<ProcessTableSnapshot>;
  /** Exact argv of a live process, when the platform exposes it. */
  readArgv?(pid: number): string[] | null;
  dispose(): void;
}

const addPort = (ports: Map<number, number[]>, pid: number, port: number) => {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0) return;
  const list = ports.get(pid) ?? [];
  if (!list.includes(port)) list.push(port);
  ports.set(pid, list.sort((left, right) => left - right));
};

const finiteOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

// ---------------------------------------------------------------------------------------------
// Windows: one long-lived PowerShell host answers snapshot requests over stdin/stdout. Starting
// PowerShell costs ~1 s; a warm CIM query takes ~60 ms (~160 ms with listening ports).
// ---------------------------------------------------------------------------------------------

const WINDOWS_SNAPSHOT_END = "<<BW-END>>";

export const WINDOWS_SNAPSHOT_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding $false
$out = New-Object System.IO.StreamWriter ([Console]::OpenStandardOutput()), $utf8
$in = New-Object System.IO.StreamReader ([Console]::OpenStandardInput()), $utf8
while ($true) {
  $line = $in.ReadLine()
  if ($null -eq $line) { break }
  $procs = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate,WorkingSetSize,KernelModeTime,UserModeTime | ForEach-Object {
    $created = 0
    if ($_.CreationDate) { $created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
    [pscustomobject]@{ i = [int]$_.ProcessId; p = [int]$_.ParentProcessId; n = [string]$_.Name; c = $_.CommandLine; t = $created; m = [double]$_.WorkingSetSize; u = [double]($_.KernelModeTime + $_.UserModeTime) }
  })
  $ports = @()
  if ($line -eq 'ports') {
    $ports = @(Get-NetTCPConnection -State Listen | ForEach-Object { [pscustomobject]@{ i = [int]$_.OwningProcess; o = [int]$_.LocalPort } })
  }
  $out.WriteLine((ConvertTo-Json -InputObject ([pscustomobject]@{ p = $procs; l = $ports }) -Compress -Depth 4))
  $out.WriteLine('${WINDOWS_SNAPSHOT_END}')
  $out.Flush()
}`;

/** Parses one answer of the PowerShell host. Kernel and user times arrive in 100 ns units. */
export const parseWindowsProcessSnapshot = (json: string, takenAtMs: number, withPorts: boolean): ProcessTableSnapshot => {
  const parsed = JSON.parse(json) as { p?: unknown; l?: unknown };
  const rows = Array.isArray(parsed.p) ? parsed.p : parsed.p ? [parsed.p] : [];
  const processes: ProcessTableEntry[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const value = row as Record<string, unknown>;
    const pid = finiteOrNull(value.i);
    const ppid = finiteOrNull(value.p);
    if (pid === null || pid <= 0 || ppid === null) continue;
    const cpu = finiteOrNull(value.u);
    processes.push({
      pid,
      ppid,
      name: typeof value.n === "string" ? value.n : "",
      commandLine: typeof value.c === "string" && value.c.trim() ? value.c : null,
      argv: null,
      startedAtMs: finiteOrNull(value.t) ?? 0,
      memoryBytes: finiteOrNull(value.m),
      cpuTimeMs: cpu === null ? null : cpu / 10_000,
      cpuPercent: null,
    });
  }
  let ports: Map<number, number[]> | null = null;
  if (withPorts) {
    ports = new Map();
    const listeners = Array.isArray(parsed.l) ? parsed.l : parsed.l ? [parsed.l] : [];
    for (const listener of listeners) {
      if (!listener || typeof listener !== "object") continue;
      const value = listener as Record<string, unknown>;
      addPort(ports, Number(value.i), Number(value.o));
    }
  }
  return { takenAtMs, processes, ports, startTimeToleranceMs: 1_500, identityToleranceMs: 0 };
};

const REQUEST_TIMEOUT_MS = 20_000;
/** Polling is a few seconds apart, so this long a pause means nothing is left to watch. */
const IDLE_CLOSE_MS = 60_000;

export class WindowsProcessTableReader implements ProcessTableReader {
  readonly supported = true;
  private host: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private pending: { resolve: (text: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: { powershellPath?: string; spawnHost?: typeof spawn } = {}) {}

  snapshot(options: { ports: boolean }): Promise<ProcessTableSnapshot> {
    const next = this.queue.then(async () => {
      this.cancelIdleClose();
      const text = await this.request(options.ports ? "ports" : "procs").finally(() => this.armIdleClose());
      return parseWindowsProcessSnapshot(text, Date.now(), options.ports);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  dispose(): void {
    this.cancelIdleClose();
    this.failPending(new Error("The process inspector stopped."));
    this.closeHost();
  }

  private cancelIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** PowerShell holds tens of megabytes; the next snapshot starts it again. */
  private armIdleClose(): void {
    this.cancelIdleClose();
    if (!this.host) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.closeHost();
    }, IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  private closeHost(): void {
    const host = this.host;
    this.host = null;
    if (host && host.exitCode === null) {
      host.stdin.end();
      host.kill();
    }
  }

  private ensureHost(): ChildProcessWithoutNullStreams {
    if (this.host && this.host.exitCode === null && !this.host.killed) return this.host;
    const encoded = Buffer.from(WINDOWS_SNAPSHOT_SCRIPT, "utf16le").toString("base64");
    const powershell = this.options.powershellPath
      ?? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    const host = (this.options.spawnHost ?? spawn)(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const MAX_BUFFER_CHARS = 16 * 1024 * 1024;
    this.buffer = "";
    host.stdout.setEncoding("utf8");
    host.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      const end = this.buffer.indexOf(WINDOWS_SNAPSHOT_END);
      if (end < 0) {
        if (this.buffer.length > MAX_BUFFER_CHARS) {
          this.buffer = "";
          this.handleHostEnd(host, new Error("The process inspector output exceeded the buffer limit."));
          host.kill();
        }
        return;
      }
      const text = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + WINDOWS_SNAPSHOT_END.length).replace(/^\s+/, "");
      const pending = this.pending;
      this.pending = null;
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolve(text);
      }
    });
    // PowerShell reports progress and warnings on stderr; they carry nothing the reader needs.
    host.stderr.on("data", () => undefined);
    host.stdin.on("error", (error) => this.handleHostEnd(host, error));
    host.on("error", (error) => this.handleHostEnd(host, error));
    host.on("exit", () => this.handleHostEnd(host, new Error("The process inspector exited.")));
    this.host = host;
    return host;
  }

  private handleHostEnd(host: ChildProcessWithoutNullStreams, error: Error) {
    if (this.host !== host) return;
    this.host = null;
    this.failPending(error);
  }

  private failPending(error: Error) {
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private request(command: string): Promise<string> {
    const host = this.ensureHost();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failPending(new Error("The process inspector did not answer in time."));
        host.kill();
      }, REQUEST_TIMEOUT_MS);
      this.pending = { resolve, reject, timer };
      if (!host.stdin.writable) {
        this.handleHostEnd(host, new Error("The process inspector stdin is closed."));
        return;
      }
      host.stdin.write(`${command}\n`);
    });
  }
}

// ---------------------------------------------------------------------------------------------
// macOS and Linux: `ps` for the table, `lsof` (or `ss` on Linux) for listening ports.
// ---------------------------------------------------------------------------------------------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LSTART = /([A-Z][a-z]{2})\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})/;

/**
 * `Thu Nov 19 07:21:35 2026` as printed by `ps -o lstart` in the C locale, in local time. Unlike
 * `etime`, it is fixed for a process, so two samples of the same process always agree.
 */
export const parseProcessStartTime = (value: string): number | null => {
  const match = new RegExp(`^${LSTART.source}$`).exec(value.trim());
  if (!match) return null;
  const [, , month, day, hours, minutes, seconds, year] = match;
  const monthIndex = MONTHS.indexOf(month ?? "");
  if (monthIndex < 0) return null;
  return new Date(Number(year), monthIndex, Number(day), Number(hours), Number(minutes), Number(seconds)).getTime();
};

const POSIX_ROW = new RegExp(`^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(${LSTART.source.replace(/[()]/g, "")})\\s+([\\d.,]+)\\s+(.*)$`);

/** Parses `ps -A -o pid=,ppid=,rss=,lstart=,pcpu=,args=`. */
export const parsePosixProcessTable = (text: string): ProcessTableEntry[] => {
  const processes: ProcessTableEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = POSIX_ROW.exec(line);
    if (!match) continue;
    const [, pid, ppid, rssKb, started, cpu, args] = match;
    const startedAtMs = parseProcessStartTime(started ?? "");
    const commandLine = (args ?? "").trim();
    const executable = commandLine.split(/\s+/)[0] ?? "";
    processes.push({
      pid: Number(pid),
      ppid: Number(ppid),
      name: basename(executable),
      commandLine: commandLine || null,
      argv: null,
      startedAtMs: startedAtMs ?? 0,
      memoryBytes: Number(rssKb) * 1_024,
      cpuTimeMs: null,
      cpuPercent: Number((cpu ?? "0").replace(",", ".")),
    });
  }
  return processes;
};

/** Parses `lsof -nP -iTCP -sTCP:LISTEN -Fpn`. */
export const parseLsofListeningPorts = (text: string): Map<number, number[]> => {
  const ports = new Map<number, number[]>();
  let pid = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) {
      const port = Number(/:(\d+)$/.exec(line)?.[1]);
      addPort(ports, pid, port);
    }
  }
  return ports;
};

/** Parses `ss -ltnpH`; the owning processes appear as `users:(("node",pid=123,fd=20))`. */
export const parseSsListeningPorts = (text: string): Map<number, number[]> => {
  const ports = new Map<number, number[]>();
  for (const line of text.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    const local = columns[3];
    const port = Number(/:(\d+)$/.exec(local ?? "")?.[1]);
    for (const match of line.matchAll(/pid=(\d+)/g)) addPort(ports, Number(match[1]), port);
  }
  return ports;
};

/**
 * Runs a command and resolves its complete output. Any failure rejects, including one that left
 * partial output (a truncated `ps` table would mark live processes as exited). Exit codes listed
 * in `acceptedExitCodes` still count as success.
 */
export const runProcessTableCommand = (
  file: string,
  args: string[],
  acceptedExitCodes: readonly number[] = [],
  exec: typeof execFile = execFile,
): Promise<string> =>
  new Promise((resolve, reject) => {
    exec(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: REQUEST_TIMEOUT_MS }, (error, stdout) => {
      const exitCode = (error as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean }) | null)?.code;
      if (!error || (typeof exitCode === "number" && acceptedExitCodes.includes(exitCode) && !(error as { killed?: boolean }).killed)) {
        resolve(String(stdout));
      } else {
        reject(error);
      }
    });
  });

const run = runProcessTableCommand;

class PosixProcessTableReader implements ProcessTableReader {
  readonly supported = true;

  constructor(private readonly platform: NodeJS.Platform) {}

  async snapshot(options: { ports: boolean }): Promise<ProcessTableSnapshot> {
    const takenAtMs = Date.now();
    // The C locale keeps lstart in the format the parser expects.
    const [table, ports] = await Promise.all([
      run("env", ["LC_ALL=C", "ps", "-A", "-o", "pid=,ppid=,rss=,lstart=,pcpu=,args="]),
      options.ports ? this.readPorts() : Promise.resolve(null),
    ]);
    const processes = parsePosixProcessTable(table);
    // lstart has one-second resolution, which matters only next to times measured elsewhere.
    return { takenAtMs, processes, ports, startTimeToleranceMs: 2_500, identityToleranceMs: 0 };
  }

  readArgv(pid: number): string[] | null {
    if (this.platform !== "linux") return null;
    try {
      const raw = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8");
      const argv = raw.split("\0").filter((part, index, parts) => part.length > 0 || index < parts.length - 1);
      return argv.length > 0 && argv[0] ? argv : null;
    } catch {
      return null;
    }
  }

  dispose(): void {}

  private async readPorts(): Promise<Map<number, number[]>> {
    try {
      // lsof exits with 1 when nothing listens; that empty answer is complete.
      return parseLsofListeningPorts(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"], [1]));
    } catch {
      if (this.platform !== "linux") return new Map();
      try {
        return parseSsListeningPorts(await run("ss", ["-ltnpH"]));
      } catch {
        return new Map();
      }
    }
  }
}

export const createPlatformProcessTableReader = (platform: NodeJS.Platform = process.platform): ProcessTableReader => {
  if (platform === "win32") return new WindowsProcessTableReader();
  if (platform === "linux" || platform === "darwin") return new PosixProcessTableReader(platform);
  return {
    supported: false,
    snapshot: () => Promise.resolve({ takenAtMs: Date.now(), processes: [], ports: null, startTimeToleranceMs: 0, identityToleranceMs: 0 }),
    dispose: () => undefined,
  };
};
