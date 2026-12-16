import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";

/**
 * A PowerShell process kept open to list processes on Windows. Starting powershell.exe takes most
 * of a one-shot listing (about 250 ms, against about 55 ms for the query in a warm host), and every
 * finished agent turn waits for one listing. The host is started when the agent starts
 * ({@link prewarmWindowsProcessListHost}), so it is warm by the time the turn ends.
 *
 * It closes after a minute without use. It never keeps the process or worker alive: its handles are
 * unreferenced, and when the worker that started it ends, its stdin closes and PowerShell exits.
 */

const IDLE_CLOSE_MS = 60_000;

type PendingList = { marker: string; resolve: (output: string | null) => void; timer: ReturnType<typeof setTimeout> };

export class WindowsProcessListHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private output = "";
  private pending: PendingList | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly powershellPath: string,
    private readonly script: string,
    private readonly timeoutMs: number,
    private readonly spawnHost: typeof spawn = spawn,
    /** Runs once when the host starts, for example to load what the script needs. */
    private readonly warmupScript = "",
  ) {}

  /** Starts PowerShell now so a later {@link list} finds it ready. */
  prewarm(): void {
    try {
      this.ensureStarted();
      this.armIdleClose();
    } catch {
      // A later list falls back to a one-shot PowerShell.
    }
  }

  /** The script's output, or null when the host could not answer (the caller then runs a one-shot). */
  list(): Promise<string | null> {
    const next = this.queue.then(() => this.runOnce());
    this.queue = next.catch(() => undefined);
    return next;
  }

  close(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const child = this.child;
    this.child = null;
    this.output = "";
    this.settle(null);
    if (child && child.exitCode === null) {
      child.stdin.end();
      child.kill();
    }
  }

  private runOnce(): Promise<string | null> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureStarted();
    } catch {
      return Promise.resolve(null);
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const marker = `__buildwarden_list_end_${randomUUID().replace(/-/g, "")}__`;
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        // A host that does not answer is discarded; the next list starts a fresh one.
        this.close();
      }, this.timeoutMs);
      timer.unref?.();
      this.pending = { marker, resolve, timer };
      // One line, so the host runs it as one command. The marker is new for every list, so no
      // command line in the output can contain it.
      try {
        child.stdin.write(`try { ${this.script} } catch { }; [Console]::Out.Write('${marker}'); [Console]::Out.Flush()\n`, (error) => {
          if (error) this.close();
        });
      } catch {
        this.close();
      }
    }).finally(() => this.armIdleClose());
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    const child = this.spawnHost(this.powershellPath, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'SilentlyContinue'; " +
      (this.warmupScript ? `try { ${this.warmupScript} } catch { }; ` : "") +
      "while ($null -ne ($line = [Console]::In.ReadLine())) { Invoke-Expression $line }",
    ], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const forget = () => {
      if (this.child !== child) return;
      this.child = null;
      this.settle(null);
    };
    try {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.onOutput(child, chunk));
      child.stderr.resume();
      child.once("exit", forget);
      child.once("error", forget);
      child.stdin.on("error", forget);
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr] as unknown as Array<{ unref?: () => void }>) stream.unref?.();
    } catch (error) {
      // A host without its pipes cannot answer; the caller lists processes another way. Closing
      // its input, if it has one, ends the read loop.
      (child.stdin as { destroy?: () => void } | undefined)?.destroy?.();
      throw error;
    }
    this.child = child;
    this.output = "";
    return child;
  }

  private onOutput(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.child !== child) return;
    this.output += chunk;
    const pending = this.pending;
    if (!pending) {
      this.output = "";
      return;
    }
    const end = this.output.indexOf(pending.marker);
    if (end < 0) return;
    const result = this.output.slice(0, end);
    this.output = this.output.slice(end + pending.marker.length);
    this.settle(result);
  }

  private settle(output: string | null): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.resolve(output);
  }

  private armIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }
}
