/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { RunWorktreeDiffSummaryResult } from "@buildwarden/shared";
import { beforeAll, expect, it } from "vitest";
import { CommitFileList } from "./CommitFileList";

beforeAll(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });

const render = async (load: () => Promise<unknown>, workspaceType: "local" | "worktree" = "worktree") => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = { getRunWorktreeDiffSummary: load as () => Promise<RunWorktreeDiffSummaryResult> };
  await act(async () => root.render(<CommitFileList runId="run-1" workspaceType={workspaceType} client={client} />));
  const text = container.textContent ?? "";
  await act(async () => root.unmount());
  return text;
};
const summary = {
  files: [
    { path: "src/total.ts", previousPath: null, additions: 4, deletions: 1 },
    { path: "logo.png", previousPath: null, additions: null, deletions: null },
  ],
  totalFiles: 2, totalAdditions: 4, totalDeletions: 1,
};

it("lists the files a commit takes and warns when they may include the user's own work", async () => {
  const worktree = await render(async () => ({ summary }));
  expect(worktree).toContain("2 files in this commit");
  expect(worktree).toContain("src/total.ts+4 -1");
  expect(worktree).toContain("logo.pngno line count");
  expect(worktree).not.toContain("your own uncommitted changes");
  expect(await render(async () => ({ summary }), "local")).toContain("your own uncommitted changes");
});

it("says when there is nothing to commit or the files cannot be listed", async () => {
  expect(await render(async () => ({ summary: { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0 } }))).toContain("no uncommitted changes");
  expect(await render(async () => { throw new Error("Git is busy"); })).toContain("Git is busy");
  expect(await render(async () => ({ worktreeUnavailable: true, diffUnavailableReason: "Worktree missing", summary: null }))).toContain("Worktree missing");
});
