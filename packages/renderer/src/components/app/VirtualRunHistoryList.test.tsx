/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunHierarchyRow } from "./run-hierarchy";
import { VirtualRunHistoryList, type RunHistoryItem } from "./VirtualRunHistoryList";

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

beforeEach(() => {
  // happy-dom has no layout: give the scrolling list and its rows a height.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(64);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const runRow = (id: string) => ({ run: { id } }) as unknown as RunHierarchyRow;
const renderRow = (row: RunHierarchyRow) => <p data-row={row.run.id}>{row.run.id}</p>;
const scrollTo = (top: number) => act(async () => {
  const scroller = container.querySelector(".app-scrollbar")!;
  scroller.scrollTop = top;
  scroller.dispatchEvent(new Event("scroll"));
});

describe("VirtualRunHistoryList", () => {
  it("does not go through the whole history on each scroll step", async () => {
    const readKeys = new Set<number>();
    const items = Array.from({ length: 2_000 }, (_, index): RunHistoryItem => ({
      kind: "run", row: runRow(String(index)), gap: true,
      get key() { readKeys.add(index); return String(index); },
    }));
    await act(async () => root.render(<VirtualRunHistoryList items={items} renderRow={renderRow} renderCategory={() => null} />));
    readKeys.clear();
    await scrollTo(6_400);
    expect(container.querySelector('[data-row="100"]')).not.toBeNull();
    expect(readKeys.size).toBeLessThan(100);
  });
});
