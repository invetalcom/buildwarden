import { createTwoFilesPatch } from "diff";
import { describe, expect, it, vi } from "vitest";
import { capRunDiffForDisplay, describeOmittedDiffFiles, RUN_CHAT_CONTEXT_SOURCE, type ChatDetail, type ChatStepRecord } from "@buildwarden/shared";
import type { AppServiceContext } from "./services/app-service";
import { ChatService } from "./services/chat-service";

const filePatch = (path: string, lines: number) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${String(lines)} @@\n${"+line\n".repeat(lines)}`;

describe("diffs sent for display", () => {
  it("keeps whole files within the limit and lists the files it leaves out", () => {
    const small = filePatch("src/a.ts", 10);
    const large = filePatch("pnpm-lock.yaml", 400);
    const after = filePatch("src/b.ts", 10);
    const result = capRunDiffForDisplay({ diff: small + large + after, worktreeUnavailable: false }, small.length + 100);
    expect(result.diff).toBe(small);
    expect(result.omittedFiles).toEqual(["pnpm-lock.yaml", "src/b.ts"]);
    expect(result.omittedChars).toBe(large.length + after.length);
    expect(describeOmittedDiffFiles(result.omittedFiles!)).toContain("pnpm-lock.yaml, src/b.ts.");
  });

  it("leaves patches within the limit and patches without file headers whole", () => {
    const patch = { diff: filePatch("src/a.ts", 10), worktreeUnavailable: false };
    expect(capRunDiffForDisplay(patch)).toBe(patch);
    const folder = { diff: "x".repeat(200), worktreeUnavailable: false };
    expect(capRunDiffForDisplay(folder, 100)).toBe(folder);
  });

  it("cuts at headers Git wrote with quoted paths and names those files", () => {
    const quoted = (path: string, lines: number) =>
      `diff --git "a/${path}" "b/${path}"\n--- "a/${path}"\n+++ "b/${path}"\n@@ -0,0 +1,${String(lines)} @@\n${"+line\n".repeat(lines)}`;
    const umlaut = quoted("docs/\\303\\274bersicht.md", 100);
    const tab = quoted("data/a\\tb \\\"c\\\".json", 1);
    const result = capRunDiffForDisplay({ diff: umlaut + tab, worktreeUnavailable: false }, 50);
    expect(result.diff).toBe("");
    expect(result.omittedFiles).toEqual(["docs/übersicht.md", "data/a\tb \"c\".json"]);
    const renamed = `diff --git a/old.md "b/neu \\303\\244.md"\nsimilarity index 100%\n`;
    expect(capRunDiffForDisplay({ diff: filePatch("a.ts", 1) + renamed + "x".repeat(100), worktreeUnavailable: false }, 80).omittedFiles)
      .toEqual(["neu ä.md"]);
  });

  it("keeps literal characters outside the Basic Multilingual Plane in quoted paths", () => {
    // With core.quotePath off, Git quotes a path only for tabs, quotes or backslashes and leaves emoji as they are.
    const header = `diff --git "a/notes\\t\u{1F680}.md" "b/notes\\t\u{1F680}.md"\n${"+line\n".repeat(20)}`;
    expect(capRunDiffForDisplay({ diff: filePatch("a.ts", 1) + header, worktreeUnavailable: false }, 80).omittedFiles)
      .toEqual(["notes\t\u{1F680}.md"]);
  });

  it("names files whose plain paths contain ' b/', including renames", () => {
    const spaced = `diff --git a/docs b/guide.md b/docs b/guide.md\n--- a/docs b/guide.md\t\n+++ b/docs b/guide.md\t\n@@ -0,0 +1 @@\n${"+line\n".repeat(20)}`;
    const renamed = "diff --git a/old b/x.md b/new b/x.md\nsimilarity index 90%\nrename from old b/x.md\nrename to new b/x.md\n";
    const deleted = "diff --git a/gone b/y.md b/gone b/y.md\ndeleted file mode 100644\n--- a/gone b/y.md\t\n+++ /dev/null\n";
    const result = capRunDiffForDisplay({ diff: filePatch("a.ts", 1) + spaced + renamed + deleted, worktreeUnavailable: false }, 80);
    expect(result.omittedFiles).toEqual(["docs b/guide.md", "new b/x.md", "gone b/y.md"]);
  });

  it("cuts folder-run patches, which have no Git headers, at their files", () => {
    // The same patch text folder-diff.ts writes for each changed text file.
    const folderPatch = (path: string, lines: number) =>
      createTwoFilesPatch(`a/${path}`, `b/${path}`, "", "+line\n".repeat(lines), "", "", { context: 3 }).trim();
    const small = folderPatch("notes.md", 1);
    const diff = [small, folderPatch("data/big b.json", 200), "# Created binary file: logo.png", folderPatch("after.md", 1)].join("\n\n");
    const result = capRunDiffForDisplay({ diff, worktreeUnavailable: false }, small.length + 10);
    expect(result.diff).toBe(`${small}\n\n`);
    expect(result.omittedFiles).toEqual(["data/big b.json", "logo.png", "after.md"]);

    // A changed file that is not text follows a left-out text file.
    const changed = [small, folderPatch("big.md", 200), "# Changed large file: video.mp4", "# Changed binary file: icon.ico"].join("\n\n");
    expect(capRunDiffForDisplay({ diff: changed, worktreeUnavailable: false }, small.length + 10).omittedFiles)
      .toEqual(["big.md", "video.mp4", "icon.ico"]);
  });

  it("lists every file when even the first one is too large", () => {
    const result = capRunDiffForDisplay({ diff: filePatch("big.json", 100) + filePatch("small.ts", 1), worktreeUnavailable: false }, 50);
    expect(result.diff).toBe("");
    expect(result.omittedFiles).toEqual(["big.json", "small.ts"]);
  });
});

describe("run chats sent to clients", () => {
  it("leave out the hidden run context the model reads", async () => {
    const step = (id: string, metadata: Record<string, unknown>): ChatStepRecord => ({
      id, chatId: "chat", eventType: "log", title: id, content: id === "context" ? "x".repeat(90_000) : id,
      metadataJson: JSON.stringify(metadata), createdAt: "2026-12-01T10:00:00Z",
    });
    const detail = {
      chat: { id: "chat" },
      steps: [step("context", { source: RUN_CHAT_CONTEXT_SOURCE, hidden: true }), step("question", { source: "user" })],
    } as unknown as ChatDetail;
    const db = {
      getLatestChatForRun: vi.fn(() => detail.chat),
      getInitialChatHistory: vi.fn(() => ({ steps: detail.steps, page: { hasMore: false, beforeCursor: null, snapshotRevision: "rev" } })),
      listQueuedFollowUps: vi.fn(() => []),
    };
    const service = new ChatService({ db } as unknown as AppServiceContext, {} as never);
    const result = await service.getRunChat("run");
    expect(result?.steps.map((item) => item.id)).toEqual(["question"]);
  });
});
