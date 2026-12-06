/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BookmarkListEntry } from "@buildwarden/shared";
import { BookmarksScreen } from "./BookmarksScreen";

const push = vi.fn();
const listBookmarkEntries = vi.fn<() => Promise<BookmarkListEntry[]>>();
const getBookmarksWithSteps = vi.fn();
const getChatBookmarksWithSteps = vi.fn();
const app = {
  client: { listBookmarkEntries, getBookmarksWithSteps, getChatBookmarksWithSteps },
  snapshot: { models: [] },
  router: { push, back: vi.fn() },
};
vi.mock("../data/mobile-app-context", () => ({ useMobileApp: () => app }));

beforeAll(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
const container = document.createElement("div");
afterEach(() => { container.replaceChildren(); vi.clearAllMocks(); });

describe("mobile bookmarks", () => {
  it("lists run and chat bookmarks without downloading their steps", async () => {
    listBookmarkEntries.mockResolvedValue([
      { id: "rb", originalRunId: "run-1", title: "Fix the build", prompt: "Fix it", projectName: "Repo", modelId: "m", bookmarkedAt: "2026-12-01T10:00:00Z" },
      { id: "cb", originalChatId: "chat-1", title: "Design talk", prompt: "Talk", modelId: "m", status: "completed", bookmarkedAt: "2026-11-30T10:00:00Z" },
    ] as unknown as BookmarkListEntry[]);
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<BookmarksScreen />));
    expect(container.textContent).toContain("Fix the build");
    expect(container.textContent).toContain("Design talk");
    expect(getBookmarksWithSteps).not.toHaveBeenCalled();
    expect(getChatBookmarksWithSteps).not.toHaveBeenCalled();
    const rows = [...container.querySelectorAll("button")].filter((button) => /Fix the build|Design talk/.test(button.textContent ?? ""));
    await act(async () => rows.forEach((row) => row.click()));
    expect(push).toHaveBeenCalledWith({ name: "run", runId: "run-1", segment: "activity" });
    expect(push).toHaveBeenCalledWith({ name: "chat", chatId: "chat-1" });
    await act(async () => root.unmount());
  });
});
