import { describe, expect, it } from "vitest";
import { findLatestUserStep, findNewestUserStepForCommand } from "./latest-user-step";

const step = (id: string, createdAt: string, metadata: Record<string, unknown> = {}) => ({ id, createdAt, metadataJson: JSON.stringify(metadata) });
const user = (commandType: string) => ({ source: "user", commandType });

describe("latest user step", () => {
  it("finds the last user step in list order", () => {
    const steps = [step("a", "2026-01-01", user("start")), step("b", "2026-01-02", user("follow-up")), step("c", "2026-01-03")];
    expect(findLatestUserStep(steps)?.id).toBe("b");
    expect(findLatestUserStep([step("c", "2026-01-03")])).toBeUndefined();
    expect(findLatestUserStep([])).toBeUndefined();
  });

  it("finds the newest user step of a command by time, whatever the list order", () => {
    const steps = [
      step("newest", "2026-01-05", user("follow-up")),
      step("older", "2026-01-02", user("follow-up")),
      step("other command", "2026-01-07", user("start")),
      step("agent", "2026-01-08", { commandType: "follow-up" }),
    ];
    expect(findNewestUserStepForCommand(steps, "follow-up")?.id).toBe("newest");
    expect(findNewestUserStepForCommand(steps, "review")).toBeUndefined();
  });

  it("takes the first of several steps with the same time", () => {
    const steps = [step("first", "2026-01-02", user("start")), step("second", "2026-01-02", user("start"))];
    expect(findNewestUserStepForCommand(steps, "start")?.id).toBe("first");
  });
});
