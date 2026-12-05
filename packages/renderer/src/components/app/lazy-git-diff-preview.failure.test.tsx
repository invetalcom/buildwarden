/** @vitest-environment happy-dom */

import { act, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { GitDiffPreview } from "./lazy-git-diff-preview";

vi.mock("./git-diff-preview", () => {
  throw new Error("Failed to fetch dynamically imported module");
});

const Preview = GitDiffPreview as unknown as ComponentType<Record<string, never>>;

describe("GitDiffPreview when the viewer cannot load", () => {
  it("shows a reload action in place of the viewer and keeps the rest of the page", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<main><h1>Run</h1><Preview /></main>));
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.textContent).toContain("Run");
    expect(container.textContent).toContain("The diff viewer could not be loaded.");
    expect(container.textContent).toContain("Reload BuildWarden");
    await act(async () => root.unmount());
    container.remove();
    consoleError.mockRestore();
  });
});
