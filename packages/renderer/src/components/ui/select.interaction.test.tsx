/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ComposerSelect } from "../app/RunComposer";
import { Select } from "./select";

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

const mount = async (node: React.ReactNode) => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(node));
};

const press = (target: Element, key: string) => act(async () => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
});

const options = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta", disabled: true },
  { value: "c", label: "Gamma" },
  { value: "d", label: "Delta" },
];

const activeLabel = (trigger: Element) => {
  const id = trigger.getAttribute("aria-activedescendant");
  return id ? document.getElementById(id)?.textContent : null;
};

describe("Select keyboard navigation", () => {
  it("opens on the selected option, skips disabled options and picks with Enter", async () => {
    const onValueChange = vi.fn();
    await mount(<Select value="a" options={options} onValueChange={onValueChange} ariaLabel="Letter" />);
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    trigger.focus();

    await press(trigger, "ArrowDown");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(activeLabel(trigger)).toBe("Alpha");

    await press(trigger, "ArrowDown");
    expect(activeLabel(trigger)).toBe("Gamma");
    await press(trigger, "End");
    expect(activeLabel(trigger)).toBe("Delta");
    await press(trigger, "ArrowUp");
    expect(activeLabel(trigger)).toBe("Gamma");

    await press(trigger, "Enter");
    expect(onValueChange).toHaveBeenCalledWith("c");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("scrolls the selected option into view every time the menu opens", async () => {
    const scrolled: string[] = [];
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this.textContent ?? "");
    });
    await mount(<Select value="d" options={options} onValueChange={vi.fn()} ariaLabel="Letter" />);
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    await press(trigger, "Enter");
    expect(scrolled).toEqual(["Delta"]);
    await press(trigger, "Escape");
    await press(trigger, "Enter");
    expect(scrolled).toEqual(["Delta", "Delta"]);
    scrollIntoView.mockRestore();
  });

  it("moves through search matches from the search field", async () => {
    const onValueChange = vi.fn();
    await mount(<Select value="a" options={options} onValueChange={onValueChange} searchable ariaLabel="Letter" />);
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    await press(trigger, "Enter");
    const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(search).not.toBeNull();

    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(search, "a");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(search, "ArrowDown");
    expect(document.getElementById(search.getAttribute("aria-activedescendant") ?? "")?.textContent).toBe("Gamma");
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(onValueChange).not.toHaveBeenCalled();
    await press(search, "Enter");
    expect(onValueChange).toHaveBeenCalledWith("c");
  });
});

describe("ComposerSelect keyboard navigation", () => {
  it("closes on Escape and picks with the arrow keys", async () => {
    const onChange = vi.fn();
    await mount(
      <ComposerSelect
        value="a"
        icon={() => null}
        iconClassName=""
        options={[{ value: "a", label: "Alpha" }, { value: "c", label: "Gamma" }]}
        onChange={onChange}
      />,
    );
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    trigger.focus();

    await press(trigger, "ArrowDown");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await press(trigger, "Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    await press(trigger, "ArrowDown");
    await press(trigger, "ArrowDown");
    expect(activeLabel(trigger)).toBe("Gamma");
    await press(trigger, "Enter");
    expect(onChange).toHaveBeenCalledWith("c");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });
});
