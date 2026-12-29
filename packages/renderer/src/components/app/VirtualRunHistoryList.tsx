import { useCallback, useRef, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { RunHistoryCategoryGroup } from "./run-history-categories";
import type { RunHierarchyRow } from "./run-hierarchy";

/** A category header or a run, in display order. `group` is null in the flat view. `gap` is the space the plain list leaves below it. */
export type RunHistoryItem =
  | { kind: "category"; key: string; group: RunHistoryCategoryGroup; gap: boolean }
  | { kind: "run"; key: string; row: RunHierarchyRow; group: RunHistoryCategoryGroup | null; gap: boolean };

const RUN_ROW_ESTIMATE_PX = 62;
const CATEGORY_ROW_ESTIMATE_PX = 34;
const GAP_PX = 2;

/** Puts neighbouring rows of the same category together, so each category stays one named region. */
const groupByCategory = <T extends { item: RunHistoryItem }>(rows: readonly T[]) => {
  const groups: { group: RunHistoryCategoryGroup | null; rows: T[] }[] = [];
  for (const row of rows) {
    const current = groups.at(-1);
    if (current && current.group?.id === row.item.group?.id) current.rows.push(row);
    else groups.push({ group: row.item.group, rows: [row] });
  }
  return groups;
};

/** The scrolling run list for long histories: only the rows near the visible part are in the page. */
export const VirtualRunHistoryList = ({ items, renderRow, renderCategory }: Readonly<{
  items: readonly RunHistoryItem[];
  renderRow: (row: RunHierarchyRow) => ReactNode;
  renderCategory: (group: RunHistoryCategoryGroup) => ReactNode;
}>) => {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // A new function here makes the virtualizer lay out every row again, on each scroll step.
  const getItemKey = useCallback((index: number) => items[index]?.key ?? index, [items]);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) => (items[index]?.kind === "category" ? CATEGORY_ROW_ESTIMATE_PX : RUN_ROW_ESTIMATE_PX) + (items[index]?.gap ? GAP_PX : 0),
    overscan: 8,
    getItemKey,
    // The list is measured after the first render; until then, assume it is as tall as the window.
    initialRect: { width: window.innerWidth, height: window.innerHeight },
  });
  const visibleRows = virtualizer.getVirtualItems().flatMap(({ index, start }) => {
    const item = items[index];
    return item ? [{ item, index, start }] : [];
  });
  const renderItem = ({ item, index, start }: (typeof visibleRows)[number]) => (
    <div
      key={item.key}
      data-index={index}
      ref={virtualizer.measureElement}
      className={item.gap ? "absolute top-0 left-0 w-full pb-0.5" : "absolute top-0 left-0 w-full"}
      style={{ transform: `translateY(${String(start)}px)` }}
    >
      {item.kind === "category" ? renderCategory(item.group) : renderRow(item.row)}
    </div>
  );
  return (
    <div ref={scrollContainerRef} className="app-scrollbar min-h-0 flex-1 overflow-y-auto p-1.5">
      <div className="relative w-full" style={{ height: `${String(virtualizer.getTotalSize())}px` }}>
        {groupByCategory(visibleRows).map(({ group, rows }) => group ? (
          <section key={group.id} aria-label={`${group.name} runs`} data-run-history-category={group.id}>{rows.map(renderItem)}</section>
        ) : rows.map(renderItem))}
      </div>
    </div>
  );
};
