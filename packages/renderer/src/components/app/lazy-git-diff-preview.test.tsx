/** @vitest-environment happy-dom */

import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GitDiffPreview } from "./lazy-git-diff-preview";

const mounts = vi.hoisted(() => ({ count: 0 }));

vi.mock("./git-diff-preview", async () => {
  const { forwardRef, useEffect } = await import("react");
  return {
    GitDiffPreview: forwardRef<HTMLDivElement, { label: string }>(function Viewer({ label }, ref) {
      useEffect(() => {
        mounts.count += 1;
      }, []);
      return <div ref={ref}>{label}</div>;
    }),
  };
});

// The real viewer takes diff props; this stand-in shows a label.
const Preview = GitDiffPreview as unknown as ComponentType<{ label: string }>;

let root: Root;
let container: HTMLDivElement;
beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("GitDiffPreview", () => {
  it("keeps a viewer that loaded on first use mounted when its parent renders again", async () => {
    await act(async () => root.render(<Preview label="first" />));
    await vi.waitFor(() => expect(container.textContent).toBe("first"));
    expect(mounts.count).toBe(1);

    await act(async () => root.render(<Preview label="second" />));
    expect(container.textContent).toBe("second");
    expect(mounts.count).toBe(1);
  });
});
