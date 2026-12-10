import { useEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from "react";

/** Keyboard navigation shared by the portaled menus of the run header and the sidebar. */
export function RunHeaderMenu({ label, onClose, children, menuRef, className, style }: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  menuRef?: RefObject<HTMLDivElement | null>;
  className?: string;
  style?: CSSProperties;
}) {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = menuRef ?? ownRef;
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }, [ref]);

  return <div ref={ref} role="menu" aria-label={label} className={className} style={style} onKeyDown={(event) => {
    // React also delivers the keys of a dialog that a menu item opened.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (event.key === "Escape" || event.key === "Tab") {
      event.stopPropagation();
      if (event.key === "Escape") event.preventDefault();
      onClose();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[index]?.focus();
  }}>{children}</div>;
}
