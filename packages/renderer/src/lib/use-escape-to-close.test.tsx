/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useEscapeToClose } from "./use-escape-to-close";

const Surface = ({ open, onClose }: { open: boolean; onClose: () => void }) => {
  useEscapeToClose(open, onClose);
  return null;
};

let container: HTMLDivElement;
let root: Root;
/** Presses Escape and reports whether it would still reach the app's shortcuts. */
const pressEscape = () => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { document.body.dispatchEvent(event); });
  return !event.defaultPrevented;
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

it("takes Escape from the app's shortcuts only while the surface is open", () => {
  const onClose = vi.fn();
  act(() => root.render(<Surface open onClose={onClose} />));
  expect(pressEscape()).toBe(false);
  expect(onClose).toHaveBeenCalledOnce();
  act(() => root.render(<Surface open={false} onClose={onClose} />));
  expect(pressEscape()).toBe(true);
  expect(onClose).toHaveBeenCalledOnce();
});

it("closes only the surface opened last", () => {
  const closeFirst = vi.fn();
  const closeLast = vi.fn();
  const render = (lastOpen: boolean) => act(() => root.render(<><Surface open onClose={closeFirst} /><Surface open={lastOpen} onClose={closeLast} /></>));
  render(false);
  render(true);
  pressEscape();
  expect(closeLast).toHaveBeenCalledOnce();
  expect(closeFirst).not.toHaveBeenCalled();
  render(false);
  pressEscape();
  expect(closeFirst).toHaveBeenCalledOnce();
});

it("leaves Escape to a dialog opened from the surface", () => {
  const onClose = vi.fn();
  act(() => root.render(<Surface open onClose={onClose} />));
  const dialog = document.createElement("dialog");
  dialog.setAttribute("open", "");
  document.body.append(dialog);
  expect(pressEscape()).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
});
