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
      kind: "run", row: runRow(String(index)), group: null, gap: true,
      get key() { readKeys.add(index); return String(index); },
    }));
    await act(async () => root.render(<VirtualRunHistoryList items={items} renderRow={renderRow} renderCategory={() => null} />));
    readKeys.clear();
    await scrollTo(6_400);
    expect(container.querySelector('[data-row="100"]')).not.toBeNull();
    expect(readKeys.size).toBeLessThan(100);
  });

  it("keeps the runs of a category in its named region after its header has scrolled away", async () => {
    const items = ["Features", "Bugs"].flatMap((name): RunHistoryItem[] => {
      const group = { id: name, name, color: "#55a8ff", count: 200, rows: Array.from({ length: 200 }, (_, index) => runRow(`${name}-${String(index)}`)) };
      return [
        { kind: "category", key: `category:${name}`, group, gap: false },
        ...group.rows.map((row): RunHistoryItem => ({ kind: "run", key: row.run.id, row, group, gap: false })),
      ];
    });
    await act(async () => root.render(<VirtualRunHistoryList items={items} renderRow={renderRow} renderCategory={(group) => <h4>{group.name}</h4>} />));
    const regions = () => [...container.querySelectorAll("section")].map((section) => section.getAttribute("aria-label"));
    expect(regions()).toEqual(["Features runs"]);

    await scrollTo(6_400);
    expect(container.querySelector("h4")).toBeNull();
    expect(container.querySelector('[aria-label="Features runs"] [data-row="Features-100"]')).not.toBeNull();

    await scrollTo(200 * 64);
    expect(regions()).toEqual(["Features runs", "Bugs runs"]);
    expect(container.querySelector('[aria-label="Bugs runs"] h4')?.textContent).toBe("Bugs");
  });
});
