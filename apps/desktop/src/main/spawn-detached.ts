import { spawn, type SpawnOptions } from "node:child_process";

/**
 * Starts a detached process and settles once the OS has started it or refused to. A spawn failure
 * (missing file, no permission) arrives as an `error` event after `spawn()` returns; without a
 * listener it would be an uncaught exception in the main process.
 */
export const spawnDetached = (command: string, args: string[], options: SpawnOptions): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
