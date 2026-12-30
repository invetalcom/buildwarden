import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { simpleGit, type SimpleGit } from "simple-git";
import { withoutSilentCommandDelay } from "../../../../packages/git-service/src/silent-commands";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "buildwarden-silent-git-"));
  await simpleGit(root).init();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

/** simple-git always arms one 50 ms timer when Git exits; the second one is the extra wait for output. */
const fiftyMsTimers = async (git: SimpleGit, args: string[]): Promise<number> => {
  const timers = vi.spyOn(globalThis, "setTimeout");
  await git.raw(args);
  // The exit timer may be armed just after the command resolved.
  await new Promise((resolve) => setImmediate(resolve));
  const count = timers.mock.calls.filter(([, delay]) => delay === 50).length;
  timers.mockRestore();
  return count;
};

/** Runs a Git command as a process that has exited, but whose output arrives a little later. */
const rawWithLateOutput = async (git: SimpleGit, late: { stdout?: string; stderr?: string; exitCode: number }): Promise<string> => {
  const spawn = vi.spyOn(childProcess, "spawn").mockImplementation((() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      child.emit("exit", late.exitCode);
      // After simple-git's 50 ms limit for an exited process, within its extra wait for silent ones.
      setTimeout(() => {
        child.stdout.end(late.stdout);
        child.stderr.end(late.stderr);
      }, 75);
    });
    return child;
  }) as unknown as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    return await git.raw(["status"]);
  } finally {
    spawn.mockRestore();
    syncBuiltinESMExports();
  }
};

describe("withoutSilentCommandDelay", () => {
  const silent = ["config", "--local", "core.longpaths", "true"];

  it("skips the extra wait after a command without output", async () => {
    // Fails when simple-git drops the wait, which makes this helper unnecessary.
    expect(await fiftyMsTimers(simpleGit(root), silent)).toBe(2);
    expect(await fiftyMsTimers(withoutSilentCommandDelay(simpleGit(root)), silent)).toBeLessThanOrEqual(1);
  });

  it("keeps the output, the empty result and the error of a command", async () => {
    const git = withoutSilentCommandDelay(simpleGit(root));
    await expect(git.raw(silent)).resolves.toBe("");
    await expect(git.raw(["config", "--local", "--get", "core.longpaths"])).resolves.toBe("true\n");
    await expect(git.raw(["rev-parse", "missing^{commit}"])).rejects.toThrow(/missing/);
  });

  it("still waits for output that arrives after Git has exited", async () => {
    const git = withoutSilentCommandDelay(simpleGit(root));
    await expect(rawWithLateOutput(git, { stderr: "late error", exitCode: 1 })).rejects.toThrow("late error");
    await expect(rawWithLateOutput(git, { stdout: "late output", exitCode: 0 })).resolves.toBe("late output");
  });
});
