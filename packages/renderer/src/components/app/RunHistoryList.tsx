import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "../../lib/cn";
import type { RunHistoryCategoryGroup } from "./run-history-categories";
import type { RunHierarchyRow } from "./run-hierarchy";

/** A category header or a run, in display order. `group` is null in the flat view. `gap` is the space the plain list leaves below it. */
export type RunHistoryItem =
  | { kind: "category"; key: string; group: RunHistoryCategoryGroup; gap: boolean }
  | { kind: "run"; key: string; row: RunHierarchyRow; group: RunHistoryCategoryGroup | null; gap: boolean };

/** Shorter lists stay whole in the page. */
const VIRTUALIZE_THRESHOLD = 60;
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

/**
 * The scrolling run list. Of a long history, only the rows near the visible part are in the page. Both
 * sizes use the same elements, so expanding a run past the limit keeps the scroll position and focus.
 */
export const RunHistoryList = ({ items, renderRow, renderCategory }: Readonly<{
  items: readonly RunHistoryItem[];
  renderRow: (row: RunHierarchyRow) => ReactNode;
  renderCategory: (group: RunHistoryCategoryGroup) => ReactNode;
}>) => {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const virtualized = items.length > VIRTUALIZE_THRESHOLD;
  // A new function here makes the virtualizer lay out every row again, on each scroll step.
  const getItemKey = useCallback((index: number) => items[index]?.key ?? index, [items]);
  const virtualizer = useVirtualizer({
    // Short lists are measured too: once a list passes the limit, the rows above the visible part keep their real height.
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) => (items[index]?.kind === "category" ? CATEGORY_ROW_ESTIMATE_PX : RUN_ROW_ESTIMATE_PX) + (items[index]?.gap ? GAP_PX : 0),
    overscan: 8,
    getItemKey,
    // By default heights are rounded, which adds up over a list of rows that are, say, 87.5 px tall.
    measureElement: (element) => element.getBoundingClientRect().height,
    // The list is measured after the first render; until then, assume it is as tall as the window.
    initialRect: { width: window.innerWidth, height: window.innerHeight },
  });
  // The browser itself keeps the position in a short list; a second correction would move it.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = virtualized ? undefined : () => false;
  const { measureElement } = virtualizer;
  const renderRows = useCallback((rows: readonly { item: RunHistoryItem; index: number; start?: number }[]) => {
    const renderItem = ({ item, index, start }: (typeof rows)[number]) => (
      <div
        key={item.key}
        data-index={index}
        ref={measureElement}
        className={cn(item.gap && "pb-0.5", start !== undefined && "absolute top-0 left-0 w-full")}
        style={start === undefined ? undefined : { transform: `translateY(${String(start)}px)` }}
      >
        {item.kind === "category" ? renderCategory(item.group) : renderRow(item.row)}
      </div>
    );
    return groupByCategory(rows).map(({ group, rows: groupRows }) => group ? (
      <section key={group.id} aria-label={`${group.name} runs`} data-run-history-category={group.id}>{groupRows.map(renderItem)}</section>
    ) : groupRows.map(renderItem));
  }, [measureElement, renderCategory, renderRow]);
  // Scrolling renders this component again; a short list does not change then.
  const wholeList = useMemo(() => virtualized ? null : renderRows(items.map((item, index) => ({ item, index }))), [items, renderRows, virtualized]);
  return (
    <div ref={scrollContainerRef} className="app-scrollbar min-h-0 flex-1 overflow-y-auto p-1.5">
      <div className="relative w-full" style={virtualized ? { height: `${String(virtualizer.getTotalSize())}px` } : undefined}>
        {wholeList ?? renderRows(virtualizer.getVirtualItems().flatMap(({ index, start }) => {
          const item = items[index];
          return item ? [{ item, index, start }] : [];
        }))}
      </div>
    </div>
  );
};
