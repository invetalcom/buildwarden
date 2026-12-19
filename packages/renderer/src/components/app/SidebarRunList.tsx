import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getAppliedDesignScheme, subscribeAppliedDesignScheme } from "../../lib/design-scheme";

const PAGE_SIZE = 24;
const hasCustomCss = () => Boolean(getAppliedDesignScheme()?.customization?.css?.trim());

interface SidebarRunListProps<Row> {
  rows: readonly Row[];
  runId: (row: Row) => string;
  className: string;
  renderRow: (row: Row) => ReactNode;
}

/** Keep keyed rows under one parent even when a refresh moves a run between pages. */
export const SidebarRunList = <Row,>({ rows, runId, className, renderRow }: SidebarRunListProps<Row>) => {
  const count = rows.length;
  // Custom CSS can wrap titles or vary row sizes. In that case the first page
  // cannot predict the others, so let the browser lay out every row.
  const customCss = useSyncExternalStore(subscribeAppliedDesignScheme, hasCustomCss, hasCustomCss);
  const windowed = count > PAGE_SIZE * 4 && !customCss
    && typeof IntersectionObserver !== "undefined" && typeof ResizeObserver !== "undefined";
  const list = useRef<HTMLDivElement>(null);
  const pages = Math.ceil(count / PAGE_SIZE);
  const [visible, setVisible] = useState<ReadonlySet<number>>(new Set());
  const [focused, setFocused] = useState<string | null>(null);
  const focusIndex = focused === null ? -1 : rows.findIndex((row) => runId(row) === focused);
  const focusPage = Math.floor(focusIndex / PAGE_SIZE);
  useLayoutEffect(() => {
    if (!windowed) return;
    const container = list.current!;
    const measure = () => {
      // Page zero is always rendered. Leave the trailing gap to the list's spacing rule.
      const height = container.children[PAGE_SIZE - 1]!.getBoundingClientRect().bottom
        - container.firstElementChild!.getBoundingClientRect().top;
      if (height > 0) container.style.setProperty("--run-page-height", `${height}px`);
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(container);
    const observer = new IntersectionObserver((entries) => {
      setVisible((current) => {
        const next = new Set(current);
        for (const entry of entries) {
          const page = Number(entry.target.getAttribute("data-run-page"));
          if (entry.isIntersecting) next.add(page);
          else next.delete(page);
        }
        return next;
      });
    }, { root: container.closest("[data-run-scroll]"), rootMargin: "600px 0px" });
    for (const page of container.querySelectorAll(":scope > [data-run-page]")) observer.observe(page);
    return () => {
      observer.disconnect();
      resize.disconnect();
    };
  }, [pages, windowed]);

  const children: ReactNode[] = [];
  for (let page = 0; page < pages; page++) {
    // Keep both ends and the focused run's neighbors available for keyboard navigation.
    if (windowed && page > 0 && page < pages - 1) {
      const mounted = visible.has(page) || (focusIndex >= 0 && Math.abs(focusPage - page) <= 1);
      // The observer target reserves space when empty and overlays the same area
      // without taking up space when the actual rows are present.
      children.push(<div key={`page-${page}`} data-run-page={page} aria-hidden="true"
        className="pointer-events-none invisible w-full"
        style={{ height: "var(--run-page-height)", position: mounted ? "absolute" : undefined }} />);
      if (!mounted) continue;
    }
    const end = Math.min(count, (page + 1) * PAGE_SIZE);
    for (let index = page * PAGE_SIZE; index < end; index++) {
      const row = rows[index]!;
      const id = runId(row);
      children.push(<div key={`run-${id}`} onFocus={() => setFocused(id)} onBlur={() => setFocused(null)}>
        {renderRow(row)}
      </div>);
    }
  }
  return <div ref={list} className={`relative ${className}`}>{children}</div>;
};
