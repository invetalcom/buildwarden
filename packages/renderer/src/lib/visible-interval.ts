/**
 * Calls `callback` every `intervalMs` while the page is visible. A hidden page (a background tab,
 * a locked phone) makes no calls; when it shows again after a tick it missed, the callback runs at
 * once so the view is current. Returns the function that stops it.
 */
export function setVisibleInterval(callback: () => void, intervalMs: number): () => void {
  let missed = false;
  const tick = () => {
    if (document.hidden) {
      missed = true;
      return;
    }
    callback();
  };
  const onVisibility = () => {
    if (document.hidden || !missed) return;
    missed = false;
    callback();
  };
  const timer = window.setInterval(tick, intervalMs);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
