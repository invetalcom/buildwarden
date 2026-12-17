/** @vitest-environment happy-dom */

import { registerAppDialogHost } from "../../lib/app-dialogs";
import type {
  DesktopApi,
  ProjectForgeRequestDetailsResult,
  ProjectForgeRequestStatus,
} from "@buildwarden/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BuildWardenClientProvider } from "../../lib/buildwarden-client";
import { createElectronBuildWardenClient } from "../../lib/buildwarden-client-core";
import { ProjectPrMrTab } from "./ProjectPrMrTab";

// The diff body is irrelevant here, and the real renderer needs a browser layout engine.
vi.mock("@pierre/diffs/react", () => ({ FileDiff: () => null }));

const requestUrl = "https://github.com/acme/widgets/pull/17";

const requestDetails = (): ProjectForgeRequestDetailsResult => ({
  provider: "github",
  webBaseUrl: "https://github.com",
  repoLabel: "acme/widgets",
  request: {
    provider: "github",
    number: 17,
    title: "Improve request actions",
    url: requestUrl,
    state: "open",
    draft: false,
    author: "octocat",
    sourceBranch: "feat/actions",
    targetBranch: "main",
    createdAt: "2026-08-08T12:00:00.000Z",
    updatedAt: "2026-08-08T13:00:00.000Z",
    description: "Adds project request actions.",
    authorUser: null,
    labels: [],
    additions: 4,
    deletions: 1,
    changedFiles: 1,
    commentCount: 0,
    reviewCommentCount: 0,
  },
  activity: [],
  commits: [],
  files: [],
  reviewThreads: [],
  warnings: [],
});

const readyStatus = (overrides: Partial<ProjectForgeRequestStatus> = {}): ProjectForgeRequestStatus => ({
  state: "open",
  readiness: "ready",
  draft: false,
  mergeability: "mergeable",
  reviewDecision: "approved",
  headSha: "head-sha",
  checks: { completed: 1, total: 1, successful: 1, failed: 0, running: 0 },
  checkRuns: [],
  unresolvedThreadCount: 0,
  supportedActions: ["refresh", "open", "mark-draft", "merge", "close"],
  supportedMergeMethods: ["squash"],
  lastSyncedAt: "2026-08-08T13:00:00.000Z",
  ...overrides,
});

const createApi = (status: ProjectForgeRequestStatus, overrides: Partial<DesktopApi> = {}) => ({
  getProjectForgeAuthStatus: vi.fn(async () => ({
    provider: "github" as const,
    webBaseUrl: "https://github.com",
    repoLabel: "acme/widgets",
    hasToken: true,
  })),
  listProjectForgeRequests: vi.fn(async () => ({ provider: "github" as const, webBaseUrl: "https://github.com", repoLabel: "acme/widgets", items: [] })),
  fetchProjectPrMrDiff: vi.fn(async () => ({ diff: "", provider: "github" as const, number: 17, baseRef: "main" })),
  getProjectForgeRequestDetails: vi.fn(async () => requestDetails()),
  getProjectForgeRequestStatus: vi.fn(async () => status),
  updateProjectForgeRequest: vi.fn(async () => status),
  mergeProjectForgeRequest: vi.fn(async () => status),
  ...overrides,
}) as unknown as DesktopApi;

const mountedRoots: Array<{ root: Root; container: HTMLDivElement }> = [];
let projectSequence = 0;

const normalizedButtonText = (button: HTMLButtonElement) => button.textContent?.replace(/\s+/g, " ").trim();

const getButton = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
  .find((button) => normalizedButtonText(button) === label);

const waitForValue = async <T,>(read: () => T | undefined): Promise<T> => {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) break;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error("Timed out waiting for the project PR/MR UI to settle.");
};

const renderProjectRequest = async (api: DesktopApi) => {
  projectSequence += 1;
  const projectId = `project-interaction-${String(projectSequence)}`;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mountedRoots.push({ root, container });

  await act(async () => {
    root.render(
      <BuildWardenClientProvider client={createElectronBuildWardenClient(api)}>
        <ProjectPrMrTab
          projectId={projectId}
          modelOptions={[]}
          defaultModelId=""
          initialRequest={{ url: requestUrl, requestId: projectSequence }}
          onOpenProjectSettings={vi.fn()}
        />
      </BuildWardenClientProvider>,
    );
  });

  await waitForValue(() => getButton("Mark draft"));
  return projectId;
};

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let unregisterDialogs: (() => void) | undefined;

afterEach(async () => {
  for (const mounted of mountedRoots.splice(0)) {
    await act(async () => mounted.root.unmount());
    mounted.container.remove();
  }
  vi.restoreAllMocks();
  unregisterDialogs?.();
  unregisterDialogs = undefined;
  vi.unstubAllGlobals();
});

describe("ProjectPrMrTab request actions", () => {
  it("shows linked and HTML images in the conversation and only requests Git attachments through the project", async () => {
    const details = requestDetails();
    const attachment = "https://github.com/user-attachments/assets/1234";
    const dataUrl = "data:image/png;base64,AAAA";
    const badge = "https://storage.googleapis.com/review/explain.svg";
    const external = "https://storage.googleapis.com/review/config.png";
    details.request.description = `![Screenshot](${attachment})`;
    details.activity.push({
      id: "comment", provider: "github", kind: "comment", title: "commented", author: null,
      createdAt: null, updatedAt: null, path: null, line: null, state: null, url: null,
      body: `[![Explain Change](${badge})](https://example.com/explain)\n\n<img src="${external}" width="120" alt="Configuration">`,
    });
    const getProjectForgeIssueImage = vi.fn(async () => ({ dataUrl }));
    const projectId = await renderProjectRequest(createApi(readyStatus(), {
      getProjectForgeRequestDetails: async () => details, getProjectForgeIssueImage,
    }));
    const config = await waitForValue(() => document.querySelector('img[alt="Configuration"]') ?? undefined);
    expect(config.getAttribute("src")).toBe(external);
    expect(config.getAttribute("width")).toBe("120");
    expect(config.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(document.querySelector('a[href="https://example.com/explain"] > img[alt="Explain Change"]')?.getAttribute("src")).toBe(badge);
    expect(document.querySelector('img[alt="Screenshot"]')?.getAttribute("src")).toBe(dataUrl);
    expect(getProjectForgeIssueImage).toHaveBeenCalledExactlyOnceWith(projectId, { url: attachment, issueNumber: 17, includeReviews: true });
    expect(document.body.textContent).not.toContain("Load image from");
  });

  it.each([
    ["![Badge](http://example.org/badge.png)", "a"],
    ["**![Badge](http://example.org/badge.png)**", "strong > a"],
    ["**Build *![Badge](http://example.org/badge.png)***", "strong > em > a"],
  ])("approves an HTTP badge separately from its link in %s", async (label, selector) => {
    const details = requestDetails();
    details.request.description = `[${label}](https://example.org/build)`;
    const openExternalUrl = vi.fn(async () => ({ ok: true }));
    await renderProjectRequest(createApi(readyStatus(), { getProjectForgeRequestDetails: async () => details, openExternalUrl }));
    const approve = document.querySelector<HTMLButtonElement>('[aria-label="Load external image from example.org"]')!;
    expect(approve.closest("a")).toBeNull();
    expect(document.querySelector('img[alt="Badge"]')).toBeNull();
    await act(() => approve.click());
    expect(openExternalUrl).not.toHaveBeenCalled();
    const badge = document.querySelector<HTMLImageElement>(`${selector}[href="https://example.org/build"] > img[alt="Badge"]`)!;
    expect(badge.getAttribute("src")).toBe("http://example.org/badge.png");
    expect(badge.closest("button")).toBeNull();
    if (label.includes("Build")) expect(document.querySelector('strong > a[href="https://example.org/build"]')?.textContent).toBe("Build ");
  });

  it("falls back to the original HTTPS source when the host cannot read an attachment", async () => {
    const details = requestDetails();
    const url = "https://raw.githubusercontent.com/acme/widgets/main/image.svg";
    details.request.description = `![Diagram](${url})\n\n![Insecure](http://example.org/image)\n\n![Blocked](file:///private.png)`;
    await renderProjectRequest(createApi(readyStatus(), {
      getProjectForgeRequestDetails: async () => details,
      getProjectForgeIssueImage: async () => ({ dataUrl: null, fallback: "direct" }),
    }));
    const diagram = await waitForValue(() => document.querySelector('img[alt="Diagram"]') ?? undefined);
    expect(diagram.getAttribute("src")).toBe(url);
    expect(document.querySelector('img[alt="Insecure"], img[alt="Blocked"]')).toBeNull();
    expect(document.body.textContent).toContain("Load image from example.org");
    await act(() => { diagram.dispatchEvent(new Event("error")); });
    expect(document.body.textContent).toContain("Diagram — image unavailable");
  });

  it("requires approval before retrying an attachment rejected by the host", async () => {
    const details = requestDetails();
    const url = "https://github.com/user-attachments/assets/large";
    details.request.description = `[![Large](${url})](https://example.org/build)`;
    await renderProjectRequest(createApi(readyStatus(), {
      getProjectForgeRequestDetails: async () => details,
      getProjectForgeIssueImage: async () => { throw new Error("The image is too large."); },
    }));
    const approve = await waitForValue(() => document.querySelector<HTMLButtonElement>('[aria-label="Load external image from github.com"]') ?? undefined);
    expect(document.querySelector('img[alt="Large"]')).toBeNull();
    expect(approve.closest("a")).toBeNull();
    await act(() => approve.click());
    expect(document.querySelector('a > img[alt="Large"]')?.getAttribute("src")).toBe(url);
  });

  it("lists the open requests by itself and keeps the request it was opened for", async () => {
    const listProjectForgeRequests = vi.fn(async () => ({
      provider: "github" as const, webBaseUrl: "https://github.com", repoLabel: "acme/widgets",
      items: [{ ...requestDetails().request, number: 18, title: "Another request", url: "https://github.com/acme/widgets/pull/18" }],
    }));
    const projectId = await renderProjectRequest(createApi(readyStatus(), { listProjectForgeRequests }));

    await waitForValue(() => document.body.textContent?.includes("Another request") || undefined);
    expect(listProjectForgeRequests).toHaveBeenCalledExactlyOnceWith(projectId, { state: "open" });
    expect(document.body.textContent).toContain(requestDetails().request.title);
    expect(getButton("Fetch")).toBeUndefined();
  });

  it.each([[undefined, true], [true, true], [false, false]] as const)("offers Approve only where the host allows it (%s)", async (viewerCanApprove, offered) => {
    await renderProjectRequest(createApi(readyStatus(viewerCanApprove === undefined ? {} : { viewerCanApprove })));
    expect(Boolean(getButton("Approve"))).toBe(offered);
  });

  it("forwards the request URL and expected HEAD, then applies an updated draft state", async () => {
    const updated = readyStatus({
      readiness: "pending",
      draft: true,
      supportedActions: ["refresh", "open", "mark-ready", "close"],
      supportedMergeMethods: [],
    });
    const updateProjectForgeRequest = vi.fn(async () => updated);
    const api = createApi(readyStatus(), { updateProjectForgeRequest });
    const projectId = await renderProjectRequest(api);

    await act(async () => getButton("Mark draft")!.click());

    await waitForValue(() => getButton("Mark ready"));
    expect(updateProjectForgeRequest).toHaveBeenCalledWith(projectId, {
      prUrl: requestUrl,
      action: "mark-draft",
      expectedHeadSha: "head-sha",
    });
    expect(document.body.textContent).toContain("PR #17 is now a draft.");
  });

  it("forwards the selected merge method and expected HEAD, then applies the merged state", async () => {
    unregisterDialogs = registerAppDialogHost({ confirm: async () => true, showError: () => {} });
    const merged = readyStatus({
      state: "merged",
      readiness: "merged",
      supportedActions: ["refresh", "open"],
      supportedMergeMethods: [],
    });
    const mergeProjectForgeRequest = vi.fn(async () => merged);
    const api = createApi(readyStatus(), { mergeProjectForgeRequest });
    const projectId = await renderProjectRequest(api);

    await act(async () => getButton("Merge")!.click());
    const squashButton = await waitForValue(() => getButton("squash"));
    await act(async () => squashButton.click());

    await waitForValue(() => document.body.textContent?.includes("PR #17 was merged.") ? true : undefined);
    expect(mergeProjectForgeRequest).toHaveBeenCalledWith(projectId, {
      prUrl: requestUrl,
      method: "squash",
      expectedHeadSha: "head-sha",
    });
    expect(getButton("Merge")).toBeUndefined();
  });

  it("hides merge when the expected HEAD is unavailable", async () => {
    const mergeProjectForgeRequest = vi.fn();
    const api = createApi(readyStatus({ headSha: null }), { mergeProjectForgeRequest });

    await renderProjectRequest(api);

    expect(getButton("Merge")).toBeUndefined();
    expect(mergeProjectForgeRequest).not.toHaveBeenCalled();
  });

  it("renders project request mutation failures", async () => {
    const updateProjectForgeRequest = vi.fn(async () => {
      throw new Error("GitHub denied the request");
    });
    const api = createApi(readyStatus(), { updateProjectForgeRequest });
    await renderProjectRequest(api);

    await act(async () => getButton("Mark draft")!.click());

    await waitForValue(() => document.body.textContent?.includes("GitHub denied the request") ? true : undefined);
    expect(document.body.textContent).toContain("GitHub denied the request");
  });
});

describe("ProjectPrMrTab code map", () => {
  const storageKey = "buildwarden:project-pr-mr-diff-map-view";
  const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n";
  const toggle = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? undefined;

  it("switches Files changed between the diff and a map of the project checkout", async () => {
    const getProjectCodeMap = vi.fn(async () => ({
      files: [{ path: "src/a.ts", lines: 10 }, { path: "src/b.ts", lines: 20 }],
      truncated: false,
      workspaceUnavailable: false,
    }));
    const api = createApi(readyStatus(), {
      fetchProjectPrMrDiff: vi.fn(async () => ({ diff, provider: "github" as const, number: 17, baseRef: "main" })),
      getProjectCodeMap,
    });
    try {
      const projectId = await renderProjectRequest(api);
      const filesTab = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => normalizedButtonText(button)?.startsWith("Files changed"))!;
      await act(async () => filesTab.click());

      const codeMap = () => document.querySelector('[aria-label^="Code map"]');
      const showMap = await waitForValue(() => toggle("Show code map"));
      // The repository is only scanned once the map is actually requested.
      expect(codeMap()).toBeNull();
      expect(getProjectCodeMap).not.toHaveBeenCalled();

      await act(async () => showMap.click());
      await waitForValue(() => document.body.textContent?.includes("2 files") ? true : undefined);
      expect(getProjectCodeMap).toHaveBeenCalledExactlyOnceWith(projectId);
      expect(document.body.textContent).toContain("1 changed");
      expect(codeMap()?.getAttribute("aria-label")).toContain("2 files, 1 changed");
      expect(window.localStorage.getItem(storageKey)).toBe("1");

      await act(async () => toggle("Show the diff")!.click());
      expect(codeMap()).toBeNull();
      expect(toggle("Show code map")).toBeDefined();
      expect(window.localStorage.getItem(storageKey)).toBe("0");

      // Coming back to the map reuses the scan; only the rescan button reads the checkout again.
      await act(async () => toggle("Show code map")!.click());
      await waitForValue(() => document.body.textContent?.includes("2 files") ? true : undefined);
      expect(getProjectCodeMap).toHaveBeenCalledTimes(1);
      await act(async () => toggle("Rescan the repository")!.click());
      await waitForValue(() => getProjectCodeMap.mock.calls.length === 2 ? true : undefined);
      expect(getProjectCodeMap).toHaveBeenLastCalledWith(projectId);
    } finally {
      window.localStorage.removeItem(storageKey);
    }
  });
});
