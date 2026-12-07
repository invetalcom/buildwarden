/** @vitest-environment happy-dom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_KEYBOARD_SHORTCUTS, type RunListItem } from "@buildwarden/shared";
import { createAppKeyboardShortcutHandler, type AppShortcutHandlerDeps } from "./app-keyboard-shortcuts";

const activeRun = {
  id: "run-1",
  projectId: "proj-1",
  status: "running",
  updatedAt: "2026-12-07T10:00:00.000Z",
} as unknown as RunListItem;

const makeDeps = (overrides: Partial<AppShortcutHandlerDeps> = {}): AppShortcutHandlerDeps => ({
  shortcuts: DEFAULT_KEYBOARD_SHORTCUTS,
  snapshotProjects: [],
  welcomeOpen: false,
  commandPaletteOpen: false,
  settingsOpen: false,
  bookmarksSelected: false,
  chatsSelected: false,
  selectedRunId: "run-1",
  runDetailRun: activeRun,
  runProjectId: "proj-1",
  openCommandPalette: vi.fn(),
  closeSettings: vi.fn(),
  openSettings: vi.fn(),
  goHome: vi.fn(),
  toggleSidebar: vi.fn(),
  selectRun: vi.fn(),
  openProject: vi.fn(),
  deleteRun: vi.fn(),
  cancelRun: vi.fn(),
  ...overrides,
});

const dispatchKey = (target: EventTarget, init: KeyboardEventInit, prePrevent = false) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (prePrevent) event.preventDefault();
  Object.defineProperty(event, "target", { value: target, configurable: true });
  return event;
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("createAppKeyboardShortcutHandler", () => {
  it("cancels an active run on Escape when focus is on non-editable page content", () => {
    const deps = makeDeps();
    const handler = createAppKeyboardShortcutHandler(deps);
    const event = dispatchKey(document.body, { key: "Escape" });

    handler(event);

    expect(deps.cancelRun).toHaveBeenCalledWith(activeRun);
    expect(event.defaultPrevented).toBe(true);
  });

  it("ignores already-prevented events", () => {
    const deps = makeDeps();
    const handler = createAppKeyboardShortcutHandler(deps);
    handler(dispatchKey(document.body, { key: "Escape" }, true));

    expect(deps.cancelRun).not.toHaveBeenCalled();
  });

  it("ignores Escape and Ctrl+D inside inputs, textareas, and contenteditable", () => {
    const deps = makeDeps();
    const handler = createAppKeyboardShortcutHandler(deps);
    const textarea = document.createElement("textarea");
    const input = document.createElement("input");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    document.body.append(textarea, input, editable);

    for (const el of [textarea, input, editable]) {
      handler(dispatchKey(el, { key: "Escape" }));
      handler(dispatchKey(el, { key: "d", ctrlKey: true }));
    }

    expect(deps.cancelRun).not.toHaveBeenCalled();
    expect(deps.deleteRun).not.toHaveBeenCalled();

    // Command palette shortcut still opens from an input.
    handler(dispatchKey(textarea, { key: "k", ctrlKey: true }));
    expect(deps.openCommandPalette).toHaveBeenCalledTimes(1);
  });

  it("never intercepts keys inside an embedded xterm terminal", () => {
    const deps = makeDeps();
    const handler = createAppKeyboardShortcutHandler(deps);
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const helper = document.createElement("textarea");
    xterm.append(helper);
    document.body.append(xterm);

    handler(dispatchKey(helper, { key: "Escape" }));
    handler(dispatchKey(helper, { key: "d", ctrlKey: true }));
    handler(dispatchKey(helper, { key: "m", ctrlKey: true }));
    handler(dispatchKey(helper, { key: "k", ctrlKey: true }));

    expect(deps.cancelRun).not.toHaveBeenCalled();
    expect(deps.deleteRun).not.toHaveBeenCalled();
    expect(deps.toggleSidebar).not.toHaveBeenCalled();
    expect(deps.openCommandPalette).not.toHaveBeenCalled();
  });

  it("does not fire Escape when a menu/listbox popover or modal dialog is open", () => {
    const deps = makeDeps();
    const handler = createAppKeyboardShortcutHandler(deps);

    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.append(menu);
    handler(dispatchKey(document.body, { key: "Escape" }));
    expect(deps.cancelRun).not.toHaveBeenCalled();

    menu.remove();
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    handler(dispatchKey(document.body, { key: "Escape" }));
    handler(dispatchKey(document.body, { key: "k", ctrlKey: true }));
    expect(deps.cancelRun).not.toHaveBeenCalled();
    expect(deps.openCommandPalette).not.toHaveBeenCalled();
  });
});
