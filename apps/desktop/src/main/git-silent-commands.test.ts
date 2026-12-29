import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
