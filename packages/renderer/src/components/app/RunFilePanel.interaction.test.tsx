/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { DesktopApi } from "@buildwarden/shared";
import { beforeAll, expect, it, vi } from "vitest";
import { BuildWardenClientProvider } from "../../lib/buildwarden-client";
import { createElectronBuildWardenClient } from "../../lib/buildwarden-client-core";
import { RunFilePanel } from "./RunFilePanel";

beforeAll(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });

it.each([
  { path: "other/src/a.ts", deleted: true },
  // Only another file of the same name changed, so this one is missing rather than deleted.
  { path: "src/a.ts", deleted: false },
])("treats the missing file $path as deleted: $deleted", async ({ path, deleted }) => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = createElectronBuildWardenClient({
    getRunWorkspaceFile: vi.fn(async () => ({ path, content: null, sizeBytes: null, line: null, unavailableReason: "not-found" })),
  } as unknown as DesktopApi);
  try {
    await act(async () => root.render(
      <BuildWardenClientProvider client={client}>
        <RunFilePanel runId="run-1" target={{ path, line: null, column: null }} diffText="" diffPending diffLoaded={false} onRequestDiff={vi.fn()}
          diffSummary={{ files: [{ path: "other/src/a.ts", additions: 0, deletions: 3 }], totalFiles: 1, totalAdditions: 0, totalDeletions: 3 }} />
      </BuildWardenClientProvider>,
    ));
    expect(container.textContent!.includes("Deleted")).toBe(deleted);
    expect(container.textContent!.includes("File does not exist in this run workspace.")).toBe(!deleted);
    expect(container.querySelector('[aria-label="File view"]') === null).toBe(deleted);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the picked view across renders and opens the initial view again for a new target", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = createElectronBuildWardenClient({
    getRunWorkspaceFile: vi.fn(async () => ({ path: "src/a.ts", content: "a", sizeBytes: 1, line: null, unavailableReason: null })),
  } as unknown as DesktopApi);
  const summary = { files: [{ path: "src/a.ts", additions: 1, deletions: 0 }], totalFiles: 1, totalAdditions: 1, totalDeletions: 0 };
  const target = { path: "src/a.ts", line: null, column: null };
  const render = (next: typeof target) => act(async () => root.render(
    <BuildWardenClientProvider client={client}>
      <RunFilePanel runId="run-1" target={next} initialView="diff" diffText="" diffPending diffLoaded={false} onRequestDiff={vi.fn()} diffSummary={summary} />
    </BuildWardenClientProvider>,
  ));
  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="File view"] button')];
  const views = () => buttons().map((button) => `${button.textContent!}:${button.getAttribute("aria-pressed")!}`);
  try {
    await render(target);
    expect(views()).toEqual(["Diff:true", "File:false"]);
    await act(async () => buttons().find((button) => button.textContent === "File")!.click());
    expect(views()).toEqual(["Diff:false", "File:true"]);
    await render(target);
    expect(views()).toEqual(["Diff:false", "File:true"]);
    // Opening the file again from the list of changed files passes a new reference.
    await render({ ...target });
    expect(views()).toEqual(["Diff:true", "File:false"]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
