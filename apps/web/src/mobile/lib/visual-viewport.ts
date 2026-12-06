import { useEffect } from "react";

export const VISUAL_VIEWPORT_HEIGHT_VARIABLE = "--m-visual-viewport-height";

/**
 * The height the shell should take while an on-screen keyboard covers part of the page, or null to
 * keep `100dvh`. Chrome on Android shrinks the layout viewport itself (`interactive-widget=
 * resizes-content`), so the two heights match and nothing is needed. iOS Safari ignores that hint
 * and only shrinks the visual viewport, which would leave the composer under the keyboard. A
 * pinch-zoomed page (scale above 1) also has a smaller visual viewport; that is not a keyboard.
 */
export function keyboardViewportHeight(viewport: Pick<VisualViewport, "height" | "scale">, layoutHeight: number): number | null {
  if (Math.abs(viewport.scale - 1) > 0.01) return null;
  return layoutHeight - viewport.height > 1 ? Math.round(viewport.height) : null;
}

/** Keeps the mobile shell above the iOS keyboard by sizing it to the visual viewport. */
export function useVisualViewportHeight(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    let frame = 0;
    const apply = () => {
      frame = 0;
      const height = keyboardViewportHeight(viewport, window.innerHeight);
      if (height === null) root.style.removeProperty(VISUAL_VIEWPORT_HEIGHT_VARIABLE);
      else root.style.setProperty(VISUAL_VIEWPORT_HEIGHT_VARIABLE, `${String(height)}px`);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(apply);
    };
    viewport.addEventListener("resize", schedule);
    apply();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      root.style.removeProperty(VISUAL_VIEWPORT_HEIGHT_VARIABLE);
    };
  }, []);
}
