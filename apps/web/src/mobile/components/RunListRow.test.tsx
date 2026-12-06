/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RunListItem } from "../data/selectors";
import { RunListRow } from "./RunListRow";

let root: Root | undefined;
let container: HTMLDivElement;
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { await act(async () => root?.unmount()); container?.remove(); });

const run = { id: "run", title: "Fix login", prompt: "Fix login", status: "completed", updatedAt: new Date().toISOString() } as unknown as RunListItem["run"];
const item = (name: string) => ({ run, project: { project: { id: "project", name } } }) as unknown as RunListItem;

describe("mobile run rows", () => {
  it("show a renamed project when the screen leaves the project name on by default", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const onOpen = vi.fn();
    await act(async () => root?.render(<RunListRow item={item("Website")} onOpen={onOpen} />));
    expect(container.textContent).toContain("Website");
    // The same run record: only the project name changed.
    await act(async () => root?.render(<RunListRow item={item("Storefront")} onOpen={onOpen} />));
    expect(container.textContent).toContain("Storefront");
    // Rows that hide the project skip the name.
    await act(async () => root?.render(<RunListRow item={item("Shop")} showProject={false} onOpen={onOpen} />));
    expect(container.textContent).not.toContain("Shop");
  });
});
