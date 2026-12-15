/** @vitest-environment happy-dom */
import { registerAppDialogHost } from "../../lib/app-dialogs";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { renderWithBuildWardenClient as renderToStaticMarkup } from "../../lib/buildwarden-client-test-utils";
import { BuildWardenClientProvider } from "../../lib/buildwarden-client";
import { createElectronBuildWardenClient } from "../../lib/buildwarden-client-core";
import { composerDraftKey, composerDraftStore } from "../../lib/composer-draft-store";
import { CHAT_ATTACHMENT_LIMITS, type CouncilRound, type DesktopApi, type RunBrowserElementCapture } from "@buildwarden/shared";
import { attachCouncilFindings, councilFindingsAttachmentInfo } from "../../lib/council-findings-attachment";
import type { KeyboardShortcutId, OrchestrationDetail, RunDetail, RunRecord, RunWorkspacePanelId } from "@buildwarden/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { RunDetailPage, type RunDetailPageProps } from "./RunDetailPage";
import { preloadGitDiffPreview } from "./lazy-git-diff-preview";
import { RunNotesPanel } from "./RunNoteCard";
import { OrchestrationAgentsPanel } from "./OrchestrationAgentsPanel";

const capture: RunBrowserElementCapture = {
  id: "capture", runId: "run-1", annotationNumber: 1, tagName: "button", accessibleName: "Save", url: "https://example.com",
  locator: { selector: "button", segments: [] }, capturedAt: "2026-01-01T00:00:00.000Z", comment: "", pageTitle: "Preview", accessibleRole: "button",
  visibleText: "Save", sanitizedHtml: "<button>Save</button>", attributes: {}, computedStyles: {}, ancestry: [], frameworkHints: [],
  bounds: { x: 0, y: 0, width: 80, height: 24 },
  contextAttachment: { fileName: "element.txt", mimeType: "text/plain", dataBase64: "eA==" },
  screenshotAttachment: { fileName: "element.png", mimeType: "image/png", dataBase64: "eA==" },
};
vi.mock("./RunEmbeddedBrowser", () => ({
  RunEmbeddedBrowser: (props: { onElementSelected?: (capture: RunBrowserElementCapture) => void }) => <>
    <button onClick={() => props.onElementSelected?.(capture)}>Select element</button>
    <button onClick={() => props.onElementSelected?.({ ...capture, id: "late" })}>Select another element</button>
  </>,
}));

// Exercise the page's draft ownership without the composer's unrelated model menus and token work.
vi.mock("./RunComposer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./RunComposer")>();
  return { ...actual, RunComposer: (props: ComponentProps<typeof actual.RunComposer>) => (
    <div>
      {props.attachments}
      <textarea ref={props.promptInputRef} aria-label="Follow-up draft" value={props.prompt} onChange={(event) => props.onPromptChange(event.target.value)} />
      <button onClick={() => props.onAddAttachmentFiles?.([new File(["context"], "context.txt", { type: "text/plain" })])}>Attach context</button>
      <span data-attachment-count>{props.contextAttachmentFiles?.length ?? 0}</span>
      <button onClick={() => props.onModeChange("plan")}>Use plan mode</button>
      <span data-mode>{props.selectedMode}</span>
      <span data-busy={props.busy} />
      <button aria-label="Submit follow-up" disabled={props.submitDisabled} onClick={props.onSubmit}>Send</button>
    </div>
  ) };
});

beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // The diff viewer loads on first use in the app; static rendering needs it loaded beforehand.
  await preloadGitDiffPreview();
});

const run = (overrides: Partial<RunRecord> = {}): RunRecord => ({
  id: "run-1",
  projectId: "project-1",
  providerAccountId: "provider-1",
  modelId: "model-1",
  harnessType: "ai-sdk",
  mode: "code",
  workspaceType: "worktree",
  workspaceVcs: "git",
  prompt: "Improve quality",
  goalText: "Reach a quality score of 80",
  status: "completed",
  branchName: "feat/quality",
  worktreePath: "C:/repo/worktree",
  summary: "Quality improved",
  errorMessage: null,
  lastProviderResponseId: null,
  inputTokens: 1000,
  outputTokens: 500,
  listVisibility: "default",
  kind: "standard",
  labThreadId: null,
  parentRunId: null,
  rootRunId: null,
  lineageTitle: null,
  projectTaskId: null,
  delegationEnabled: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:05:00.000Z",
  startedAt: "2026-01-01T00:00:10.000Z",
  finishedAt: "2026-01-01T00:04:00.000Z",
  ...overrides,
});

const detail = (overrides: Partial<RunDetail> = {}): RunDetail => ({
  run: run(),
  steps: [
    { id: "prompt", runId: "run-1", eventType: "log", title: "Prompt", content: "Improve quality", metadataJson: JSON.stringify({ source: "user", mode: "code" }), createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "answer", runId: "run-1", eventType: "output", title: "Answer", content: "Quality improved", metadataJson: "{}", createdAt: "2026-01-01T00:04:00.000Z" },
  ],
  notes: [{ id: "note-1", runId: "run-1", content: "Verify coverage", status: "open", closedAt: null, createdAt: "2026-01-01T00:01:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z" }],
  diff: "diff --git a/src/App.tsx b/src/App.tsx\n+change",
  diffLoaded: true,
  workspacePath: "C:/repo/worktree",
  latestPromptRestorePoint: { createdAt: "2026-01-01T00:00:00.000Z", commandType: "initial" },
  ...overrides,
});

const panels: RunWorkspacePanelId[] = ["activity", "agents", "diff", "terminal", "browser", "notes", "chat"];
const baseProps = (runDetail: RunDetail): RunDetailPageProps => ({
  runDetail,
  busy: false,
  modelOptions: [{ id: "model-1", label: "GPT-5", modelId: "gpt-5", providerType: "ai-sdk", providerFamily: "openai" }],
  keyboardShortcuts: {} as Record<KeyboardShortcutId, string>,
  timelineDensity: "comfortable",
  showActivity: true,
  showAgents: false,
  showValidation: false,
  showDiff: false,
  showTerminal: false,
  showBrowser: false,
  showNotes: false,
  showChat: false,
  onRequestDiff: vi.fn(),
  onTogglePanel: vi.fn(),
  secondaryPanelPosition: "right",
  onSecondaryPanelPositionChange: vi.fn(),
  tileOrder: panels,
  tileLayout: Object.fromEntries(panels.map((panel) => [panel, { colSpan: panel === "activity" ? 7 : 5, rowSpan: 4 }])) as RunDetailPageProps["tileLayout"],
  onTileOrderChange: vi.fn(),
  onTileLayoutChange: vi.fn(),
  browserSession: { draftUrl: "", currentUrl: "", history: [], historyIndex: -1, reloadKey: 0 },
  terminalOpenLinksInApp: true,
  onTerminalOpenLinksInAppChange: vi.fn(),
  onBrowserSessionChange: vi.fn(),
  onOpenBrowserUrl: vi.fn(),
  onCancelRunShell: vi.fn(),
  onCancelRun: vi.fn(),
  onUndoRunToLastPrompt: vi.fn(),
  onRecoverInterruptedRun: vi.fn(),
  onCreateProjectTask: vi.fn(),
  onOpenChildRun: vi.fn(),
  onReviewChildRun: vi.fn(),
  onFollowUpRun: vi.fn(async () => undefined),
});

const changeText = async (element: HTMLTextAreaElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const clickText = async (container: ParentNode, text: string) => {
  const button = await vi.waitFor(() => {
    const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text);
    expect(found, `Button: ${text}`).toBeDefined();
    return found!;
  }, { timeout: 5_000 });
  await act(async () => button.click());
};
const mountDraftPage = async (overrides: Partial<RunDetailPageProps> = {}, api: Partial<DesktopApi> = {}) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const electronClient = createElectronBuildWardenClient({
    getRunVerification: vi.fn(async () => null),
    onRunEvent: () => () => undefined,
    onRunForgeRequestChanged: () => () => undefined,
    ...api,
  } as DesktopApi);
  const client = { ...electronClient, draftScopeId: crypto.randomUUID(), capabilities: { ...electronClient.capabilities, browserControl: Boolean(overrides.showBrowser) } };
  const render = async (next: RunDetail) => {
    await act(async () => root.render(<BuildWardenClientProvider client={client}>
      <RunDetailPage {...baseProps(next)} showActivity={false} {...overrides} />
    </BuildWardenClientProvider>));
  };
  await render(detail());
  return { client, container, render, hide: () => act(() => root.render(null)), cleanup: async () => { await act(async () => root.unmount()); container.remove(); } };
};

it("opens a changed file as a diff and closes the list of changed files", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const changed = detail({ diffSummary: {
    files: [{ path: "src/App.tsx", previousPath: null, additions: 1, deletions: 0 }], totalFiles: 1, totalAdditions: 1, totalDeletions: 0,
  } });
  const page = await mountDraftPage({ showActivity: true }, {
    getRunWorkspaceFile: vi.fn(async () => ({ path: "src/App.tsx", content: "change", sizeBytes: 6, line: null, unavailableReason: null })),
  } as unknown as Partial<DesktopApi>);
  const toggle = () => page.container.querySelector<HTMLButtonElement>('[aria-label$="changed files"]')!;
  const views = () => [...page.container.querySelectorAll('[aria-label="File view"] button')].map((button) => `${button.textContent!}:${button.getAttribute("aria-pressed")!}`);
  try {
    await page.render(changed);
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle().click());
    await act(async () => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");

    await act(async () => toggle().click());
    await act(async () => page.container.querySelector<HTMLButtonElement>('[title="Show the changes in src/App.tsx"]')!.click());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await vi.waitFor(() => expect(views()).toEqual(["Diff:true", "File:false"]), { timeout: 5_000 });
    expect(page.container.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toContain("App.tsx");

    await clickText(page.container.querySelector("[aria-label=\"File view\"]")!, "File");
    await vi.waitFor(() => expect(views()).toEqual(["Diff:false", "File:true"]), { timeout: 5_000 });
    await act(async () => toggle().click());
    await act(async () => page.container.querySelector<HTMLButtonElement>('[title="Show the changes in src/App.tsx"]')!.click());
    await vi.waitFor(() => expect(views()).toEqual(["Diff:true", "File:false"]), { timeout: 5_000 });
  } finally {
    vi.unstubAllGlobals();
    await page.cleanup();
  }
}, 15_000);

it("keeps one Validate button while the pull request control comes and goes", async () => {
  const forgeRequest = {
    provider: "github" as const, number: 26, title: "Redesign cards", url: "https://github.com/acme/app/pull/26", state: "open" as const,
    readiness: "ready" as const, draft: false, mergeability: "mergeable" as const, reviewDecision: "none" as const, author: "dev",
    sourceBranch: "feat/quality", sourceRepository: "acme/app", targetBranch: "main", headSha: "abc",
    checks: { completed: 1, total: 1, successful: 1, failed: 0, running: 0 }, unresolvedThreadCount: 0,
    supportedActions: ["refresh" as const], supportedMergeMethods: ["merge" as const], updatedAt: null,
    lastSyncedAt: "2026-01-01T00:05:00.000Z", stale: false, syncError: null,
  };
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const page = await mountDraftPage({ showActivity: true }, { getCouncilRounds: vi.fn(async () => []) });
  try {
    const linked = detail({ councilAvailable: true, run: run({ forgeRequest }) });
    const unlinked = detail({ councilAvailable: true });
    for (const next of [unlinked, linked, unlinked, linked, linked]) await page.render(next);
    const validateButtons = [...page.container.querySelectorAll("button")].filter((button) => button.textContent?.trim() === "Validate");
    expect(validateButtons).toHaveLength(1);
    expect(page.container.textContent).toContain("PR #26");
    expect(consoleError.mock.calls.some((call) => String(call[0]).includes("same key"))).toBe(false);
  } finally {
    consoleError.mockRestore();
    await page.cleanup();
  }
});

it("adds Cite to the existing selection menu without changing notes or task actions", async () => {
  // The timeline virtualizer measures its scroll element with clientHeight/clientWidth.
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  const page = await mountDraftPage({ showActivity: true });
  try {
    const content = page.container.querySelector<HTMLElement>('[data-response-content-id="answer"]')!;
    expect(content).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(content);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await act(() => content.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 100, clientY: 100 })));
    const menu = page.container.querySelector<HTMLElement>(".glass-popover.fixed")!;
    expect(menu?.textContent).toContain("Copy text");
    expect(menu?.textContent).toContain("Cite selected text");
    expect(menu?.textContent).toContain("Add to notes");
    expect(menu?.textContent).toContain("Add to tasks");
    await clickText(menu, "Cite selected text");
    expect(page.container.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up draft"]')?.value).toBe("");
    expect(page.container.querySelector("[data-attachment-count]")?.textContent).toBe("1");
    const draft = composerDraftStore.getSnapshot(composerDraftKey(page.client.draftScopeId, "run", "run-1"));
    expect(await draft.files[0]!.text()).toContain("Quality improved");
    expect(page.container.querySelector(".glass-popover.fixed")).toBeNull();

    // User prompts retain the existing actions but are not eligible response citations.
    const prompt = page.container.querySelector<HTMLElement>('[data-ui="message-user"]')!;
    range.selectNodeContents(prompt);
    window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    await act(() => prompt.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(page.container.querySelector(".glass-popover.fixed")?.textContent).toContain("Add to notes");
    expect(page.container.querySelector(".glass-popover.fixed")?.textContent).not.toContain("Cite selected text");
  } finally {
    await page.cleanup();
    window.getSelection()?.removeAllRanges();
    height.mockRestore(); width.mockRestore();
  }
});

const validationRound: CouncilRound = {
  id: "round-1", runId: "run-1", projectId: "project-1", status: "ready", kind: "code", trigger: "manual",
  createdAt: "2026-11-04T10:00:00.000Z", updatedAt: "2026-11-04T10:00:00.000Z", finishedAt: null, deadlineAt: "2026-11-04T10:15:00.000Z",
  minReviews: 1, autoApply: false, authorModelId: "model-1", authorModelLabel: "Author", subjectFingerprint: "code:a",
  reviews: [{ id: "review", modelId: "model-1", modelLabel: "Reviewer", providerLabel: "Provider", effort: null,
    status: "completed", childRunId: null, attempts: 1, repairRequested: false, failureKind: null, failureMessage: null,
    findingCount: 2, output: "", inputTokens: 0, outputTokens: 0 }],
  assessment: null, assessmentError: null, summary: "Review summary",
  findings: [
    { id: "f1", reviewId: "review", title: "Overlapping saves", severity: "high", file: "src/store.ts", line: 41, quote: null, problem: "Writes overlap", impact: "Data loss", suggestion: "Add a lock" },
    { id: "f2", reviewId: "review", title: "Cache forever", severity: "low", file: null, line: null, quote: "Cache forever", problem: "Stale cache", impact: "Outdated results", suggestion: "Expire the cache" },
  ],
  groups: [
    { id: "g1", title: "Overlapping saves", severity: "high", decision: "recommended", reason: "Confirmed race", findingIds: ["f1"] },
    { id: "g2", title: "Cache forever", severity: "low", decision: "rejected", reason: "Intentional", findingIds: ["f2"] },
  ],
  appliedGroupIds: [], error: null, stepId: "validation-step",
};

describe("questions about validation findings", () => {
  it("preserves the draft, previews selected context, and submits it with the user's question", async () => {
    const submit = vi.fn<RunDetailPageProps["onFollowUpRun"]>().mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue(undefined);
    const apply = vi.fn<DesktopApi["applyCouncilFindings"]>();
    const reviewed = detail({ councilAvailable: true, councilRounds: [validationRound] });
    const page = await mountDraftPage({ showValidation: true, onFollowUpRun: submit }, { getCouncilRounds: vi.fn(async () => [validationRound]), applyCouncilFindings: apply });
    try {
      await page.render(reviewed);
      await clickText(page.container, "Attach context");
      const input = page.container.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up draft"]')!;
      await changeText(input, "Is this race possible in practice?");
      await clickText(page.container, "Ask about findings");
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("Is this race possible in practice?");
      expect(submit).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      await clickText(page.container, "Ask about findings");
      expect(page.container.querySelector("[data-attachment-count]")?.textContent).toBe("2");
      await clickText(page.container, "1 validation finding");
      expect(document.querySelector("dialog")?.textContent).toContain("Writes overlap");
      expect(document.querySelector("dialog")?.textContent).not.toContain("Cache forever");
      await clickText(document, "Close");
      await page.hide();
      await page.render(reviewed);
      expect(page.container.textContent).toContain("1 validation finding");
      await clickText(page.container, "Send");
      await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(page.container.textContent).toContain("1 validation finding");
      const [, prompt, options] = submit.mock.calls[0]!;
      expect(prompt).toBe("Is this race possible in practice?");
      expect(options?.attachments).toHaveLength(2);
      const content = atob(options!.attachments![1]!.dataBase64);
      for (const text of ["Overlapping saves", "src/store.ts:41", "Writes overlap", "Data loss", "Add a lock", "Confirmed race", "Reviewer"]) expect(content).toContain(text);
      expect(content).not.toContain("Cache forever");
      expect(content).toContain("do not automatically apply");
      await clickText(page.container, "Send");
      await vi.waitFor(() => expect(page.container.querySelector("[data-attachment-count]")?.textContent).toBe("0"));
    } finally { await page.cleanup(); }
  });

  it("requires a question and allows removing the findings", async () => {
    const page = await mountDraftPage({ showValidation: true }, { getCouncilRounds: vi.fn(async () => [validationRound]) });
    try {
      await page.render(detail({ councilRounds: [validationRound] }));
      await clickText(page.container, "Ask about findings");
      const send = page.container.querySelector<HTMLButtonElement>('[aria-label="Submit follow-up"]')!;
      expect(send.disabled).toBe(true);
      await act(() => page.container.querySelector<HTMLButtonElement>('[aria-label="Remove 1 validation finding"]')!.click());
      expect(page.container.querySelector("[data-attachment-count]")?.textContent).toBe("0");
      await clickText(page.container, "Attach context");
      expect(send.disabled).toBe(false);
    } finally { await page.cleanup(); }
  });

  it("updates a selection and preserves rejected text findings, stale context, and other files", async () => {
    const other = new File(["context"], "context.txt");
    const first = attachCouncilFindings([other], validationRound, ["g1"]);
    const next = attachCouncilFindings(first, { ...validationRound, kind: "text", stale: true }, ["g2"]);
    expect(next).toHaveLength(2);
    expect(next[0]).toBe(other);
    const restored = new File([await next[1]!.text()], next[1]!.name, { type: next[1]!.type });
    expect(councilFindingsAttachmentInfo(restored)?.title).toBe("1 validation finding");
    const content = await restored.text();
    expect(content).toContain("Passage: Cache forever");
    expect(content).toContain("Decision: rejected");
    expect(content).toContain("marked out of date");
    expect(content).not.toContain("Overlapping saves");
    expect(() => attachCouncilFindings([other], validationRound, ["g1"], CHAT_ATTACHMENT_LIMITS.maxFileCount - 1)).toThrow("Remove an attachment");
    expect(() => attachCouncilFindings([], validationRound, [])).toThrow("Select at least one");
  });

  it("includes every report in a selected group and respects attachment size limits", async () => {
    const grouped = { ...validationRound, groups: [{ ...validationRound.groups[0]!, findingIds: ["f1", "f2"] }] };
    const [file] = attachCouncilFindings([], grouped, ["g1"]);
    const content = await file!.text();
    expect(content).toContain("Writes overlap");
    expect(content).toContain("Stale cache");
    const full = new File(["existing"], "large.txt");
    Object.defineProperty(full, "size", { value: CHAT_ATTACHMENT_LIMITS.maxTotalBytes });
    expect(() => attachCouncilFindings([full], grouped, ["g1"])).toThrow("attachment size limit");
    const oversized = { ...grouped, findings: [{ ...validationRound.findings[0]!, problem: "x".repeat(80_000) }] };
    expect(() => attachCouncilFindings([], oversized, ["g1"])).toThrow("attachment size limit");
  });
});

describe("RunDetailPage draft preservation", () => {
  it("restores the selected prompt and attachments into the composer without sending", async () => {
    const onRewindRun = vi.fn<NonNullable<RunDetailPageProps["onRewindRun"]>>().mockResolvedValue({
      prompt: "Original prompt to edit", providerStrategy: "fresh-session",
      attachments: [{ fileName: "original.txt", mimeType: "text/plain", dataBase64: "b3JpZ2luYWw=" }],
    });
    const onFollowUpRun = vi.fn<RunDetailPageProps["onFollowUpRun"]>().mockResolvedValue(undefined);
    const page = await mountDraftPage({ showActivity: true, onRewindRun, onFollowUpRun });
    try {
      await page.render(detail({ promptRestorePoints: [{ id: "point", stepId: "prompt", prompt: "Original prompt to edit",
        createdAt: "2026-01-01T00:00:00.000Z", commandType: "initial", filesAvailable: true }] }));
      await changeText(page.container.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up draft"]')!, "Unsent draft");
      await clickText(page.container, "Rewind and edit");
      expect(onRewindRun).toHaveBeenCalledWith({ runId: "run-1", restorePointId: "point", mode: "conversation" });
      expect(page.container.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up draft"]')!.value).toBe("Original prompt to edit");
      expect(page.container.querySelector("[data-attachment-count]")?.textContent).toBe("1");
      const draft = composerDraftStore.getSnapshot(composerDraftKey(page.client.draftScopeId, "run", "run-1"));
      expect(draft.files[0]?.name).toBe("original.txt");
      expect(onFollowUpRun).not.toHaveBeenCalled();
    } finally { await page.cleanup(); }
  });

  it.each(["loading", "readOnly", "submitting"] as const)("keeps capture metadata and annotations intact while %s", async (state) => {
    const runBrowserAction = vi.fn<DesktopApi["runBrowserAction"]>().mockResolvedValue(undefined);
    const page = await mountDraftPage({ showBrowser: true }, { runBrowserAction });
    let snapshotSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await clickText(page.container, "Select element");
      const key = composerDraftKey(page.client.draftScopeId, "run", "run-1");
      const getSnapshot = composerDraftStore.getSnapshot;
      const blocked = { ...getSnapshot(key), [state]: true };
      snapshotSpy = vi.spyOn(composerDraftStore, "getSnapshot").mockImplementation((id) => id === key ? blocked : getSnapshot(id));
      await page.render(detail());
      const remove = page.container.querySelector<HTMLButtonElement>('[aria-label="Remove browser element Save"]')!;
      expect(remove.disabled).toBe(true);
      // The handler must also protect against stale events, independently of the button state.
      await act(() => { remove.disabled = false; remove.click(); });
      expect(runBrowserAction).not.toHaveBeenCalled();
      expect(getSnapshot(key).captures).toHaveLength(1);
      snapshotSpy.mockRestore();
      await page.render(detail());
      await act(() => page.container.querySelector<HTMLButtonElement>('[aria-label="Remove browser element Save"]')!.click());
      expect(runBrowserAction).toHaveBeenCalledWith({ runId: "run-1", action: "remove-annotation", captureId: capture.id });
      expect(getSnapshot(key).captures).toEqual([]);
    } finally { snapshotSpy?.mockRestore(); await page.cleanup(); }
  });
  it("rejects browser selections until submission and annotation cleanup finish", async () => {
    let finishSend!: () => void;
    let finishCleanup!: () => void;
    const pendingSend = new Promise<void>((resolve) => { finishSend = resolve; });
    const pendingCleanup = new Promise<void>((resolve) => { finishCleanup = resolve; });
    const runBrowserAction = vi.fn<DesktopApi["runBrowserAction"]>().mockImplementation(async (input) => {
      if (input.action === "clear-annotations") await pendingCleanup;
    });
    const alert = vi.fn();
    const unregister = registerAppDialogHost({ confirm: async () => false, showError: alert });
    const page = await mountDraftPage({ showBrowser: true, onFollowUpRun: () => pendingSend }, { runBrowserAction });
    try {
      await clickText(page.container, "Select element");
      await clickText(page.container, "Send");
      await clickText(page.container, "Select another element");
      expect(alert).toHaveBeenLastCalledWith("Wait for the current submission to finish.");
      expect(runBrowserAction).toHaveBeenCalledWith({ runId: "run-1", action: "remove-annotation", captureId: "late" });
      await act(() => finishSend());
      expect(runBrowserAction).toHaveBeenCalledWith({ runId: "run-1", action: "clear-annotations" });
      expect(page.container.querySelector("[data-busy]")?.getAttribute("data-busy")).toBe("true");
      await clickText(page.container, "Select another element");
      expect(alert).toHaveBeenCalledTimes(2);
      await act(() => finishCleanup());
      await clickText(page.container, "Select element");
      expect(page.container.querySelector('[aria-label="Remove browser element Save"]')).not.toBeNull();
      expect(alert).toHaveBeenCalledTimes(2);
    } finally { finishSend(); finishCleanup(); unregister(); await page.cleanup(); }
  });
  it.each([true, false])("shows an in-flight follow-up after remount and releases on success=%s", async (success) => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const submit = vi.fn(() => new Promise<void>((yes, no) => { resolve = yes; reject = no; }));
    const page = await mountDraftPage({ onFollowUpRun: submit });
    try {
      await changeText(page.container.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up draft"]')!, "Pending follow-up");
      await clickText(page.container, "Send");
      await page.hide();
      await page.render(detail());
      expect(page.container.querySelector("[data-busy]")?.getAttribute("data-busy")).toBe("true");
      expect(page.container.querySelector<HTMLButtonElement>('[aria-label="Submit follow-up"]')?.disabled).toBe(true);
      await clickText(page.container, "Send");
      expect(submit).toHaveBeenCalledOnce();
      await act(() => { if (success) resolve(); else reject(new Error("Disconnected")); });
      expect(page.container.querySelector("[data-busy]")?.getAttribute("data-busy")).toBe("false");
      expect(page.container.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up draft"]')?.value).toBe(success ? "" : "Pending follow-up");
    } finally { await page.cleanup(); }
  });
  it("refreshes saved notes without clearing new or edited text, and clears edits when a note is removed", async () => {
    const page = await mountDraftPage({ showNotes: true });
    try {
      const draft = page.container.querySelector<HTMLTextAreaElement>('textarea[placeholder="Add a note for this run"]')!;
      await changeText(draft, "Unsaved new note");
      await act(async () => page.container.querySelector<HTMLButtonElement>('[aria-label="Edit note"]')!.click());
      const editor = [...page.container.querySelectorAll("textarea")].find((entry) => entry.value === "Verify coverage")!;
      await changeText(editor, "Unsaved edit");
      const refreshed = detail();
      refreshed.notes = [...refreshed.notes.map((note) => ({ ...note })), { ...refreshed.notes[0]!, id: "note-2", content: "Added elsewhere" }];
      await page.render(refreshed);
      expect(draft.value).toBe("Unsaved new note");
      expect(editor.isConnected).toBe(true);
      expect(editor.value).toBe("Unsaved edit");
      expect(page.container.textContent).toContain("Added elsewhere");
      await page.render({ ...refreshed, notes: refreshed.notes.filter((note) => note.id !== "note-1") });
      expect(editor.isConnected).toBe(false);
      expect(draft.value).toBe("Unsaved new note");
      await page.render(detail({ run: run({ id: "run-2" }), notes: [] }));
      expect(draft.value).toBe("");
    } finally { await page.cleanup(); }
  });

  it("clears note drafts and edits after successful saves", async () => {
    const addRunNote = vi.fn<DesktopApi["addRunNote"]>().mockResolvedValue({ ...detail().notes[0]!, id: "new-note", content: "New note" });
    const updateRunNote = vi.fn<DesktopApi["updateRunNote"]>().mockResolvedValue({ ...detail().notes[0]!, content: "Saved edit" });
    const page = await mountDraftPage({ showNotes: true }, { addRunNote, updateRunNote });
    try {
      const draft = page.container.querySelector<HTMLTextAreaElement>('textarea[placeholder="Add a note for this run"]')!;
      await changeText(draft, "New note");
      await clickText(page.container, "Add note");
      expect(addRunNote).toHaveBeenCalledWith("run-1", { content: "New note" });
      expect(draft.value).toBe("");
      await act(async () => page.container.querySelectorAll<HTMLButtonElement>('[aria-label="Edit note"]')[1]!.click());
      const editor = [...page.container.querySelectorAll("textarea")].find((entry) => entry.value === "Verify coverage")!;
      await changeText(editor, "Saved edit");
      await clickText(page.container, "Save");
      expect(updateRunNote).toHaveBeenCalledWith("note-1", { content: "Saved edit" });
      expect(editor.isConnected).toBe(false);
      expect(page.container.textContent).toContain("Saved edit");
    } finally { await page.cleanup(); }
  });

  it("preserves follow-up text and attachments independently when switching runs", async () => {
    const page = await mountDraftPage();
    try {
      const draft = page.container.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up draft"]')!;
      await changeText(draft, "My next request");
      await clickText(page.container, "Attach context");
      await clickText(page.container, "Use plan mode");
      await page.render(detail({ run: run({ updatedAt: "2026-01-01T00:06:00.000Z", status: "running" }) }));
      expect(draft.value).toBe("My next request");
      expect(page.container.querySelector("[data-attachment-count]")?.textContent).toBe("1");
      expect(page.container.querySelector("[data-mode]")?.textContent).toBe("plan");
      await page.render(detail({ run: run({ id: "run-2" }) }));
      expect(draft.value).toBe("");
      expect(page.container.querySelector("[data-attachment-count]")?.textContent).toBe("0");
      expect(page.container.querySelector("[data-mode]")?.textContent).toBe("code");
      await page.render(detail());
      expect(draft.value).toBe("My next request");
      expect(page.container.querySelector("[data-attachment-count]")?.textContent).toBe("1");
    } finally { await page.cleanup(); }
  });

  it("keeps a failed follow-up draft and clears it after a successful submission", async () => {
    const submit = vi.fn<RunDetailPageProps["onFollowUpRun"]>().mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue(undefined);
    const page = await mountDraftPage({ onFollowUpRun: submit });
    try {
      const draft = page.container.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up draft"]')!;
      await changeText(draft, "My next request");
      await clickText(page.container, "Send");
      expect(submit).toHaveBeenCalledTimes(1);
      expect(draft.value).toBe("My next request");
      await clickText(page.container, "Send");
      expect(submit).toHaveBeenCalledTimes(2);
      expect(draft.value).toBe("");
    } finally { await page.cleanup(); }
  });
});

const makeOrchestration = (): OrchestrationDetail => ({
      orchestration: {
        id: "orchestration-1",
        projectId: "project-1",
        coordinatorRunId: "run-1",
        status: "waiting",
        teamSnapshot: {
          version: 1,
          maxConcurrentTasks: 3,
          maxTasksPerOrchestration: 12,
          models: [{ modelId: "model-1", enabled: true, maxConcurrent: 2 }],
          roles: [{
            id: "implementer",
            name: "Implementer",
            description: "Implements isolated changes.",
            eligibleModelIds: ["model-1"],
            preferredModelId: "model-1",
            maxConcurrent: 2,
          }],
        },
        wakeMode: "all-terminal",
        wakeTaskIds: ["task-1"],
        lastEventSequence: 1,
        lastDeliveredSequence: 0,
        errorMessage: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
        finishedAt: null,
      },
      waves: [],
      tasks: [{
        id: "task-1",
        orchestrationId: "orchestration-1",
        waveId: "wave-1",
        clientTaskId: "client-1",
        title: "Implement durable scheduler",
        prompt: "**Implement** scheduling.",
        roleId: "implementer",
        modelId: "model-1",
        intent: "implement",
        status: "completed",
        childRunId: "child-1",
        retryOfTaskId: null,
        summary: "## Summary\n\n- Scheduler implemented and tested.",
        errorMessage: null,
        attentionReason: null,
        adoptionStatus: "proposed",
        deferredUntil: null,
        inputTokens: 1200,
        outputTokens: 400,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
        startedAt: "2026-01-01T00:00:10.000Z",
        finishedAt: "2026-01-01T00:01:00.000Z",
      }],
      events: [],
      messages: [],
      activeTaskCount: 0,
      queuedTaskCount: 0,
      attentionTaskCount: 0,
      pendingAdoptionTaskCount: 0,
      totalInputTokens: 1200,
      totalOutputTokens: 400,
      budgetTokensUsed: 500,
});

describe("OrchestrationAgentsPanel", () => {
  const renderPanel = async (next: OrchestrationDetail, overrides: Partial<DesktopApi> = {}) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const client = createElectronBuildWardenClient({
      getRunDetail: vi.fn(async (id: string) => detail({ run: run({ id }), steps: [] })),
      onOrchestrationChanged: () => () => undefined,
      onRunEvent: () => () => undefined,
      ...overrides,
    } as unknown as DesktopApi);
    await act(async () => root.render(<BuildWardenClientProvider client={client}>
      <OrchestrationAgentsPanel coordinatorRunId="run-1" initialDetail={next}
        modelLabels={new Map()} onOpenChildRun={vi.fn()} onReviewChildRun={vi.fn()} />
    </BuildWardenClientProvider>));
    return { container, unmount: () => { act(() => root.unmount()); container.remove(); } };
  };

  it("offers Resume when the orchestration stopped for attention", async () => {
    const stopped = makeOrchestration();
    stopped.orchestration.status = "attention";
    const resumeOrchestration = vi.fn<DesktopApi["resumeOrchestration"]>(async () => undefined);
    const { container, unmount } = await renderPanel(stopped, { resumeOrchestration });
    try {
      const resume = container.querySelector<HTMLButtonElement>('button[title="Resume"]');
      expect(resume).not.toBeNull();
      expect(container.querySelector('button[title="Pause"]')).toBeNull();
      await act(async () => resume!.click());
      expect(resumeOrchestration).toHaveBeenCalledWith("run-1");
    } finally {
      unmount();
    }
  });

  it.each(["unconfirmed", "failed"] as const)("shows %s message delivery accurately after loading persisted state", async (status) => {
    const next = makeOrchestration();
    next.messages = [{ id: "message-1", orchestrationId: next.orchestration.id, taskId: next.tasks[0]!.id,
      source: "user", content: "Change direction", status, createdAt: "2026-01-01T00:00:00.000Z", deliveredAt: null }];
    const { container, unmount } = await renderPanel(next);
    try {
      expect(container.textContent).toContain(status === "unconfirmed" ? "delivery not confirmed" : "failed");
      expect(container.textContent?.includes("Inspect the child before resending.")).toBe(status === "unconfirmed");
    } finally {
      unmount();
    }
  });

  it("offers no message box for a task that runs on a linked host", async () => {
    const next = makeOrchestration();
    next.tasks[0] = { ...next.tasks[0]!, remote: { hostId: "h1", hostLabel: "Build box", projectId: "p", modelId: null, runId: "r1", waitingFor: null } };
    const { container, unmount } = await renderPanel(next);
    try {
      expect(container.textContent).toContain("This task runs on Build box. Continue its run there");
      expect(container.querySelector('input[placeholder="Deliver at the next child turn boundary"]')).toBeNull();
    } finally {
      unmount();
    }
  });

  it("shows use against the token budget when one is set", async () => {
    const budgeted = makeOrchestration();
    budgeted.orchestration.teamSnapshot.maxTotalTokens = 2_000;
    const { container, unmount } = await renderPanel(budgeted);
    try {
      expect(container.textContent).toContain("500/2,000 budget");
    } finally {
      unmount();
    }
  });

  it("shows an adoption preview from a host too old to report merges", async () => {
    const getOrchestrationAdoptionPreview = vi.fn<DesktopApi["getOrchestrationAdoptionPreview"]>(async (taskId) => ({
      taskId, status: "proposed", diff: "", changedFiles: ["older-host.ts"], conflicts: [], unsupportedPaths: [],
    }));
    const { container, unmount } = await renderPanel(makeOrchestration(), { getOrchestrationAdoptionPreview });
    try {
      await clickText(container, "Adoption preview");
      expect(container.textContent).toContain("older-host.ts");
      expect(container.textContent).not.toContain("Merges with coordinator edits");
    } finally {
      unmount();
    }
  });

  it("shows the Adopt button of changes the coordinator is waiting on without another click", async () => {
    const waiting = makeOrchestration();
    waiting.orchestration.status = "waiting";
    waiting.orchestration.wakeMode = "adoption-decided";
    waiting.orchestration.wakeTaskIds = ["task-1"];
    waiting.pendingAdoptionTaskCount = 1;
    const getOrchestrationAdoptionPreview = vi.fn<DesktopApi["getOrchestrationAdoptionPreview"]>(async (taskId) => ({
      taskId, resultId: "result-1", status: "proposed", diff: "", changedFiles: ["greeting.txt"], conflicts: [], autoMerged: [], unsupportedPaths: [],
    }));
    const { container, unmount } = await renderPanel(waiting, { getOrchestrationAdoptionPreview });
    try {
      expect(container.textContent).toContain("1 change awaiting your decision");
      expect(getOrchestrationAdoptionPreview).toHaveBeenCalledWith("task-1");
      expect(container.textContent).toContain("greeting.txt");
      expect([...container.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Adopt")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("does not show a manual preview that finishes after another task was selected", async () => {
    const waiting = makeOrchestration();
    waiting.tasks.push({ ...waiting.tasks[0]!, id: "task-2", childRunId: "child-2", title: "Second agent" });
    waiting.orchestration.status = "waiting";
    waiting.orchestration.wakeMode = "adoption-decided";
    waiting.orchestration.wakeTaskIds = ["task-2"];
    waiting.pendingAdoptionTaskCount = 1;
    let finishFirst: () => void = () => undefined;
    const getOrchestrationAdoptionPreview = vi.fn<DesktopApi["getOrchestrationAdoptionPreview"]>(async (taskId) => {
      const preview = { taskId, resultId: `result-${taskId}`, status: "proposed" as const, diff: "", changedFiles: [`${taskId}-file.ts`], conflicts: [], autoMerged: [], unsupportedPaths: [] };
      if (taskId === "task-1") await new Promise<void>((resolve) => { finishFirst = resolve; });
      return preview;
    });
    const { container, unmount } = await renderPanel(waiting, { getOrchestrationAdoptionPreview });
    try {
      await clickText(container, "Adoption preview");
      expect(getOrchestrationAdoptionPreview).toHaveBeenCalledWith("task-1");
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Select agent"]')!.click());
      const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((entry) => entry.textContent?.includes("Second agent"))!;
      await act(async () => option.click());
      expect(container.textContent).toContain("task-2-file.ts");

      await act(async () => {
        finishFirst();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(container.textContent).toContain("task-2-file.ts");
      expect(container.textContent).not.toContain("task-1-file.ts");
    } finally {
      unmount();
    }
  });

  it("names files the adoption will merge", async () => {
    const getOrchestrationAdoptionPreview = vi.fn<DesktopApi["getOrchestrationAdoptionPreview"]>(async (taskId) => ({
      taskId, status: "proposed", diff: "", changedFiles: ["merged.ts"], conflicts: [], autoMerged: ["merged.ts"], unsupportedPaths: [],
    }));
    const { container, unmount } = await renderPanel(makeOrchestration(), { getOrchestrationAdoptionPreview });
    try {
      await clickText(container, "Adoption preview");
      expect(container.textContent).toContain("Merges with coordinator edits: merged.ts");
    } finally {
      unmount();
    }
  });

  it("preserves the selected agent and adoption preview on refresh, with fallback for removal and run changes", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const getRunDetail = vi.fn<DesktopApi["getRunDetail"]>().mockImplementation(async (id) => detail({ run: run({ id }), steps: [] }));
    const getOrchestrationAdoptionPreview = vi.fn<DesktopApi["getOrchestrationAdoptionPreview"]>().mockImplementation(async (taskId) => ({
      taskId, status: "proposed", diff: "", changedFiles: ["preserved-preview.ts"], conflicts: [], autoMerged: [], unsupportedPaths: [],
    }));
    const client = createElectronBuildWardenClient({
      getRunDetail, getOrchestrationAdoptionPreview,
      onOrchestrationChanged: () => () => undefined,
      onRunEvent: () => () => undefined,
    } as unknown as DesktopApi);
    const original = makeOrchestration();
    original.tasks.push({ ...original.tasks[0]!, id: "task-2", childRunId: "child-2", title: "Second agent" });
    const render = async (next: OrchestrationDetail, coordinatorRunId = "run-1") => {
      await act(async () => root.render(<BuildWardenClientProvider client={client}>
        <OrchestrationAgentsPanel coordinatorRunId={coordinatorRunId} initialDetail={next}
          modelLabels={new Map()} onOpenChildRun={vi.fn()} onReviewChildRun={vi.fn()} />
      </BuildWardenClientProvider>));
    };
    const selectSecond = async () => {
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Select agent"]')!.click());
      const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((entry) => entry.textContent?.includes("Second agent"))!;
      await act(async () => option.click());
    };
    try {
      await render(original);
      await selectSecond();
      await clickText(container, "Adoption preview");
      expect(getOrchestrationAdoptionPreview).toHaveBeenLastCalledWith("task-2");
      expect(container.textContent).toContain("preserved-preview.ts");
      getRunDetail.mockClear();
      const refreshed = structuredClone(original);
      refreshed.tasks[1]!.summary = "New result from the second agent";
      await render(refreshed);
      expect(container.querySelector("h3")?.textContent).toBe("Second agent");
      expect(container.textContent).toContain("New result from the second agent");
      expect(container.textContent).toContain("preserved-preview.ts");
      expect(getRunDetail).not.toHaveBeenCalled();

      await render({ ...refreshed, tasks: [refreshed.tasks[0]!] });
      expect(container.querySelector("h3")?.textContent).toBe("Implement durable scheduler");
      expect(container.textContent).not.toContain("preserved-preview.ts");
      expect(getRunDetail).toHaveBeenLastCalledWith("child-1");

      await render(refreshed);
      await selectSecond();
      await clickText(container, "Adoption preview");
      await render({ ...refreshed, orchestration: { ...refreshed.orchestration, coordinatorRunId: "run-2" } }, "run-2");
      expect(container.querySelector("h3")?.textContent).toBe("Implement durable scheduler");
      expect(container.textContent).not.toContain("preserved-preview.ts");
      await render({ ...refreshed, tasks: [] }, "run-2");
      expect(container.querySelector("h3")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders durable task status, role/model, usage, result, and scoped actions in the shared Agents panel", () => {
    const orchestration = makeOrchestration();
    const markup = renderToStaticMarkup(
      <OrchestrationAgentsPanel
        coordinatorRunId="run-1"
        initialDetail={orchestration}
        modelLabels={new Map([["model-1", "Claude Sonnet"]])}
        onOpenChildRun={vi.fn()}
        onReviewChildRun={vi.fn()}
      />,
    );

    expect(markup).toContain("Implement durable scheduler");
    expect(markup).toContain('aria-label="Select agent"');
    expect(markup).toContain("1 agent");
    expect(markup).toContain("<strong");
    expect(markup).toContain("<li");
    expect(markup).toContain(">Result</h4>");
    expect(markup).toContain(">Messages</h4>");
    expect(markup).toContain(">Activity</h4>");
    expect(markup).toContain("Claude Sonnet");
    expect(markup).toContain("1,600 tokens");
    expect(markup).toContain("Scheduler implemented and tested.");
    expect(markup).toContain("Open full run");
    expect(markup).toContain("Adoption preview");
    expect(markup).not.toContain("Finish orchestration");
  });
});

describe("RunDetailPage workflows", () => {
  it("replaces the previous transcript when switching directly between cached runs", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const electronClient = createElectronBuildWardenClient({
      getRunVerification: vi.fn(async () => null),
      onRunEvent: () => () => undefined,
      onRunForgeRequestChanged: () => () => undefined,
    } as unknown as DesktopApi);
    const client = {
      ...electronClient,
      capabilities: { ...electronClient.capabilities, runMutations: false },
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const id of ["run-1", "run-2", "run-3", "run-1", "run-2"]) {
        const nextDetail = detail({ run: run({ id }), steps: [], notes: [] });
        await act(async () => root.render(
          <BuildWardenClientProvider client={client}>
            <RunDetailPage {...baseProps(nextDetail)} />
          </BuildWardenClientProvider>,
        ));
        expect(container.querySelectorAll(".agent-worklog")).toHaveLength(1);
      }
      expect(consoleError.mock.calls.filter((args) => args.some((arg) =>
        typeof arg === "string" && arg.includes("same key"),
      ))).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      consoleError.mockRestore();
    }
  });

  it("renders open, closed, and editing run-note workflows", () => {
    const openNote = detail().notes[0]!;
    const closedNote = { ...openNote, id: "note-2", status: "closed" as const, closedAt: "2026-01-01T00:03:00.000Z" };
    const common = {
      notes: [openNote, closedNote],
      openNotes: [openNote],
      closedNotes: [closedNote],
      draft: "New note",
      editDraft: "Edited note",
      busyNoteId: null,
      editingNoteId: null,
      onDraftChange: vi.fn(),
      onEditDraftChange: vi.fn(),
      onAdd: vi.fn(),
      onStartEditing: vi.fn(),
      onCancelEditing: vi.fn(),
      onSave: vi.fn(),
      onStatusChange: vi.fn(),
      onDelete: vi.fn(),
    };
    const markup = renderToStaticMarkup(<RunNotesPanel {...common} />);
    expect(markup).toContain("Verify coverage");
    expect(markup).toContain("Closed");
    const editing = renderToStaticMarkup(<RunNotesPanel {...common} editingNoteId={openNote.id} busyNoteId={openNote.id} />);
    expect(editing).toContain("Edited note");
    expect(editing).toContain("Save");
  });

  it("renders a completed run with activity, goal, modified files, and follow-up composer", () => {
    const markup = renderToStaticMarkup(<RunDetailPage {...baseProps(detail())} />);
    expect(markup).toContain("Reach a quality score of 80");
    expect(markup).toContain("1 file changed");
    expect(markup).toContain('aria-label="Scroll to top"');
    expect(markup).toContain('aria-label="Scroll to bottom"');
  });

  it("renders active approval and interrupted recovery states", () => {
    const interrupted = detail({
      run: run({ status: "running", finishedAt: null }),
      interruptedRecovery: {
        available: true,
        kind: "checkpoint",
        title: "Recovery path available",
        detail: "Resume from the latest checkpoint.",
        providerSessionAvailable: false,
      },
    });
    const markup = renderToStaticMarkup(
      <RunDetailPage
        {...baseProps(interrupted)}
        showDiff
        showNotes
      />,
    );
    expect(markup).toContain("Recovery path available");
  });

  it("renders an unavailable worktree without crashing", () => {
    const unavailable = detail({ worktreeUnavailable: true, diffPending: true, run: run({ status: "failed", errorMessage: "Worktree missing" }) });
    const markup = renderToStaticMarkup(<RunDetailPage {...baseProps(unavailable)} showActivity={false} showBrowser showChat />);
    expect(markup).toContain("Git worktree no longer available");
  });

  it("shows summary file rows while the full patch is loading", () => {
    const pending = detail({ diff: "", diffLoaded: false, diffPending: true, diffSummary: {
      files: [{ path: "src/loading.ts", previousPath: null, additions: 2, deletions: 1 }],
      totalFiles: 1, totalAdditions: 2, totalDeletions: 1,
    } });
    const markup = renderToStaticMarkup(<RunDetailPage {...baseProps(pending)} showDiff />);
    expect(markup).toContain("src/loading.ts");
    expect(markup).toContain("Loading file diffs");
  });

  it("keeps the previous patch visible during a refresh", () => {
    const pending = detail({ diffLoaded: false, diffPending: true });
    const markup = renderToStaticMarkup(<RunDetailPage {...baseProps(pending)} showDiff />);
    expect(markup).toContain("src/App.tsx");
    expect(markup).toContain("Refreshing changes");
  });

  it("offers retry and disables review while displaying a failed refresh's stale patch", () => {
    const failed = detail({ diffLoadError: "Disconnected", diffRevision: null });
    const markup = renderToStaticMarkup(<RunDetailPage {...baseProps(failed)} showDiff />);
    expect(markup).toContain("src/App.tsx");
    expect(markup).toContain("Showing outdated changes. Refresh failed.");
    expect(markup).toContain(">Retry</button>");
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*title="Run reviewer simulator"/);
  });

  it("allows reviewing a freshly loaded patch without verification fingerprinting", () => {
    const loaded = detail({ diffRevision: null, diffLoadError: null });
    const markup = renderToStaticMarkup(<RunDetailPage {...baseProps(loaded)} showDiff />);
    expect(markup).not.toMatch(/<button[^>]*disabled=""[^>]*title="Run reviewer simulator"/);
    expect(markup).not.toContain("Showing outdated changes");
  });
});
