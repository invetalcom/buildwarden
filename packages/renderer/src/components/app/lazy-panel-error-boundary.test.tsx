/** @vitest-environment happy-dom */

import { Suspense, act, lazy, useState } from "react";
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

  it("preserves healthy child state when resetKey changes and clears caught errors on resetKey change", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const StatefulDraft = ({ shouldThrow }: { shouldThrow: boolean }) => {
      const [draft, setDraft] = useState("initial");
      if (shouldThrow) throw new Error("pane boom");
      return (
        <div>
          <span data-testid="draft">{draft}</span>
          <button type="button" onClick={() => setDraft("unsaved note")}>Edit</button>
        </div>
      );
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LazyPanelErrorBoundary resetKey="run:a" label="page">
          <StatefulDraft shouldThrow={false} />
        </LazyPanelErrorBoundary>,
      ));
      await act(async () => container.querySelector("button")!.click());
      expect(container.querySelector('[data-testid="draft"]')?.textContent).toBe("unsaved note");

      // Changing focus to another pane updates resetKey without remounting healthy panes.
      await act(async () => root.render(
        <LazyPanelErrorBoundary resetKey="run:b" label="page">
          <StatefulDraft shouldThrow={false} />
        </LazyPanelErrorBoundary>,
      ));
      expect(container.querySelector('[data-testid="draft"]')?.textContent).toBe("unsaved note");

      // Once a crash occurs, navigating to another resetKey recovers without a full page reload.
      await act(async () => root.render(
        <LazyPanelErrorBoundary resetKey="run:b" label="page">
          <StatefulDraft shouldThrow />
        </LazyPanelErrorBoundary>,
      ));
      expect(container.querySelector('[role="alert"]')).not.toBeNull();

      await act(async () => root.render(
        <LazyPanelErrorBoundary resetKey="run:c" label="page">
          <StatefulDraft shouldThrow={false} />
        </LazyPanelErrorBoundary>,
      ));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[data-testid="draft"]')?.textContent).toBe("initial");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      consoleError.mockRestore();
    }
  });

  it("lets the user close an overlay whose own close control failed to load", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Palette = lazy(() => Promise.reject(new Error("Failed to fetch dynamically imported module")));
    const Host = () => {
      const [open, setOpen] = useState(true);
      return open ? (
        <LazyPanelErrorBoundary floating label="command palette" onDismiss={() => setOpen(false)}>
          <Suspense fallback={null}><Palette /></Suspense>
        </LazyPanelErrorBoundary>
      ) : <span>Closed</span>;
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Host />));
      await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
      expect(container.textContent).toContain("Reload BuildWarden");
      const close = [...container.querySelectorAll("button")].find((button) => button.textContent === "Close");
      await act(async () => close!.click());
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).toBe("Closed");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      consoleError.mockRestore();
    }
  });
});
