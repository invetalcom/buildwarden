import { useEffect, useRef } from "react";

/** Open surfaces, oldest first: Escape belongs to the last one. */
const openSurfaces: symbol[] = [];

const topDialog = (): Element | null => [...document.querySelectorAll("dialog[open]")].at(-1) ?? null;

/**
 * Closes a menu or popover on Escape and keeps the key from the app's own shortcuts, where it would
 * cancel the open run. A handler inside the surface goes first by calling preventDefault.
 */
export const useEscapeToClose = (open: boolean, onClose: () => void): void => {
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });

  useEffect(() => {
    if (!open) return;
    const surface = Symbol("surface");
    const dialogBelow = topDialog();
    openSurfaces.push(surface);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // A dialog opened from this surface takes Escape for itself.
      if (openSurfaces.at(-1) !== surface || topDialog() !== dialogBelow) return;
      event.preventDefault();
      close.current();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      openSurfaces.splice(openSurfaces.indexOf(surface), 1);
    };
  }, [open]);
};
