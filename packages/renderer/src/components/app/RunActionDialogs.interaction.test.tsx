/** @vitest-environment happy-dom */

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RunActionDialogs } from "./RunActionDialogs";

type Props = ComponentProps<typeof RunActionDialogs>;

describe("RunActionDialogs confirmation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const renderConfirmation = (onResolveConfirmation: Props["onResolveConfirmation"]) => {
    act(() => root.render(<RunActionDialogs {...({
      busy: false,
      continueModelOptions: [],
      continuePrompt: "",
      commitDialogRun: null,
      publishDialogRun: null,
      branchPublishDialogRun: null,
      continueDialogRun: null,
      confirmDialog: { title: "Delete run?", message: "This cannot be undone.", confirmLabel: "Delete", confirmVariant: "danger" },
      onResolveConfirmation,
    } as unknown as Props)} />));
    const confirm = [...container.querySelectorAll("button")].find((button) => button.textContent === "Delete");
    if (!confirm) throw new Error("Confirm button not rendered.");
    return confirm;
  };

  it("ignores the later clicks of a double-click that began on an earlier dialog", () => {
    const resolve = vi.fn();
    const confirm = renderConfirmation(resolve);

    act(() => { confirm.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })); });
    expect(resolve).not.toHaveBeenCalled();

    act(() => { confirm.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("confirms from the keyboard, which reports no click count", () => {
    const resolve = vi.fn();
    const confirm = renderConfirmation(resolve);
    act(() => { confirm.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })); });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(true);
  });
});
