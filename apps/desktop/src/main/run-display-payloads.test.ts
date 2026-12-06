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
    const db = { getLatestChatForRun: vi.fn(() => ({ id: "chat" })), getChatDetail: vi.fn(() => detail) };
    const service = new ChatService({ db } as unknown as AppServiceContext, {} as never);
    const result = await service.getRunChat("run");
    expect(result?.steps.map((item) => item.id)).toEqual(["question"]);
  });
});
