import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { join } from "node:path";
import { markAgentProcess } from "@buildwarden/shared";
import { prewarmProcessList, terminateAgentProcesses, type AgentShutdownScope } from "@buildwarden/agent-runtime";
import { resolveCodexProcessLaunch } from "./configuration";

const ownedProcessGroups = new WeakSet<ChildProcessWithoutNullStreams>();
const terminations = new WeakMap<ChildProcessWithoutNullStreams, { scope: AgentShutdownScope; promise: Promise<void> }>();
const TERMINATION_GRACE_MS = 1_000;

/** Starts the Codex CLI; on Windows a `.cmd` shim or bare name goes through {@link resolveCodexProcessLaunch}. */
export function spawnCodexProcess(command: string, args: string[], options: Omit<SpawnOptionsWithoutStdio, "shell">): ChildProcessWithoutNullStreams {
  const launch = resolveCodexProcessLaunch(command, args);
  const child = spawn(launch.command, launch.args, {
    ...options,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  // Guard against unhandled EPIPE if the child exits while a JSON-RPC message is being written.
  child.stdin?.on("error", () => {});
  if (process.platform !== "win32") ownedProcessGroups.add(child);
  // The end of the turn lists processes to stop only the agent; get that ready meanwhile.
  prewarmProcessList();
  return markAgentProcess(child);
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function signalChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  try { child.kill(signal); } catch { /* Already exited or failed to spawn. */ }
}

async function terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.pid === undefined) {
    if (!child.killed) signalChild(child, "SIGKILL");
    return;
  }
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"],
        { windowsHide: true, timeout: 5_000 }, (error) => {
          if (error) signalChild(child, "SIGKILL");
          resolve();
        });
    });
    return;
  }
  if (ownedProcessGroups.has(child)) {
    try {
      if (!signalGroup(child.pid, "SIGTERM")) return;
      // Do not cancel escalation on the leader's exit: descendants may still
      // own the group, including helpers that ignore SIGTERM.
      const deadline = Date.now() + TERMINATION_GRACE_MS;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(50, deadline - Date.now())));
        try {
          if (!signalGroup(child.pid, 0)) return;
        } catch {
          // Permission and other probe errors do not prove that the group exited.
        }
      }
      signalGroup(child.pid, "SIGKILL");
      return;
    } catch {
      // Never signal the host's group when the process was not launched by us.
    }
  }
  signalChild(child, "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, TERMINATION_GRACE_MS));
  if (child.exitCode === null && child.signalCode === null) signalChild(child, "SIGKILL");
}

/**
 * Stops Codex. `scope: "agent"` (a finished turn) ends only Codex itself, so commands it started
 * (dev servers, watchers) keep running; the default ends its whole process group or tree.
 */
export function terminateCodexProcess(child: ChildProcessWithoutNullStreams, scope: AgentShutdownScope = "tree"): Promise<void> {
  const existing = terminations.get(child);
  if (existing) {
    if (existing.scope === "tree" || scope === "agent") {
      return existing.promise;
    }
    // Allow escalating an in-flight/completed "agent" shutdown to full "tree" termination.
    const escalated = existing.promise.catch(() => undefined).then(() => terminate(child));
    terminations.set(child, { scope: "tree", promise: escalated });
    return escalated;
  }
  const pending = scope === "agent" && child.pid !== undefined
    // Without a process list, end the whole tree rather than leave Codex running.
    ? terminateAgentProcesses(child.pid).then((ended) => ended ? undefined : terminate(child))
    : terminate(child);
  terminations.set(child, { scope, promise: pending });
  return pending;
}
