/** @vitest-environment happy-dom */

import { Suspense, act, lazy } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { LazyPanelErrorBoundary } from "./lazy-panel-error-boundary";

describe("LazyPanelErrorBoundary", () => {
  it("floats the reload message over the window when a lazily loaded dialog cannot load", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Dialog = lazy(() => Promise.reject(new Error("Failed to fetch dynamically imported module")));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(
      <div>
        <main>Page</main>
        <LazyPanelErrorBoundary floating label="dialog">
          <Suspense fallback={null}><Dialog /></Suspense>
        </LazyPanelErrorBoundary>
      </div>,
    ));
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    const alert = container.querySelector('[role="alert"]');
    expect(container.textContent).toContain("Page");
    expect(alert?.textContent).toContain("The dialog could not be loaded.");
    expect(alert?.textContent).toContain("Reload BuildWarden");
    expect(alert?.className).toContain("fixed");
    await act(async () => root.unmount());
    container.remove();
    consoleError.mockRestore();
  });
});
