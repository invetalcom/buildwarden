/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CommandPalette, type CommandPaletteItem } from "./CommandPalette";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  document.querySelector("#opener")?.remove();
  root = null;
  container = null;
});

const press = (target: Element, key: string, init: KeyboardEventInit = {}) => act(async () => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
});

const item = (id: string, overrides: Partial<CommandPaletteItem> = {}): CommandPaletteItem => ({
  id, title: id, section: "Commands", onSelect: vi.fn(), ...overrides,
});

describe("CommandPalette", () => {
  it("skips disabled results, keeps the highlight in view and runs it with Enter", async () => {
    const items = [item("First"), item("Locked", { disabled: true }), item("Third")];
    const onClose = vi.fn();
    const scrolled: string[] = [];
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this.textContent ?? "");
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<CommandPalette open items={items} onClose={onClose} />));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search commands"]')!;
    const active = () => document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent ?? "";

    expect(active()).toContain("First");
    await press(input, "ArrowDown");
    expect(active()).toContain("Third");
    expect(scrolled.at(-1)).toContain("Third");

    await press(input, "Enter", { isComposing: true });
    expect(items[2]!.onSelect).not.toHaveBeenCalled();
    await press(input, "Enter");
    expect(items[2]!.onSelect).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    scrollIntoView.mockRestore();
  });

  it("scrolls to the first command that can run when the ones above it are disabled", async () => {
    const items = [...Array.from({ length: 11 }, (_, index) => item(`Locked ${index}`, { disabled: true })), item("Runnable")];
    const scrolled: string[] = [];
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this.textContent ?? "");
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<CommandPalette open items={items} onClose={vi.fn()} />));
    expect(scrolled.at(-1)).toContain("Runnable");
    scrollIntoView.mockRestore();
  });

  it("keeps Tab inside the palette and gives focus back when it closes", async () => {
    const opener = document.createElement("button");
    opener.id = "opener";
    document.body.append(opener);
    opener.focus();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = (open: boolean) => act(async () => root?.render(<CommandPalette open={open} items={[item("First")]} onClose={vi.fn()} />));
    await render(true);

    const close = document.querySelector<HTMLButtonElement>('[aria-label="Close command palette"]')!;
    close.focus();
    await press(close, "Tab");
    expect(document.activeElement).toBe(document.querySelector('input[aria-label="Search commands"]'));

    await render(false);
    expect(document.activeElement).toBe(opener);
  });
});
