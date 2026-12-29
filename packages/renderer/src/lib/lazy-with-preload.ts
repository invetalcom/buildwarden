import { createElement, lazy, useEffect, useState, type ComponentType, type FunctionComponent } from "react";

export type PreloadableComponent<Props> = FunctionComponent<Props> & { preload: () => Promise<unknown> };

/**
 * Like `lazy`, but the code can be loaded ahead of the first use. A loaded component then renders
 * directly: `lazy` always suspends once, even for loaded code, and React may show the fallback of a
 * page for up to 300 ms before it swaps in the content. Needs a `Suspense` boundary like `lazy`.
 */
export const lazyWithPreload = <Props extends object>(load: () => Promise<ComponentType<Props>>): PreloadableComponent<Props> => {
  let loaded: ComponentType<Props> | null = null;
  let loading: Promise<ComponentType<Props>> | null = null;
  const preload = () => (loading ??= load().then((component) => {
    loaded = component;
    return component;
  }).catch((error: unknown) => {
    // A failed preload must not decide the first real use.
    loading = null;
    throw error;
  }));
  const Lazy = lazy(() => preload().then((component) => ({ default: component as ComponentType<object> })));

  const Preloadable: FunctionComponent<Props> = (props) => {
    // Chosen once per mount: switching from the lazy tree to the direct one would remount the content.
    const [Loaded] = useState(() => loaded);
    return Loaded ? createElement(Loaded, props) : createElement(Lazy, props);
  };
  return Object.assign(Preloadable, { preload });
};

/** Long enough to stay out of the way of real work, but a busy window still gets its pages. */
const IDLE_TIMEOUT_MS = 2_000;

/** Loads the given components one after another while the window is idle. Pass a constant list. */
export const useIdlePreload = (components: readonly { preload: () => Promise<unknown> }[], enabled: boolean): void => {
  useEffect(() => {
    if (!enabled || typeof window.requestIdleCallback !== "function") return;
    let handle = 0;
    let cancelled = false;
    const loadFrom = (index: number) => {
      const component = components[index];
      if (!component || cancelled) return;
      handle = window.requestIdleCallback(() => {
        // The page itself reports a failed load when it is opened.
        void component.preload().catch(() => undefined).then(() => loadFrom(index + 1));
      }, { timeout: IDLE_TIMEOUT_MS });
    };
    loadFrom(0);
    return () => {
      cancelled = true;
      window.cancelIdleCallback(handle);
    };
  }, [components, enabled]);
};
