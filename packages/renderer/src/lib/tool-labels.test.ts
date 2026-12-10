import { describe, expect, it } from "vitest";
import { toolLabel, withoutWorkspaceCd, workspaceRelativePath } from "./tool-labels";

describe("toolLabel", () => {
  it("words the tools every agent has the same way", () => {
    expect(toolLabel("read_file")).toBe("Read");
    expect(toolLabel("run_shell")).toBe("Shell");
    for (const name of ["taskstop", "TaskStop", "task_stop"]) expect(toolLabel(name)).toBe("Stop task");
    expect(toolLabel("toolsearch")).toBe("Find tools");
  });

  it("spells out the name of any other tool", () => {
    expect(toolLabel("schedule_wakeup")).toBe("Schedule wakeup");
    expect(toolLabel("EnterWorktree")).toBe("Enter worktree");
    expect(toolLabel("mcp__browser__take_screenshot")).toBe("Take screenshot");
  });
});

describe("workspaceRelativePath", () => {
  it("shortens paths inside the workspace only", () => {
    const root = "C:\\work\\My Repo";
    expect(workspaceRelativePath("c:\\work\\my repo\\src\\App.tsx", root)).toBe("src/App.tsx");
    expect(workspaceRelativePath("C:/work/My Repo/src/", root)).toBe("src/");
    expect(workspaceRelativePath("C:\\work\\My Repo\\", root)).toBe(".");
    expect(workspaceRelativePath("C:\\work\\My Repo-2\\a.ts", root)).toBe("C:\\work\\My Repo-2\\a.ts");
    expect(workspaceRelativePath("/repo/src/a.ts", "/repo/")).toBe("src/a.ts");
    expect(workspaceRelativePath("/Repo/src/a.ts", "/repo")).toBe("/Repo/src/a.ts");
    expect(workspaceRelativePath("src/a.ts", "/repo")).toBe("src/a.ts");
    expect(workspaceRelativePath("/repo/a.ts", null)).toBe("/repo/a.ts");
  });
});

describe("withoutWorkspaceCd", () => {
  it("drops a change into the workspace, but no other", () => {
    expect(withoutWorkspaceCd('cd "C:\\work\\repo" && pnpm test', "C:\\work\\repo")).toBe("pnpm test");
    expect(withoutWorkspaceCd("cd /c/work/repo && pnpm test", "C:\\work\\repo")).toBe("pnpm test");
    expect(withoutWorkspaceCd("cd /repo/packages && pnpm test", "/repo")).toBe("cd /repo/packages && pnpm test");
    expect(withoutWorkspaceCd("pnpm test", "/repo")).toBe("pnpm test");
  });
});
