import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import {
  commandLineHead,
  isLauncherProcessName,
  looksLikeAgentProcess,
  ownedProcessOwnerKey,
  redactArgv,
  redactCommandLine,
  type ManageOwnedProcessesInput,
  type OwnedProcessEndReason,
  type OwnedProcessOutput,
  type OwnedProcessOutputCursor,
  type OwnedProcessOwner,
  type OwnedProcessRecord,
  type OwnedProcessesSnapshot,
} from "@buildwarden/shared";
import type { ProcessTableEntry, ProcessTableReader, ProcessTableSnapshot } from "./process-table";
import type { ProcessTerminator } from "./process-terminator";

/** What a run or chat worker reports for each process it spawned. */
export interface OwnedProcessSpawnReport {
  pid: number;
  role: "agent" | "command";
  spawnedAtMs: number;
  commandLine: string;
  /** Exact launch arguments, when the spawner knows them. */
  argv?: string[];
}

/**
 * Live argv from the OS is only trustworthy as launch arguments when it still looks like them. A
 * process that sets `process.title` (npm does) overwrites the argument area with the title and
 * pads the rest with NULs, which `/proc/<pid>/cmdline` shows as trailing empty arguments; a title
 * that fills the area exactly still reads as one space-separated string.
 */
const trustedLiveArgv = (argv: string[] | null): string[] | null => {
  if (!argv || argv.length === 0 || !argv[0]) return null;
  if (argv.length > 1 && argv.at(-1) === "") return null;
  if (argv.length === 1 && /\s/.test(argv[0])) return null;
  return argv;
};

/**
 * The argument list to redact a shown command line by: `ps args` joins arguments with spaces, so
 * on Linux and macOS a secret value with a space cannot be told from the next argument. Trailing
 * NUL padding is dropped; a single argument with spaces is a rewritten title, not a boundary.
 */
const displayArgvFor = (argv: string[] | null | undefined): string[] | null => {
  if (!argv) return null;
  let end = argv.length;
  while (end > 0 && argv[end - 1] === "") end -= 1;
  const trimmed = argv.slice(0, end);
  if (trimmed.length === 0 || (trimmed.length === 1 && /\s/.test(trimmed[0] ?? ""))) return null;
  return trimmed;
};

export interface OwnedProcessRegistryOptions {
  /** Created on first use, so hosts that never spawn anything never start an inspector. */
  createReader: () => ProcessTableReader;
  supported: boolean;
  terminator: ProcessTerminator;
  /** Starts a command again for "restart"; omitted where restarting is unsupported. */
  spawnCommand?: (input: { commandLine: string; argv: string[] | null; cwd: string }) => ChildProcess;
  /**
   * Whether `program`, a process's first live argument, starts the executable running as `pid`.
   * Live argv is used for a restart only when this confirms it; without it, never.
   */
  isLaunchProgram?: (pid: number, program: string, cwd: string) => boolean;
  onChange: (snapshot: OwnedProcessesSnapshot) => void;
  platform: NodeJS.Platform;
  cpuCount: number;
  now?: () => number;
  pollIntervalMs?: number;
  /** Cadence for listening-port probes when no UI client is actively inspecting processes. */
  unobservedPortsPollIntervalMs?: number;
  gracefulStopMs?: number;
  pathExists?: (path: string) => boolean;
  log?: (message: string, error: unknown) => void;
}

interface TrackedProcess {
  record: OwnedProcessRecord;
  ownerKey: string;
  startedAtMs: number;
  argv: string[] | null;
  /** Argument boundaries for redacting what is shown, where the command line string lost them. */
  displayArgv: string[] | null;
  lastCpuTimeMs: number | null;
  lastSampleAtMs: number | null;
  stopRequest: Exclude<OwnedProcessEndReason, "exited"> | null;
  output: CapturedOutput | null;
  child: ChildProcess | null;
}

/** Output of a restarted process. `version` is unique across processes and grows with each chunk. */
interface CapturedOutput {
  text: string;
  truncated: boolean;
  version: number;
  /** Redacted texts recently sent, so a reader holding one of them gets only what follows it. */
  served: Array<{ version: number; text: string }>;
}

let nextOutputVersion = 0;
const SERVED_OUTPUT_VERSIONS = 4;

interface PendingSpawn extends OwnedProcessSpawnReport {
  owner: OwnedProcessOwner;
  cwd: string | null;
  registeredAtMs: number;
}

/** A reported spawn that never shows up in a snapshot was too short-lived to matter. */
const PENDING_SPAWN_TTL_MS = 15_000;
/**
 * Agents that exited and whose parents are kept, so their children still lead back to a spawn. Beyond this,
 * the links that no agent can still lead through are dropped.
 */
const MAX_EXITED_AGENT_PARENTS = 500;
/** Whether a process that started then is the one a worker reported spawning then. */
const startedBySpawn = (startedAtMs: number, spawnedAtMs: number, toleranceMs: number): boolean =>
  startedAtMs <= spawnedAtMs + toleranceMs && startedAtMs >= spawnedAtMs - 10_000;
/** The process id a reported spawn would have, for links to a spawn that was never seen alive. */
const spawnProcessId = (spawn: Pick<OwnedProcessSpawnReport, "pid" | "spawnedAtMs">): string => `${String(spawn.pid)}-${String(spawn.spawnedAtMs)}`;
const FIRST_POLL_DELAY_MS = 400;
const MAX_EXITED_PER_OWNER = 100;
const OUTPUT_LIMIT_CHARS = 256 * 1024;
/** Console hosts Windows attaches to every console program; never interesting on their own. */
const IGNORED_PROCESS_NAMES = new Set(["conhost.exe"]);
/** Launchers start the agent right away; later children are commands the agent ran. */
const LAUNCHER_CHILD_WINDOW_MS = 15_000;

const isLauncher = isLauncherProcessName;

/** How long an exited process (or a spawn never seen alive) can still be recognised as a parent. */
const RECENT_EXIT_RETENTION_MS = 10 * 60_000;
const UNVERIFIED_PROCESSES_MESSAGE = "BuildWarden could not check the processes, so it did not stop them. Try again.";
/** Processes that adopt orphans on Linux and macOS (PID 1 aside): `systemd --user` is a subreaper. */
const ORPHAN_REAPER_NAMES = new Set(["systemd", "init", "launchd"]);
/** Bounds the subtree walked when looking for workspace evidence. */
const MAX_EVIDENCE_PROCESSES = 200;

/**
 * Spellings of a workspace path as command lines contain it: Windows (`c:/x`, after normalising
 * slashes), MSYS/Git Bash (`/c/x`), and WSL (`/mnt/c/x`). Lower-cased for comparison.
 */
export const workspacePathForms = (path: string): string[] => {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (normalized.length < 4) return [];
  const drive = /^([a-z]):\/(.*)$/.exec(normalized);
  return drive ? [normalized, `/${drive[1]}/${drive[2]}`, `/mnt/${drive[1]}/${drive[2]}`] : [normalized];
};

export const commandLineMentionsPath = (commandLine: string | null, forms: string[]): boolean => {
  if (!commandLine || forms.length === 0) return false;
  const normalized = commandLine.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
  return forms.some((form) => {
    // Whole path components only: `/run-1` must not match inside `/run-10`.
    for (let index = normalized.indexOf(form); index >= 0; index = normalized.indexOf(form, index + 1)) {
      const before = normalized[index - 1];
      const after = normalized[index + form.length];
      if ((before === undefined || PATH_START_BOUNDARY.test(before)) && (after === undefined || PATH_END_BOUNDARY.test(after))) return true;
    }
    return false;
  });
};

/** Characters a path can follow in a command line: whitespace, quotes, `=`/`:` option separators. */
const PATH_START_BOUNDARY = /[\s"'=:,(]/;
/** Characters that end a path component: a separator, or the end of the argument. */
const PATH_END_BOUNDARY = /[/\s"';,)]/;

/** A parent that is gone: an exited tracked process, or a reported spawn never seen alive. */
interface FormerParent {
  owner: OwnedProcessOwner;
  /** For a spawn never seen alive: its PID and spawn time, which `endAgents` matches against the spawn. */
  processId: string;
  role: OwnedProcessRecord["role"];
  startedAtMs: number;
  endedAtMs: number;
  cwd: string | null;
}

export class OwnedProcessRegistry {
  private reader: ProcessTableReader | null = null;
  private readonly tracked = new Map<string, TrackedProcess>();
  private readonly pending: PendingSpawn[] = [];
  /** Recently ended parents by PID; Windows keeps an orphan's parent PID pointing at them. */
  private readonly formerParents = new Map<number, FormerParent>();
  /** The parent of each agent that exited, by its process id. Exited agents are not tracked any more. */
  private readonly exitedAgentParents = new Map<string, { ownerKey: string; parentProcessId: string | null }>();
  private readonly ownerCwds = new Map<string, string | null>();
  private readonly lastEmitted = new Map<string, string>();
  /** Restarts in progress by process id; a stop of everything (or removal) cancels them. */
  private readonly restarting = new Map<string, { ownerKey: string; cancelled: boolean }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDueAt = 0;
  private polling: Promise<boolean> | null = null;
  private disposed = false;
  private portsObservedUntilMs = 0;
  private lastPortsPollAtMs = Number.NEGATIVE_INFINITY;
  /** Of the last process table, for matching start times measured elsewhere. */
  private startTimeToleranceMs = 0;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly unobservedPortsPollIntervalMs: number;
  private readonly gracefulStopMs: number;
  private readonly pathExists: (path: string) => boolean;

  constructor(private readonly options: OwnedProcessRegistryOptions) {
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? 3_000;
    this.unobservedPortsPollIntervalMs = options.unobservedPortsPollIntervalMs ?? 15_000;
    this.gracefulStopMs = options.gracefulStopMs ?? 4_000;
    this.pathExists = options.pathExists ?? existsSync;
  }

  private markPortsObserved(): void {
    this.portsObservedUntilMs = Math.max(this.portsObservedUntilMs, this.now() + 30_000);
  }

  /** Records a process a run or chat worker just spawned; it is matched on the next snapshot. */
  registerSpawn(owner: OwnedProcessOwner, report: OwnedProcessSpawnReport, cwd: string | null): void {
    if (this.disposed || !this.options.supported || !Number.isInteger(report.pid) || report.pid <= 0) return;
    this.ownerCwds.set(ownedProcessOwnerKey(owner), cwd);
    this.pending.push({ ...report, owner, cwd, registeredAtMs: this.now() });
    this.requestPoll(FIRST_POLL_DELAY_MS);
  }

  getSnapshot(owner: OwnedProcessOwner): OwnedProcessesSnapshot {
    this.markPortsObserved();
    return this.buildSnapshot(owner);
  }

  private buildSnapshot(owner: OwnedProcessOwner): OwnedProcessesSnapshot {
    const key = ownedProcessOwnerKey(owner);
    const processes = [...this.tracked.values()]
      .filter((tracked) => tracked.ownerKey === key)
      .sort((left, right) => left.startedAtMs - right.startedAtMs)
      // Snapshots leave the host registry (renderer, remote sessions); restarts use the full command line.
      .map((tracked) => ({
        ...tracked.record,
        commandLine: this.shownCommandLine(tracked),
        ports: [...tracked.record.ports],
      }));
    return { owner, supported: this.options.supported, processes, updatedAt: new Date(this.now()).toISOString() };
  }

  /**
   * The command line as it may leave the host. Windows reports it as written, quotes included;
   * elsewhere argument boundaries come from the argument list, or, without one, everything after
   * a secret is hidden.
   */
  private shownCommandLine(tracked: TrackedProcess): string | null {
    const { commandLine } = tracked.record;
    if (commandLine === null) return null;
    if (this.options.platform === "win32") return redactCommandLine(commandLine);
    return tracked.displayArgv ? redactArgv(tracked.displayArgv) : redactCommandLine(commandLine, { joinedArguments: true });
  }

  getOutput(owner: OwnedProcessOwner, processId: string, cursor?: OwnedProcessOutputCursor): OwnedProcessOutput {
    this.markPortsObserved();
    const tracked = this.find(owner, processId);
    const output = tracked.output;
    if (!output) return { processId, text: "", truncated: false };
    const { truncated, version } = output;
    // Readers poll a running process; most polls find nothing new.
    if (cursor?.version === version) return { processId, text: "", truncated, version, unchanged: true };
    // Output leaves the host like snapshots do, and a command may echo its own arguments. The whole
    // text is redacted, so a secret cut by the reader's cursor is still recognized.
    const text = redactCommandLine(output.text);
    const held = cursor && output.served.find((served) => served.version === cursor.version && served.text.length === cursor.length);
    output.served = [{ version, text }, ...output.served.filter((served) => served.version !== version)].slice(0, SERVED_OUTPUT_VERSIONS);
    if (held && text.startsWith(held.text)) return { processId, text: text.slice(held.text.length), truncated, version, appendedTo: held.text.length };
    return { processId, text, truncated, version };
  }

  async manage(input: ManageOwnedProcessesInput): Promise<OwnedProcessesSnapshot> {
    this.markPortsObserved();
    const { owner } = input;
    const key = ownedProcessOwnerKey(owner);
    if (input.action === "clear-exited") {
      for (const [id, tracked] of this.tracked) {
        if (tracked.ownerKey === key && tracked.record.status === "exited") this.tracked.delete(id);
      }
      this.emit(key, owner);
      return this.getSnapshot(owner);
    }
    if (input.action === "stop-all" || input.action === "kill-all") {
      // Removing a run or chat starts here; a restart waiting for its old process must not start
      // the command again afterwards.
      this.cancelRestarts(key);
      // Targets are chosen from the fresh snapshot terminate() takes: spawns reported since the last
      // poll are only matched by a new one, and a run deleted right after starting a server would
      // otherwise leave that server running and untracked.
      await this.terminate(() => [...this.tracked.values()].filter((tracked) =>
        tracked.ownerKey === key && tracked.record.role !== "agent" && tracked.record.status !== "exited"), input.action === "kill-all");
      return this.getSnapshot(owner);
    }

    if (!("processId" in input)) throw new Error("Choose a process.");
    const tracked = this.find(owner, input.processId);
    if (tracked.record.role === "agent") {
      throw new Error(owner.kind === "run"
        ? "This process runs the agent itself. Stop the run to end it."
        : "This process runs the agent itself. Stop the chat response to end it.");
    }
    if (input.action === "restart") {
      // Two requests for the same process would otherwise each start a replacement.
      if (this.restarting.has(tracked.record.processId)) throw new Error("This process is already restarting.");
      const pending = { ownerKey: key, cancelled: false };
      this.restarting.set(tracked.record.processId, pending);
      try {
        await this.restart(tracked, () => pending.cancelled);
      } finally {
        this.restarting.delete(tracked.record.processId);
      }
    } else {
      if (tracked.record.status === "exited") return this.getSnapshot(owner);
      await this.terminate(() => this.subtree(tracked), input.action === "kill");
    }
    return this.getSnapshot(owner);
  }

  /**
   * Ends the owner's agents that come from `spawns`, which `manage` leaves to their worker: the spawned agents
   * and the agents their launchers started. Servers they started keep running. The spawns of one worker name
   * its agents, so an agent of a later turn of the same owner stays.
   */
  async endAgents(owner: OwnedProcessOwner, spawns: ReadonlyArray<Pick<OwnedProcessSpawnReport, "pid" | "spawnedAtMs">>): Promise<void> {
    if (spawns.length === 0) return;
    const key = ownedProcessOwnerKey(owner);
    // A process id holds the PID and the start time, which tells a reused PID apart.
    const spawned = (processId: string): boolean => {
      const separator = processId.indexOf("-");
      const pid = Number(processId.slice(0, separator));
      const startedAtMs = Number(processId.slice(separator + 1));
      return spawns.some((spawn) => spawn.pid === pid && startedBySpawn(startedAtMs, spawn.spawnedAtMs, this.startTimeToleranceMs));
    };
    // Follows agent parents, also through launchers that exited, up to a spawn of the worker.
    const fromSpawns = (tracked: TrackedProcess): boolean => {
      let processId: string | null = tracked.record.processId;
      for (let steps = 0; processId && steps <= this.tracked.size + this.exitedAgentParents.size; steps += 1) {
        if (spawned(processId)) return true;
        const current = this.tracked.get(processId);
        if (current && current.record.role !== "agent") return false;
        processId = current ? current.record.parentProcessId : this.exitedAgentParents.get(processId)?.parentProcessId ?? null;
      }
      return false;
    };
    await this.terminate(() => [...this.tracked.values()].filter((tracked) => tracked.ownerKey === key
      && tracked.record.role === "agent" && tracked.record.status !== "exited" && fromSpawns(tracked)), true, { onlyThese: true });
  }

  /** Drops what is known about an owner (for example after it was deleted); processes keep running. */
  forgetOwner(owner: OwnedProcessOwner): void {
    const key = ownedProcessOwnerKey(owner);
    this.cancelRestarts(key);
    for (const [id, tracked] of this.tracked) if (tracked.ownerKey === key) this.tracked.delete(id);
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      if (ownedProcessOwnerKey(this.pending[index]!.owner) === key) this.pending.splice(index, 1);
    }
    for (const [pid, former] of this.formerParents) if (ownedProcessOwnerKey(former.owner) === key) this.formerParents.delete(pid);
    for (const [id, exited] of this.exitedAgentParents) if (exited.ownerKey === key) this.exitedAgentParents.delete(id);
    this.ownerCwds.delete(key);
    this.lastEmitted.delete(key);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.reader?.dispose();
    this.reader = null;
  }

  /** Takes a snapshot now (waiting for one in flight) and applies it. */
  async refresh(): Promise<boolean> {
    if (this.polling) await this.polling;
    return this.poll();
  }

  private cancelRestarts(ownerKey: string): void {
    for (const pending of this.restarting.values()) if (pending.ownerKey === ownerKey) pending.cancelled = true;
  }

  private find(owner: OwnedProcessOwner, processId: string): TrackedProcess {
    const tracked = this.tracked.get(processId);
    if (!tracked || tracked.ownerKey !== ownedProcessOwnerKey(owner)) {
      throw new Error("This process is no longer tracked.");
    }
    return tracked;
  }

  /**
   * The live processes in a tracked subtree. Links run through exited records too: a shell that
   * exited still connects the command to the server it started.
   */
  private subtree(root: TrackedProcess): TrackedProcess[] {
    const children = new Map<string, TrackedProcess[]>();
    for (const tracked of this.tracked.values()) {
      if (!tracked.record.parentProcessId) continue;
      const list = children.get(tracked.record.parentProcessId) ?? [];
      list.push(tracked);
      children.set(tracked.record.parentProcessId, list);
    }
    const result: TrackedProcess[] = [];
    const seen = new Set<string>();
    const visit = (tracked: TrackedProcess) => {
      if (seen.has(tracked.record.processId)) return;
      seen.add(tracked.record.processId);
      if (tracked === root || tracked.record.status !== "exited") result.push(tracked);
      for (const child of children.get(tracked.record.processId) ?? []) visit(child);
    };
    visit(root);
    return result;
  }

  private needsPolling(): boolean {
    return this.pending.length > 0 || [...this.tracked.values()].some((tracked) => tracked.record.status !== "exited");
  }

  private requestPoll(delayMs: number): void {
    if (this.disposed) return;
    const dueAt = this.now() + delayMs;
    if (this.timer && this.timerDueAt <= dueAt) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerDueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll().finally(() => {
        if (this.needsPolling()) this.requestPoll(this.pollIntervalMs);
      });
    }, delayMs);
  }

  /** Resolves whether a snapshot was taken and applied. */
  private poll(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.polling) return this.polling;
    const nowMs = this.now();
    const includePorts = this.pending.length > 0
      || nowMs <= this.portsObservedUntilMs
      || nowMs - this.lastPortsPollAtMs >= this.unobservedPortsPollIntervalMs;
    this.polling = (async () => {
      try {
        this.reader ??= this.options.createReader();
        const snapshot = await this.reader.snapshot({ ports: includePorts });
        if (this.disposed) return false;
        if (includePorts) this.lastPortsPollAtMs = this.now();
        this.applySnapshot(snapshot);
        return true;
      } catch (error) {
        this.options.log?.("Could not inspect background processes.", error);
        return false;
      } finally {
        this.polling = null;
      }
    })();
    return this.polling;
  }

  /** Visible for tests: folds one process table into the tracked state. */
  applySnapshot(snapshot: ProcessTableSnapshot): void {
    const tolerance = snapshot.startTimeToleranceMs;
    this.startTimeToleranceMs = tolerance;
    const byPid = new Map(snapshot.processes.map((entry) => [entry.pid, entry]));
    const touched = new Set<string>();

    // 1. Running processes: refresh metrics, or notice that they ended (or that their PID was reused).
    for (const tracked of [...this.tracked.values()]) {
      if (tracked.record.status === "exited") continue;
      const entry = byPid.get(tracked.record.pid);
      if (tracked.child) {
        // BuildWarden started this one; its exit event is authoritative.
        if (entry) this.updateMetrics(tracked, entry, snapshot);
        continue;
      }
      // A start time that differs at all means the PID was reused; ambiguity counts as exited, so
      // a later stop never signals the other process.
      if (!entry || !entry.startedAtMs || Math.abs(entry.startedAtMs - tracked.startedAtMs) > snapshot.identityToleranceMs) {
        this.markExited(tracked, snapshot.takenAtMs, null);
      } else {
        this.updateMetrics(tracked, entry, snapshot);
      }
      touched.add(tracked.ownerKey);
    }

    // 2. Spawns that workers reported.
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      const pending = this.pending[index]!;
      const entry = byPid.get(pending.pid);
      const matches = entry && startedBySpawn(entry.startedAtMs, pending.spawnedAtMs, tolerance);
      if (entry && matches) {
        this.pending.splice(index, 1);
        if (this.findAlive(pending.pid)) continue;
        if (IGNORED_PROCESS_NAMES.has(entry.name.toLowerCase())) continue;
        // Some SDKs spawn the agent CLI themselves and cannot mark it; recognise it by its executable.
        const role = pending.role === "agent" || looksLikeAgentProcess(entry) ? "agent" : "command";
        const tracked = this.track(entry, pending.owner, role, null, pending.cwd, snapshot, "tree", pending.argv);
        touched.add(tracked.ownerKey);
      } else if (snapshot.takenAtMs - pending.registeredAtMs > PENDING_SPAWN_TTL_MS) {
        this.pending.splice(index, 1);
        // Never seen alive, but a short-lived shell may still have left children behind.
        this.rememberFormerParent(pending.pid, {
          owner: pending.owner, processId: spawnProcessId(pending), role: pending.role, startedAtMs: pending.spawnedAtMs, endedAtMs: snapshot.takenAtMs, cwd: pending.cwd,
        });
      }
    }
    for (const [pid, former] of this.formerParents) {
      if (snapshot.takenAtMs - former.endedAtMs > RECENT_EXIT_RETENTION_MS) this.formerParents.delete(pid);
    }

    // 3. Descendants, oldest first so a whole new subtree is picked up in one pass. Once seen, a
    // process stays tracked even after its parent exits and the operating system forgets the link.
    const alive = new Map<number, TrackedProcess>();
    for (const tracked of this.tracked.values()) if (tracked.record.status !== "exited") alive.set(tracked.record.pid, tracked);
    const agentWindows = this.agentWindows(snapshot.takenAtMs);
    const childrenByPpid = new Map<number, ProcessTableEntry[]>();
    for (const entry of snapshot.processes) {
      const list = childrenByPpid.get(entry.ppid) ?? [];
      list.push(entry);
      childrenByPpid.set(entry.ppid, list);
    }
    for (const entry of [...snapshot.processes].sort((left, right) => left.startedAtMs - right.startedAtMs)) {
      if (alive.has(entry.pid) || entry.pid === entry.ppid) continue;
      if (IGNORED_PROCESS_NAMES.has(entry.name.toLowerCase())) continue;
      const parent = alive.get(entry.ppid);
      let tracked: TrackedProcess | null = null;
      if (parent) {
        // A child cannot be older than its parent; otherwise the parent PID was reused.
        if (entry.startedAtMs + tolerance < parent.startedAtMs) continue;
        const role = this.inferChildRole(parent, entry);
        tracked = this.track(entry, parent.record.owner, role, parent.record.processId, this.ownerCwds.get(parent.ownerKey) ?? null, snapshot);
      } else if (this.isOrphan(entry, byPid, tolerance)) {
        // The parent is gone. Shells that background a server and exit at once often vanish
        // between two snapshots, so the link has to be recovered another way.
        tracked = this.adoptOrphan(entry, snapshot, tolerance, agentWindows, childrenByPpid);
      } else if (this.isReparentedToReaper(entry, byPid)) {
        // On Linux and macOS an orphan gets PID 1 (or a subreaper) as its parent. That parent
        // says nothing about the owner, so only workspace evidence may claim it.
        tracked = this.adoptOrphan(entry, snapshot, tolerance, agentWindows, childrenByPpid, { workspaceEvidenceOnly: true });
      }
      if (!tracked) continue;
      alive.set(entry.pid, tracked);
      touched.add(tracked.ownerKey);
    }

    for (const key of touched) this.pruneExited(key);
    for (const key of touched) {
      const owner = this.ownerFromKey(key);
      if (owner) this.emit(key, owner);
    }
  }

  private inferChildRole(parent: TrackedProcess, entry: ProcessTableEntry): OwnedProcessRecord["role"] {
    if (parent.record.role !== "agent") return "command";
    if (looksLikeAgentProcess(entry)) return "agent";
    const launcherChild = isLauncher(parent.record.name) && entry.startedAtMs - parent.startedAtMs <= LAUNCHER_CHILD_WINDOW_MS
      && ![...this.tracked.values()].some((other) => other.record.parentProcessId === parent.record.processId && other.record.role === "agent");
    return launcherChild ? "agent" : "command";
  }

  private rememberFormerParent(pid: number, former: FormerParent): void {
    this.formerParents.set(pid, former);
  }

  /** Whether the process's parent is gone: absent, or its PID now belongs to a younger process. */
  private isOrphan(entry: ProcessTableEntry, byPid: Map<number, ProcessTableEntry>, tolerance: number): boolean {
    const holder = byPid.get(entry.ppid);
    return !holder || holder.startedAtMs > entry.startedAtMs + tolerance;
  }

  /** Whether the parent is the process that adopts orphans: init/launchd, or a subreaper. */
  private isReparentedToReaper(entry: ProcessTableEntry, byPid: Map<number, ProcessTableEntry>): boolean {
    if (this.options.platform === "win32") return false;
    const holder = byPid.get(entry.ppid);
    return Boolean(holder) && (entry.ppid === 1 || ORPHAN_REAPER_NAMES.has((holder?.name ?? "").toLowerCase()));
  }

  /** Periods during which an owner's agent ran, with the owner's workspace path spellings. */
  private agentWindows(nowMs: number): Array<{ owner: OwnedProcessOwner; cwd: string; forms: string[]; startedAtMs: number; endedAtMs: number }> {
    const windows: Array<{ owner: OwnedProcessOwner; cwd: string | null; startedAtMs: number; endedAtMs: number }> = [];
    for (const tracked of this.tracked.values()) {
      if (tracked.record.role !== "agent" || tracked.record.status === "exited") continue;
      windows.push({ owner: tracked.record.owner, cwd: this.ownerCwds.get(tracked.ownerKey) ?? tracked.record.cwd, startedAtMs: tracked.startedAtMs, endedAtMs: nowMs });
    }
    for (const former of this.formerParents.values()) {
      if (former.role === "agent") windows.push({ owner: former.owner, cwd: former.cwd, startedAtMs: former.startedAtMs, endedAtMs: former.endedAtMs });
    }
    return windows
      .flatMap((window) => window.cwd ? [{ ...window, cwd: window.cwd, forms: workspacePathForms(window.cwd) }] : [])
      .filter((window) => window.forms.length > 0)
      // The most recent agent wins when several owners share a workspace.
      .sort((left, right) => right.startedAtMs - left.startedAtMs);
  }

  private formerParentFor(entry: ProcessTableEntry, tolerance: number): FormerParent | null {
    const unseenSpawn = this.pending.find((pending) => pending.pid === entry.ppid);
    const candidates: FormerParent[] = [
      ...(unseenSpawn ? [{
        owner: unseenSpawn.owner, processId: spawnProcessId(unseenSpawn), role: unseenSpawn.role, startedAtMs: unseenSpawn.spawnedAtMs, endedAtMs: Number.POSITIVE_INFINITY, cwd: unseenSpawn.cwd,
      }] : []),
      ...(this.formerParents.has(entry.ppid) ? [this.formerParents.get(entry.ppid)!] : []),
    ];
    // The child must have been born while that parent lived.
    return candidates.find((candidate) =>
      entry.startedAtMs + tolerance >= candidate.startedAtMs && entry.startedAtMs - tolerance <= candidate.endedAtMs) ?? null;
  }

  private adoptOrphan(
    entry: ProcessTableEntry,
    snapshot: ProcessTableSnapshot,
    tolerance: number,
    agentWindows: ReturnType<OwnedProcessRegistry["agentWindows"]>,
    childrenByPpid: Map<number, ProcessTableEntry[]>,
    options: { workspaceEvidenceOnly?: boolean } = {},
  ): TrackedProcess | null {
    const former = options.workspaceEvidenceOnly ? null : this.formerParentFor(entry, tolerance);
    if (former) {
      const role = former.role === "agent" && looksLikeAgentProcess(entry) ? "agent" : "command";
      // An agent keeps the link also to a parent that is no longer tracked: first seen after its launcher
      // exited, it still leads back to the spawn of its worker.
      const parentId = this.tracked.has(former.processId) || role === "agent" ? former.processId : null;
      return this.track(entry, former.owner, role, parentId, former.cwd, snapshot);
    }
    // A parent nobody saw: claim the tree only with evidence, i.e. it started while an owner's
    // agent ran and a command line in it points into that owner's workspace.
    const matches = agentWindows.filter((window) =>
      entry.startedAtMs + tolerance >= window.startedAtMs && entry.startedAtMs - tolerance <= window.endedAtMs &&
      this.subtreeMentions(entry, window.forms, childrenByPpid));
    const owners = new Set(matches.map((window) => ownedProcessOwnerKey(window.owner)));
    // Owners sharing a workspace (runs in the local repository) cannot be told apart by path; an
    // ambiguous process stays unassigned rather than being stopped with the wrong owner.
    if (owners.size !== 1) return null;
    const window = matches[0]!;
    return this.track(entry, window.owner, "command", null, window.cwd, snapshot, "workspace");
  }

  private subtreeMentions(root: ProcessTableEntry, forms: string[], childrenByPpid: Map<number, ProcessTableEntry[]>): boolean {
    const queue = [root];
    const seen = new Set<number>();
    while (queue.length > 0 && seen.size < MAX_EVIDENCE_PROCESSES) {
      const entry = queue.shift()!;
      if (seen.has(entry.pid)) continue;
      seen.add(entry.pid);
      if (commandLineMentionsPath(entry.commandLine, forms)) return true;
      // Only real children: a child older than its parent belongs to a reused PID.
      for (const child of childrenByPpid.get(entry.pid) ?? []) {
        if (child.startedAtMs >= entry.startedAtMs) queue.push(child);
      }
    }
    return false;
  }

  private findAlive(pid: number): TrackedProcess | undefined {
    for (const tracked of this.tracked.values()) {
      if (tracked.record.pid === pid && tracked.record.status !== "exited") return tracked;
    }
    return undefined;
  }

  private track(
    entry: ProcessTableEntry,
    owner: OwnedProcessOwner,
    role: OwnedProcessRecord["role"],
    parentId: string | null,
    cwd: string | null,
    snapshot: ProcessTableSnapshot,
    attribution: OwnedProcessRecord["attribution"] = "tree",
    launchArgv?: string[],
  ): TrackedProcess {
    const liveArgv = this.reader?.readArgv?.(entry.pid) ?? entry.argv;
    const argv = launchArgv?.length ? launchArgv : this.verifiedLiveArgv(entry.pid, liveArgv, cwd);
    const startedAtMs = entry.startedAtMs || snapshot.takenAtMs;
    const record: OwnedProcessRecord = {
      processId: `${String(entry.pid)}-${String(startedAtMs)}`,
      pid: entry.pid,
      parentProcessId: parentId,
      owner,
      role,
      attribution,
      name: entry.name || basename(commandLineHead(entry.commandLine, 1)[0] ?? "") || `PID ${String(entry.pid)}`,
      commandLine: entry.commandLine,
      cwd,
      startedAt: new Date(startedAtMs).toISOString(),
      endedAt: null,
      status: "running",
      endReason: null,
      exitCode: null,
      cpuPercent: null,
      memoryBytes: entry.memoryBytes,
      ports: [...(snapshot.ports?.get(entry.pid) ?? [])],
      restartOfProcessId: null,
      restartable: false,
      hasOutput: false,
    };
    const tracked: TrackedProcess = {
      record,
      ownerKey: ownedProcessOwnerKey(owner),
      startedAtMs,
      argv,
      displayArgv: displayArgvFor(launchArgv?.length ? launchArgv : liveArgv),
      lastCpuTimeMs: entry.cpuTimeMs,
      lastSampleAtMs: snapshot.takenAtMs,
      stopRequest: null,
      output: null,
      child: null,
    };
    record.restartable = this.canRestart(tracked);
    this.tracked.set(record.processId, tracked);
    return tracked;
  }

  /**
   * Live argv as launch arguments for a restart. A `process.title` that fills the argument area
   * exactly, without spaces, leaves one plausible-looking argument; the argv counts only when its
   * program starts the executable that is actually running.
   */
  private verifiedLiveArgv(pid: number, liveArgv: string[] | null, cwd: string | null): string[] | null {
    const argv = trustedLiveArgv(liveArgv);
    const program = argv?.[0];
    if (!argv || !program || !cwd || !this.options.isLaunchProgram?.(pid, program, cwd)) return null;
    return argv;
  }

  private canRestart(tracked: TrackedProcess): boolean {
    if (!this.options.spawnCommand || tracked.record.role === "agent" || !tracked.record.commandLine || !tracked.record.cwd) return false;
    if (this.options.platform === "win32") return true;
    return this.options.platform === "linux" && Boolean(tracked.argv?.length);
  }

  private updateMetrics(tracked: TrackedProcess, entry: ProcessTableEntry, snapshot: ProcessTableSnapshot): void {
    const record = tracked.record;
    record.memoryBytes = entry.memoryBytes;
    if (entry.cpuPercent !== null) {
      record.cpuPercent = entry.cpuPercent / Math.max(1, this.options.cpuCount);
    } else if (entry.cpuTimeMs !== null && tracked.lastCpuTimeMs !== null && tracked.lastSampleAtMs !== null) {
      const elapsed = snapshot.takenAtMs - tracked.lastSampleAtMs;
      record.cpuPercent = elapsed > 0
        ? Math.max(0, Math.min(100, ((entry.cpuTimeMs - tracked.lastCpuTimeMs) / (elapsed * Math.max(1, this.options.cpuCount))) * 100))
        : record.cpuPercent;
    }
    tracked.lastCpuTimeMs = entry.cpuTimeMs;
    tracked.lastSampleAtMs = snapshot.takenAtMs;
    if (snapshot.ports) record.ports = [...(snapshot.ports.get(entry.pid) ?? [])];
    if (!record.commandLine && entry.commandLine) {
      record.commandLine = entry.commandLine;
      record.restartable = this.canRestart(tracked);
    }
  }

  private markExited(tracked: TrackedProcess, atMs: number, exitCode: number | null): void {
    const record = tracked.record;
    if (record.status === "exited") return;
    // Children it started just before exiting may only show up in the next snapshot.
    this.rememberFormerParent(record.pid, {
      owner: record.owner,
      processId: record.processId,
      role: record.role,
      startedAtMs: tracked.startedAtMs,
      endedAtMs: atMs,
      cwd: record.cwd ?? this.ownerCwds.get(tracked.ownerKey) ?? null,
    });
    // An agent that finished its turn is noise once gone; its children stay listed on their own.
    if (record.role === "agent") {
      this.tracked.delete(record.processId);
      this.exitedAgentParents.set(record.processId, { ownerKey: tracked.ownerKey, parentProcessId: record.parentProcessId });
      if (this.exitedAgentParents.size > MAX_EXITED_AGENT_PARENTS) this.pruneExitedAgentParents();
      return;
    }
    record.status = "exited";
    record.endedAt = new Date(atMs).toISOString();
    record.endReason = tracked.stopRequest ?? "exited";
    record.exitCode = exitCode;
    record.cpuPercent = null;
    record.ports = [];
  }

  /**
   * Keeps the links that a live agent leads through to its spawn, and those of agents that exited recently,
   * whose children may only show up later. The others are dropped.
   */
  private pruneExitedAgentParents(): void {
    const needed = new Set<string>();
    const keep = (processId: string | null) => {
      for (let id = processId; id && !needed.has(id); id = this.exitedAgentParents.get(id)?.parentProcessId ?? null) {
        if (!this.exitedAgentParents.has(id)) return;
        needed.add(id);
      }
    };
    for (const tracked of this.tracked.values()) if (tracked.record.role === "agent") keep(tracked.record.parentProcessId);
    for (const former of this.formerParents.values()) if (former.role === "agent") keep(former.processId);
    for (const id of this.exitedAgentParents.keys()) if (!needed.has(id)) this.exitedAgentParents.delete(id);
  }

  private pruneExited(key: string): void {
    const exited = [...this.tracked.values()]
      .filter((tracked) => tracked.ownerKey === key && tracked.record.status === "exited")
      .sort((left, right) => Date.parse(left.record.endedAt ?? "") - Date.parse(right.record.endedAt ?? ""));
    for (const tracked of exited.slice(0, Math.max(0, exited.length - MAX_EXITED_PER_OWNER))) this.tracked.delete(tracked.record.processId);
  }

  /**
   * Stops the processes `select` picks, and returns them. Selection runs on a fresh snapshot, so
   * children started since the last poll are included and a reused PID is never signalled.
   */
  private async terminate(select: () => TrackedProcess[], force: boolean, options?: { onlyThese?: boolean }): Promise<TrackedProcess[]> {
    // Without a fresh table, stop nothing rather than signal what may no longer be the tracked process.
    if (!await this.refresh()) throw new Error(UNVERIFIED_PROCESSES_MESSAGE);
    const targets = select();
    const live = targets.filter((tracked) => tracked.record.status !== "exited");
    if (live.length === 0) return targets;
    const owners = new Map<string, OwnedProcessOwner>();
    for (const tracked of live) {
      tracked.stopRequest = force ? "killed" : "stopped";
      tracked.record.status = "stopping";
      owners.set(tracked.ownerKey, tracked.record.owner);
    }
    for (const [key, owner] of owners) this.emit(key, owner);

    const { terminator } = this.options;
    const pids = live.map((tracked) => tracked.record.pid);
    if (!force) {
      const delivered = await terminator.requestExit(pids);
      if (delivered) await this.waitUntil(() => pids.every((pid) => !terminator.isAlive(pid)), this.gracefulStopMs);
    }
    let remaining = live.filter((tracked) => terminator.isAlive(tracked.record.pid));
    if (remaining.length > 0 && !force) {
      // A process that exited during the graceful wait may have handed its PID to another
      // program; re-check identities before the forced signal.
      if (!await this.refresh()) {
        for (const tracked of live) if (tracked.record.status === "stopping") tracked.record.status = "running";
        for (const [key, owner] of owners) this.emit(key, owner);
        throw new Error(UNVERIFIED_PROCESSES_MESSAGE);
      }
      remaining = remaining.filter((tracked) => tracked.record.status !== "exited" && terminator.isAlive(tracked.record.pid));
    }
    if (remaining.length > 0) {
      for (const tracked of remaining) tracked.stopRequest = "killed";
      const forced = remaining.map((tracked) => tracked.record.pid);
      await (options ? terminator.forceExit(forced, options) : terminator.forceExit(forced));
      await this.waitUntil(() => remaining.every((tracked) => !terminator.isAlive(tracked.record.pid)), 3_000);
    }
    const endedAt = this.now();
    for (const tracked of live) {
      if (!terminator.isAlive(tracked.record.pid) && !tracked.child) this.markExited(tracked, endedAt, null);
      else if (terminator.isAlive(tracked.record.pid)) tracked.record.status = "running";
    }
    for (const [key, owner] of owners) this.emit(key, owner);
    await this.refresh();
    return targets;
  }

  private async restart(tracked: TrackedProcess, cancelled: () => boolean): Promise<void> {
    const { record } = tracked;
    const spawnCommand = this.options.spawnCommand;
    if (!spawnCommand || !record.restartable || !record.commandLine || !record.cwd) {
      throw new Error("BuildWarden cannot start this command again.");
    }
    if (!this.pathExists(record.cwd)) throw new Error("The workspace folder no longer exists.");
    const commandLine = record.commandLine;
    const argv = tracked.argv;
    const cwd = record.cwd;
    if (record.status !== "exited") {
      const selected = await this.terminate(() => this.subtree(tracked), false);
      // Two instances would compete for the same port or repeat the same job.
      const survivors = selected.filter((process) => process.record.status !== "exited" && this.options.terminator.isAlive(process.record.pid));
      if (survivors.length > 0) {
        throw new Error(`${survivors.map((process) => `${process.record.name} (PID ${String(process.record.pid)})`).join(", ")} did not stop, so BuildWarden did not start the command again.`);
      }
    }

    // Checked right before starting: the owner may have been stopped or removed while this waited.
    if (cancelled() || this.disposed) throw new Error("The restart was cancelled because the processes were stopped.");
    const child = spawnCommand({ commandLine, argv, cwd });
    if (typeof child.pid !== "number") {
      child.on("error", () => undefined);
      throw new Error("The command could not be started again.");
    }
    const startedAtMs = this.now();
    const replacement: TrackedProcess = {
      record: {
        ...record,
        processId: `${String(child.pid)}-${String(startedAtMs)}`,
        pid: child.pid,
        parentProcessId: null,
        role: "restarted",
        startedAt: new Date(startedAtMs).toISOString(),
        endedAt: null,
        status: "running",
        endReason: null,
        exitCode: null,
        cpuPercent: null,
        memoryBytes: null,
        ports: [],
        restartOfProcessId: record.processId,
        // BuildWarden started this one itself.
        attribution: "tree",
        restartable: true,
        hasOutput: true,
      },
      ownerKey: tracked.ownerKey,
      startedAtMs,
      argv,
      displayArgv: displayArgvFor(argv) ?? tracked.displayArgv,
      lastCpuTimeMs: null,
      lastSampleAtMs: null,
      stopRequest: null,
      output: { text: "", truncated: false, version: ++nextOutputVersion, served: [] },
      child,
    };
    const append = (chunk: Buffer | string) => {
      const output = replacement.output!;
      output.text += chunk.toString();
      output.version = ++nextOutputVersion;
      if (output.text.length > OUTPUT_LIMIT_CHARS) {
        output.text = output.text.slice(output.text.length - OUTPUT_LIMIT_CHARS);
        output.truncated = true;
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (error) => append(`\n${error.message}\n`));
    child.on("exit", (code) => {
      replacement.child = null;
      this.markExited(replacement, this.now(), code);
      this.emit(replacement.ownerKey, replacement.record.owner);
    });
    this.tracked.set(replacement.record.processId, replacement);
    this.emit(replacement.ownerKey, replacement.record.owner);
    this.requestPoll(FIRST_POLL_DELAY_MS);
  }

  private async waitUntil(condition: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = this.now() + timeoutMs;
    while (!condition() && this.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  private ownerFromKey(key: string): OwnedProcessOwner | null {
    for (const tracked of this.tracked.values()) if (tracked.ownerKey === key) return tracked.record.owner;
    const separator = key.indexOf(":");
    const kind = key.slice(0, separator);
    return kind === "run" || kind === "chat" ? { kind, id: key.slice(separator + 1) } : null;
  }

  private emit(key: string, owner: OwnedProcessOwner): void {
    const snapshot = this.buildSnapshot(owner);
    const signature = JSON.stringify(snapshot.processes);
    if (this.lastEmitted.get(key) === signature) return;
    this.lastEmitted.set(key, signature);
    this.options.onChange(snapshot);
  }
}
