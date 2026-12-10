/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { RunWorktreeDiffSummaryResult } from "@buildwarden/shared";
import { beforeAll, expect, it, vi } from "vitest";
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

it("follows files that change while the dialog is open", async () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  const root = createRoot(container);
  let files = summary.files.slice(0, 1);
  const load = vi.fn(async () => ({ summary: { ...summary, files, totalFiles: files.length } }) as unknown as RunWorktreeDiffSummaryResult);
  const client = { getRunWorktreeDiffSummary: load };
  try {
    await act(async () => root.render(<CommitFileList runId="run-1" workspaceType="worktree" client={client} />));
    expect(container.textContent).toContain("1 file in this commit");
    files = summary.files;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(container.textContent).toContain("2 files in this commit");
    files = summary.files.slice(0, 1);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(container.textContent).toContain("1 file in this commit");
  } finally {
    await act(async () => root.unmount());
    const calls = load.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(calls);
    vi.useRealTimers();
  }
});

it("says when there is nothing to commit or the files cannot be listed", async () => {
  expect(await render(async () => ({ summary: { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0 } }))).toContain("no uncommitted changes");
  expect(await render(async () => { throw new Error("Git is busy"); })).toContain("Git is busy");
  expect(await render(async () => ({ worktreeUnavailable: true, diffUnavailableReason: "Worktree missing", summary: null }))).toContain("Worktree missing");
});
