/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Sheet } from "./Sheet";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("Sheet", () => {
  it("disables scrim, Escape, and close button when dismissable is false by default", async () => {
    const onClose = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(
      <Sheet open title="Busy mutation" dismissable={false} onClose={onClose}>
        <p>Working</p>
      </Sheet>,
    ));

    const closeButtons = [...document.body.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"]')];
    expect(closeButtons).toHaveLength(2);
    const [scrim, headerClose] = closeButtons;
    expect(headerClose!.disabled).toBe(true);
    await act(async () => {
      scrim!.click();
      headerClose!.click();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps explicit close button enabled when closeButtonDismissable is true while blocking scrim and Escape", async () => {
    const onClose = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(
      <Sheet open title="Approve command" dismissable={false} closeButtonDismissable onClose={onClose}>
        <p>Approval prompt</p>
      </Sheet>,
    ));

    const [scrim, headerClose] = [...document.body.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"]')];
    expect(headerClose!.disabled).toBe(false);
    await act(async () => {
      scrim!.click();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      headerClose!.click();
    });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
