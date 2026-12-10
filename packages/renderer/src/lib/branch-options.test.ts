import { describe, expect, it } from "vitest";
import { isRunBranchName, orderBranchNames } from "./branch-options";

const oldRunBranch = "kanban-0b1f7c2a-58a4-4b0e-9d52-0c6b1a7f3e11";

describe("branch options", () => {
  it("recognizes branches BuildWarden created for runs", () => {
    expect(isRunBranchName(oldRunBranch)).toBe(true);
    expect(isRunBranchName("fix-the-login-form-3f2a1b9c")).toBe(true);
    for (const name of ["main", "feature/login", "release-2026", "fix-deadline"]) expect(isRunBranchName(name)).toBe(false);
  });

  it("lists the selected branch first and run branches last", () => {
    expect(orderBranchNames([oldRunBranch, "develop", "main", "main"], "main")).toEqual(["main", "develop", oldRunBranch]);
    expect(orderBranchNames(["develop", oldRunBranch], oldRunBranch)).toEqual([oldRunBranch, "develop"]);
  });
});
