import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getAppliedDesignScheme, subscribeAppliedDesignScheme } from "../../lib/design-scheme";

const PAGE_SIZE = 24;
const hasCustomCss = () => Boolean(getAppliedDesignScheme()?.customization?.css?.trim());

interface SidebarRunListProps {
  count: number;
  className: string;
  renderRow: (index: number) => ReactNode;
}

/** Keep the same row parents when expanding a hierarchy crosses the windowing threshold. */
export const SidebarRunList = ({ count, className, renderRow }: SidebarRunListProps) => {
  // Custom CSS can wrap titles or vary row sizes. In that case the first page
  // cannot predict the others, so let the browser lay out every row.
  const customCss = useSyncExternalStore(subscribeAppliedDesignScheme, hasCustomCss, hasCustomCss);
  const windowed = count > PAGE_SIZE * 4 && !customCss
    && typeof IntersectionObserver !== "undefined" && typeof ResizeObserver !== "undefined";
  const list = useRef<HTMLDivElement>(null);
  const pages = Math.ceil(count / PAGE_SIZE);
  const [visible, setVisible] = useState<ReadonlySet<number>>(new Set());
  const [focused, setFocused] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!windowed) return;
    const container = list.current!;
    const first = container.firstElementChild!;
    const measure = () => {
      const height = first.getBoundingClientRect().height;
      if (height > 0) container.style.setProperty("--run-page-height", `${height}px`);
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(first);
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
    for (const page of container.children) observer.observe(page);
    return () => {
      observer.disconnect();
      resize.disconnect();
    };
  }, [pages, windowed]);

  return <div ref={list} className={className}>
    {Array.from({ length: pages }, (_, page) => {
      // Tab can enter from either end. Keep focus and both adjacent pages mounted
      // even when a keyboard user moves faster than intersection notifications.
      const mounted = !windowed || page === 0 || page === pages - 1 || visible.has(page)
        || (focused !== null && Math.abs(focused - page) <= 1);
      const start = page * PAGE_SIZE;
      return <div key={page} data-run-page={page} className={className}
        style={mounted ? undefined : { height: "var(--run-page-height)" }}
        onFocus={() => setFocused(page)}
        onBlur={() => setFocused(null)}>
        {mounted && Array.from({ length: Math.min(PAGE_SIZE, count - start) }, (_, offset) => renderRow(start + offset))}
      </div>;
    })}
  </div>;
};
