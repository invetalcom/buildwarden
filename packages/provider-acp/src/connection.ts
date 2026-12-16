import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { markAgentProcess, parseAcpCommandLine } from "@buildwarden/shared";
import { prewarmProcessList, terminateAgentProcesses, terminatePosixProcessTree, type AgentShutdownScope } from "@buildwarden/agent-runtime";

type JsonRpcId = number | string;
interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface AcpLaunch {
  command: string;
  args: string[];
  /** Windows resolves `.cmd` shims only through the shell, so the whole line runs there. */
  shellCommandLine?: string;
  env: Record<string, string>;
}

/** An error the agent returned for a request, keeping its JSON-RPC code. */
export class AcpRequestError extends Error {
  constructor(message: string, readonly code: number | undefined, readonly method: string) {
    super(message);
    this.name = "AcpRequestError";
  }
}

export { parseAcpCommandLine, parseAcpEnvironment } from "@buildwarden/shared";

export const resolveAcpLaunch = (commandLine: string, env: Record<string, string>, platform = process.platform): AcpLaunch => {
  const words = parseAcpCommandLine(commandLine);
  if (words.length === 0) throw new Error("Configure the command that starts the ACP agent.");
  return {
    command: words[0]!,
    args: words.slice(1),
    ...(platform === "win32" ? { shellCommandLine: commandLine.trim() } : {}),
    env,
  };
};

const ACP_EXIT_WAIT_MS = 5_000;

/**
 * Stops the agent and everything it started. Resolves once the kill has been carried out: on
 * Windows the agent runs below cmd.exe, and cmd.exe can report its exit before taskkill has
 * ended the agent, which would still hold the workspace open.
 */
const terminateProcessTree = async (child: ChildProcessWithoutNullStreams, scope: AgentShutdownScope): Promise<void> => {
  if (child.exitCode !== null) return;
  // After a finished turn only the agent ends, so a dev server it started keeps running. Without a
  // process list, fall through to ending the whole tree rather than leave the agent behind.
  if (scope === "agent" && child.pid && await terminateAgentProcesses(child.pid)) return;
  if (child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.once("exit", () => resolve());
      killer.once("error", () => {
        child.kill();
        resolve();
      });
    });
  }
  // The agent does not lead its own process group, so signalling it alone would leave the
  // commands it started running.
  if (child.pid && await terminatePosixProcessTree(child.pid)) return;
  child.kill("SIGTERM");
};

/** Newline-delimited JSON-RPC 2.0 over an agent process's stdio, as ACP specifies. */
export class AcpConnection {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private stderr = "";
  private readonly pending = new Map<JsonRpcId, {
    resolve: (value: unknown) => void; reject: (error: Error) => void; timeout?: NodeJS.Timeout; method: string; onAnswer?: () => void;
  }>();
  private readonly requestHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
  private readonly notificationHandlers = new Map<string, (params: unknown) => void>();

  constructor(
    private readonly launch: AcpLaunch,
    private readonly cwd: string,
    private readonly timeoutMs = 60_000,
  ) {}

  handleRequest(method: string, handler: (params: unknown) => Promise<unknown> | unknown): void {
    this.requestHandlers.set(method, handler);
  }

  handleNotification(method: string, handler: (params: unknown) => void): void {
    this.notificationHandlers.set(method, handler);
  }

  start(): void {
    if (this.child) return;
    const env = { ...process.env, ...this.launch.env };
    const child = this.launch.shellCommandLine
      ? spawn(this.launch.shellCommandLine, { cwd: this.cwd, env, stdio: "pipe", windowsHide: true, shell: true })
      : spawn(this.launch.command, this.launch.args, { cwd: this.cwd, env, stdio: "pipe", windowsHide: true });
    markAgentProcess(child);
    this.child = child;
    // The end of the turn lists processes to stop only the agent; get that ready meanwhile.
    prewarmProcessList();
    // Writing to an agent that already exited emits EPIPE here; unhandled, it would crash the worker.
    child.stdin.on("error", (error) => {
      this.rejectAll(new Error(`The ACP agent stopped reading input (${error.message}). ${this.stderr.trim()}`.trim()));
    });
    createInterface({ input: child.stdout }).on("line", (line) => this.handleLine(line));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString("utf8")}`.slice(-8_000);
    });
    child.on("error", (error) => this.rejectAll(new Error(`Could not start the ACP agent (${error.message}).`)));
    child.on("exit", (code, signal) => {
      // Later requests, notifications, and replies must not write to the closed pipe.
      if (this.child === child) this.child = null;
      this.rejectAll(new Error(`The ACP agent exited (${String(code ?? signal ?? "unknown")}). ${this.stderr.trim()}`.trim()));
    });
  }

  get diagnostics(): string {
    return this.stderr.trim();
  }

  /**
   * Stops the agent and resolves once it exited, so its workspace can be removed right after.
   * `scope: "agent"` (a finished turn) keeps commands the agent started running; the default ends
   * everything it started.
   */
  close(options: { scope?: AgentShutdownScope } = {}): Promise<void> {
    const scope = options.scope ?? "tree";
    // Every caller waits for the same exit, including one that closes again while it is pending.
    this.closing ??= (async () => {
      const child = this.child;
      this.child = null;
      this.rejectAll(new Error("The ACP agent connection closed."));
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      // The shutdown request (process discovery, then signals) finishes before the exit deadline
      // starts, so close() never resolves while it can still act on the agent. Its own steps are
      // bounded by their timeouts.
      await terminateProcessTree(child, scope).catch(() => undefined);
      // An agent may trap SIGTERM. Do not leave it running after the connection closes. The timer
      // starts only now: killing the launcher earlier would hide the agent below it from the
      // agent-scope process discovery.
      const forceKill = process.platform === "win32" ? undefined : setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 1_000);
      try {
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, ACP_EXIT_WAIT_MS).unref())]);
      } finally {
        clearTimeout(forceKill);
      }
    })();
    return this.closing;
  }

  private closing: Promise<void> | null = null;

  /**
   * `onAnswer` runs the moment the answer is read, before any later line of the same batch. The
   * awaited result arrives only after those lines were handled.
   */
  async request<T = unknown>(method: string, params: unknown, timeoutMs = this.timeoutMs, options: { onAnswer?: () => void } = {}): Promise<T> {
    const child = this.child;
    if (!child) throw new Error("The ACP agent is not running.");
    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      const timeout = timeoutMs > 0
        ? setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`The ACP agent did not answer ${method} in time.`));
        }, timeoutMs)
        : undefined;
      this.pending.set(id, { resolve, reject, timeout, method, ...(options.onAnswer ? { onAnswer: options.onAnswer } : {}) });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return await promise as T;
  }

  notify(method: string, params: unknown): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      return;
    }
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (pending.timeout) clearTimeout(pending.timeout);
      if (message.error) {
        pending.reject(new AcpRequestError(message.error.message || `ACP request failed: ${pending.method}`, message.error.code, pending.method));
      } else {
        pending.onAnswer?.();
        pending.resolve(message.result);
      }
      return;
    }
    if (message.method && message.id !== undefined) {
      void this.answer(message);
      return;
    }
    if (message.method) {
      try {
        this.notificationHandlers.get(message.method)?.(message.params);
      } catch {
        // A malformed notification must not stop the session.
      }
    }
  }

  private async answer(message: JsonRpcMessage): Promise<void> {
    const handler = this.requestHandlers.get(message.method ?? "");
    let reply: JsonRpcMessage;
    if (!handler) {
      reply = { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method ?? ""}` } };
    } else {
      try {
        reply = { jsonrpc: "2.0", id: message.id, result: (await handler(message.params)) ?? null };
      } catch (error) {
        reply = { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } };
      }
    }
    this.child?.stdin.write(`${JSON.stringify(reply)}\n`);
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timeout) clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
