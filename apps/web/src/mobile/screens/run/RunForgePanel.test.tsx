/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { RunForgeRequestSummary, RunListItem } from "@buildwarden/shared";
import { MobileAppProvider, type MobileAppValue } from "../../data/mobile-app-context";
import { RunForgePanel } from "./RunForgePanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("renders images in mobile request descriptions, reviews and conversation comments", async () => {
  const run = { id: "run", projectId: "project", status: "completed" } as RunListItem;
  const summary: RunForgeRequestSummary = {
    provider: "gitlab", number: 7, url: "https://gitlab.example.com/group/repo/-/merge_requests/7",
    state: "open", readiness: "pending", reviewDecision: "none", supportedActions: [], supportedMergeMethods: [],
    checks: { completed: 0, total: 0, successful: 0, failed: 0, running: 0 }, title: "Update previews",
    draft: false, mergeability: "unknown", author: null, sourceBranch: "preview", targetBranch: "main",
    headSha: null, unresolvedThreadCount: 1, updatedAt: null, lastSyncedAt: "2026-01-01T00:00:00Z",
    syncError: null, stale: false,
  };
  const badge = "https://storage.googleapis.com/review/explain.svg";
  const review = "https://img.example.com/review.png";
  const dataUrl = "data:image/png;base64,AAAA";
  const getProjectForgeIssueImage = vi.fn(async () => ({ dataUrl }));
  const client = {
    capabilities: { gitMutations: true },
    onRunForgeRequestChanged: () => vi.fn(),
    getProjectForgeIssueImage,
    getRunForgeRequestDetails: async () => ({
      summary, request: { ...summary, description: [
        "![Upload](/uploads/abc/file.png) ![Screenshot][shot] ![Wrapped][wrapped] ![Local][local]",
        "",
        "[shot]: /uploads/abc/shot.png",
        "[wrapped]:",
        "  </uploads/abc/wrapped.png> \"Preview\"",
        "[local]: /other/local.png",
      ].join("\n") },
      activity: [
        { id: "comment", kind: "comment", title: "commented", body: `![Explain Change](${badge})` },
        { id: "approval", kind: "review", author: { username: "Sam" }, title: "reviewed: approved", body: "Looks good" },
        { id: "request", kind: "review", title: "reviewed: changes requested", body: null },
      ],
      reviewThreads: [{ id: "thread", path: "file.ts", comments: [{ id: "review", body: `![Review](${review})` }] }],
      commits: [], files: [], checks: [],
    }),
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <MobileAppProvider value={{ client } as unknown as MobileAppValue}>
        <RunForgePanel run={run} initialSummary={summary} onChanged={vi.fn()} />
      </MobileAppProvider>,
    ));
    expect(getProjectForgeIssueImage).toHaveBeenCalledTimes(3);
    for (const file of ["file", "shot", "wrapped"]) {
      expect(getProjectForgeIssueImage).toHaveBeenCalledWith("project", {
        url: `https://gitlab.example.com/group/repo/uploads/abc/${file}.png`, issueNumber: 7, includeReviews: false,
      });
    }
    expect(container.querySelector('img[alt="Upload"]')?.getAttribute("src")).toBe(dataUrl);
    expect(container.querySelector('img[alt="Screenshot"]')?.getAttribute("src")).toBe(dataUrl);
    expect(container.querySelector('img[alt="Wrapped"]')?.getAttribute("src")).toBe(dataUrl);
    expect(container.querySelector('img[alt="Local"]')).toBeNull();
    expect(container.querySelector('img[alt="Review"]')).toBeNull();
    const feedback = [...container.querySelectorAll("details")].find((section) => section.querySelector("summary")?.textContent?.includes("Feedback"))!;
    await act(() => {
      feedback.open = true;
      feedback.dispatchEvent(new Event("toggle"));
    });
    expect(container.querySelector('img[alt="Review"]')?.getAttribute("src")).toBe(review);
    expect(container.querySelector('img[alt="Explain Change"]')?.getAttribute("src")).toBe(badge);
    expect(feedback.textContent).toContain("Sam reviewed: approved");
    expect(feedback.textContent).toContain("Looks good");
    expect(feedback.textContent?.match(/reviewed: changes requested/g)).toHaveLength(1);
    expect(container.textContent).not.toContain("Load image from");
  } finally {
    await act(() => root.unmount());
  }
});
