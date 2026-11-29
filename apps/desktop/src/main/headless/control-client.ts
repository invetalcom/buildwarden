import { createConnection } from "node:net";
import { HostNotRunningError, type HostControlMethod, type HostControlRequest, type HostControlResponse } from "./control-protocol";

const NOT_RUNNING_CODES = new Set(["ENOENT", "ECONNREFUSED", "ENOTDIR"]);

/**
 * Requests a working host answers at once, because they only read its state or, like `stop`, answer
 * before they act. The others may take minutes (backups, CLI updates, provider checks) and have no deadline.
 */
const QUICK_METHODS = new Set<HostControlMethod>([
  "status", "stop", "listSessions", "proxyShow",
  "listProjects", "projectImpact", "projectToken",
  "listProviders", "findProvider", "detectProviders", "providerExecutables", "listModels", "modelImpact",
  "providerClis", "listAutomations", "listRuns", "storage", "cleanupImpact",
]);
const QUICK_TIMEOUT_MS = 30_000;

export class HostTimeoutError extends Error {}

const exchange = (socketPath: string, message: string, timeoutMs: number | null): Promise<string> => new Promise((resolve, reject) => {
  let received = "";
  const socket = createConnection(socketPath, () => socket.write(message));
  const timer = timeoutMs === null ? null : setTimeout(() => {
    socket.destroy();
    reject(new HostTimeoutError(`BuildWarden did not answer within ${String(Math.round(timeoutMs / 1000))} seconds. `
      + "The host may hang; see its log, or restart it."));
  }, timeoutMs);
  socket.once("close", () => {
    if (timer) clearTimeout(timer);
  });
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    received += chunk;
  });
  socket.on("end", () => resolve(received));
  socket.on("error", (error: NodeJS.ErrnoException) => reject(NOT_RUNNING_CODES.has(error.code ?? "")
    ? new HostNotRunningError("BuildWarden is not running for this data directory. Start it with `buildwarden serve`.")
    : error));
});

/** Sends a request to the headless host that owns the data directory. */
export const createHostControlClient = (socketPath: string, options: { quickTimeoutMs?: number } = {}): HostControlRequest =>
  async (method, ...input) => {
    const timeoutMs = QUICK_METHODS.has(method) ? options.quickTimeoutMs ?? QUICK_TIMEOUT_MS : null;
    const received = await exchange(socketPath, `${JSON.stringify({ method, input: input[0] })}\n`, timeoutMs);
    if (!received.trim()) throw new Error("BuildWarden closed the connection before it answered.");
    const response = JSON.parse(received) as HostControlResponse;
    if (!response.ok) throw new Error(response.error);
    return response.result as never;
  };
