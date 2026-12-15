import { describe, expect, it, vi } from "vitest";
import { createRendererCrashRecovery } from "./renderer-crash-recovery";

const setup = (choice: "reload" | "quit" = "reload") => {
  const clock = { now: 1_000 };
  const options = {
    reload: vi.fn(),
    askAfterRepeatedCrash: vi.fn(async () => choice),
    quit: vi.fn(),
    now: () => clock.now,
  };
  return { clock, options, recovery: createRendererCrashRecovery(options) };
};

describe("renderer crash recovery", () => {
  it("reloads the page after a crash without asking", async () => {
    const { options, recovery } = setup();
    await recovery.onRendererGone("crashed");
    expect(options.reload).toHaveBeenCalledOnce();
    expect(options.askAfterRepeatedCrash).not.toHaveBeenCalled();
  });

  it("ignores a renderer that ended on purpose", async () => {
    const { options, recovery } = setup();
    await recovery.onRendererGone("clean-exit");
    expect(options.reload).not.toHaveBeenCalled();
  });

  it("asks once when the page crashes again within a minute", async () => {
    const { clock, options, recovery } = setup();
    await recovery.onRendererGone("crashed");
    clock.now += 59_000;
    await Promise.all([recovery.onRendererGone("crashed"), recovery.onRendererGone("crashed")]);
    expect(options.askAfterRepeatedCrash).toHaveBeenCalledOnce();
    expect(options.reload).toHaveBeenCalledTimes(2);
    expect(options.quit).not.toHaveBeenCalled();
  });

  it("quits instead of reloading when the user chooses so", async () => {
    const { options, recovery } = setup("quit");
    await recovery.onRendererGone("oom");
    await recovery.onRendererGone("oom");
    expect(options.quit).toHaveBeenCalledOnce();
    expect(options.reload).toHaveBeenCalledOnce();
  });

  it("reloads on its own again after a minute without a crash", async () => {
    const { clock, options, recovery } = setup();
    await recovery.onRendererGone("crashed");
    clock.now += 60_000;
    await recovery.onRendererGone("crashed");
    expect(options.reload).toHaveBeenCalledTimes(2);
    expect(options.askAfterRepeatedCrash).not.toHaveBeenCalled();
  });
});
