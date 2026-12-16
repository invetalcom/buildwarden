import { describe, expect, it } from "vitest";
import { renderWithBuildWardenClient as renderToStaticMarkup } from "../../lib/buildwarden-client-test-utils";
import { RunActivityTimeline } from "./RunActivityTimeline";
import { ActivityToolBatchRow } from "./run-activity-tool-rows";
import { RunToolCallCollapseThresholdProvider } from "../../lib/run-tool-call-collapse-settings";
import {
  buildActivityEntries,
  buildTimelineRenderItems,
  buildTurnDurationLabels,
  deriveRunSubagents,
  findFinalAnswerEntries,
  describeToolTarget,
  resolveRunStatusStepPresentation,
  type RunActivityStep,
} from "./run-activity-model";
import { isOpenableToolPath, summarizeToolBatchItems } from "./run-activity-tool-model";

const step = (
  id: string,
  eventType: RunActivityStep["eventType"],
  metadata: Record<string, unknown> = {},
  content = "",
): RunActivityStep => ({
  id,
  eventType,
  title: id,
  content,
  metadataJson: JSON.stringify(metadata),
  createdAt: "2026-05-30T12:00:00.000Z",
});

describe("turn durations", () => {
  const at = (entry: RunActivityStep, createdAt: string): RunActivityStep => ({ ...entry, createdAt });
  const done = (id: string, createdAt: string) => at({ ...step(id, "status", {}, "Run completed successfully"), title: "Run completed" }, createdAt);
  const turns = [
    at(step("prompt-1", "log", { source: "user" }, "Start"), "2026-05-30T12:00:00.000Z"),
    done("done-1", "2026-05-30T12:02:03.000Z"),
    at(step("prompt-2", "log", { source: "user" }, "Follow up"), "2026-05-30T12:10:00.000Z"),
    done("done-2", "2026-05-30T12:10:45.000Z"),
  ];

  it("measures each turn from its own prompt", () => {
    expect([...buildTurnDurationLabels(turns, "2026-05-30T12:00:01.000Z")]).toEqual([["done-1", "2m 2s"], ["done-2", "45s"]]);
    // Without older history, the first loaded prompt is a follow-up, not the run's start.
    expect(buildTurnDurationLabels(turns.slice(2), "2026-05-30T12:00:01.000Z", true).get("done-2")).toBe("45s");
  });

  it("starts a turn at a council or orchestration follow-up, not at a steer", () => {
    const steps = [
      at(step("prompt-1", "log", { source: "user", commandType: "initial" }, "Start"), "2026-05-30T12:00:00.000Z"),
      done("done-1", "2026-05-30T12:01:00.000Z"),
      at(step("repair", "log", { source: "council", commandType: "follow-up" }, "Fix the findings"), "2026-05-30T12:10:00.000Z"),
      at(step("steer", "log", { source: "user", commandType: "steer" }, "Also check tests"), "2026-05-30T12:10:30.000Z"),
      done("done-2", "2026-05-30T12:11:00.000Z"),
    ];
    expect(buildTurnDurationLabels(steps, "2026-05-30T12:00:00.000Z").get("done-2")).toBe("1m 0s");
  });

  it("measures a follow-up from its own prompt after the first turn failed", () => {
    const steps = [
      at(step("prompt-1", "log", { source: "user", commandType: "initial" }, "Start"), "2026-05-30T12:00:00.000Z"),
      at({ ...step("failed-1", "error", {}, "Provider error"), title: "Run failed" }, "2026-05-30T12:01:00.000Z"),
      at(step("prompt-2", "log", { source: "user", commandType: "follow-up" }, "Try again"), "2026-05-30T12:10:00.000Z"),
      done("done-2", "2026-05-30T12:11:00.000Z"),
    ];
    expect(buildTurnDurationLabels(steps, "2026-05-30T12:00:00.000Z").get("done-2")).toBe("1m 0s");
  });

  it("labels the one cancellation divider with the time the turn stopped", () => {
    const cancelled = (id: string, eventType: RunActivityStep["eventType"], createdAt: string) =>
      at({ ...step(id, eventType, {}, "Cancellation requested."), title: "Run cancelled" }, createdAt);
    const steps = [
      at(step("prompt-1", "log", { source: "user" }, "Start"), "2026-05-30T12:00:00.000Z"),
      cancelled("cancel-request", "status", "2026-05-30T12:01:00.000Z"),
      cancelled("cancel-stopped", "error", "2026-05-30T12:01:20.000Z"),
    ];
    expect([...buildTurnDurationLabels(steps, "2026-05-30T12:00:00.000Z")]).toEqual([["cancel-request", "1m 20s"]]);
  });

  it("shows each turn's own duration on its divider", () => {
    const markup = renderToStaticMarkup(
      <RunActivityTimeline steps={turns} run={{ id: "run-turns", status: "completed", mode: "code" }} runStartedAt="2026-05-30T12:00:00.000Z" />,
    );
    expect(markup).toContain("2m 3s");
    expect(markup).toContain("45s");
  });
});

describe("run activity timeline shaping", () => {
  it("only expands image results when there are images, while preserving text and file results", () => {
    const renderRow = (extra: { images?: unknown; preview?: string | null; paths?: string[] }) => renderToStaticMarkup(
      <ActivityToolBatchRow item={{ toolName: "mcp__browser__screenshot", detail: null, count: 1, failed: false, preview: null, writeFileDiff: null, createdAt: "2026-10-18T12:00:00Z", ...extra }}
        itemIndex={0} run={{ id: "r", status: "completed", mode: "code" }} density="compact" busy={false} readOnly />,
    );
    expect(renderRow({ images: [] })).not.toContain("<details");
    expect(renderRow({ images: {} })).not.toContain("<details");
    const imageMarkup = renderRow({ images: [{ mimeType: "image/png", data: "aGVsbG8=" }] });
    expect(imageMarkup).toContain("<details");
    expect(imageMarkup).toContain('alt="Tool screenshot 1"');
    expect(renderRow({ images: [], preview: "Ready" })).toContain("<details");
    expect(renderRow({ images: [], paths: ["screenshot.png"] })).toContain("<details");
  });

  it("omits legacy image-view placeholders while retaining image output and errors", () => {
    const markup = renderToStaticMarkup(<RunActivityTimeline
      steps={[
        { ...step("old-start", "status", { itemType: "imageView" }, "Image View"), title: "Codex update" },
        { ...step("old-end", "status", { itemType: "imageView" }, "Image View"), title: "Codex update" },
        step("image", "output", { assistantKind: "image", itemType: "imageView" }, "![Preview](data:image/png;base64,iVBORw0KGgo=)"),
        step("failed-image", "error", { itemType: "imageView" }, "Image failed to load"),
        step("image-status", "status", { itemType: "imageView" }, "Image access denied"),
        step("other-status", "status", {}, "Image View"),
      ]}
      run={{ id: "legacy-images", status: "completed", mode: "code" }}
    />);
    expect(markup).not.toContain("Codex update");
    expect(markup.match(/<img /g)).toHaveLength(1);
    expect(markup).toContain("Image failed to load");
    expect(markup).toContain("Image access denied");
    expect(markup).toContain("other-status");
  });
  it("renders persisted viewed-image events and screenshot answers in agent runs", () => {
    const image = "![Screenshot](data:image/png;base64,iVBORw0KGgo=)";
    const markup = renderToStaticMarkup(<RunActivityTimeline
      steps={[
        step("view", "output", { assistantKind: "image", itemType: "imageView" }, image),
        step("answer", "output", {}, `1. **Saved versions** — compare configurations. ${image}`),
      ]}
      run={{ id: "run-images", status: "completed", mode: "code" }}
    />);
    expect(markup.match(/<img /g)).toHaveLength(2);
    expect(markup).toContain('aria-label="Enlarge Screenshot"');
    expect(markup).not.toContain("Codex update");
  });
  it("renders the major workflow event families", () => {
    const steps = [
      step("prompt", "log", { source: "user", mode: "code", attachmentNames: ["spec.md"] }, "Implement the plan"),
      step("status", "status", {}, "Run completed successfully"),
      step("reason", "output", { assistantKind: "reasoning" }, "Reasoning\n".repeat(10)),
      step("answer", "output", {}, "Implemented the change"),
      step("plan-progress", "plan-progress", { planProgress: { steps: [{ title: "Inspect", status: "completed" }] } }, "Inspect"),
      step("plan", "plan", {}, "1. [x] Inspect\n2. [ ] Implement"),
      step("approval", "approval-requested", { requestKind: "approval", approvalRequestId: "approval-1" }, "pnpm test"),
      step("input", "user-input-requested", {
        requestKind: "user-input",
        userInputRequestId: "request-1",
        userInputQuestions: [{ id: "scope", header: "Scope", question: "Which scope?", options: [{ label: "All", description: "Everything" }] }],
      }, "Choose scope"),
      step("diff", "diff-updated", { toolName: "write_file", path: "src/App.tsx" }, "diff --git a/src/App.tsx b/src/App.tsx\n+change"),
      step("tool-call", "tool-call", { callId: "call-1", toolName: "run_shell", command: "pnpm test" }, "pnpm test"),
      step("tool-result", "tool-result", { callId: "call-1", toolName: "run_shell", command: "pnpm test", ok: true }, "passed"),
      step("error", "error", {}, "Failure detail"),
    ];

    const markup = renderToStaticMarkup(
      <RunActivityTimeline
        steps={steps}
        run={{ id: "run-1", status: "completed", mode: "code" }}
        density="detailed"
        runStartedAt="2026-01-01T00:00:00.000Z"
        restorablePromptStepId="prompt"
        onCopyStepContent={async () => undefined}
        onUndoRunToLastPrompt={() => undefined}
        onCancelRunShell={() => undefined}
        onPreparePlanContinuation={() => undefined}
        onSubmitPlanFeedback={async () => undefined}
        onSubmitUserInputAnswers={async () => undefined}
        onOpenWorkspaceFile={() => undefined}
      />,
    );

    expect(markup).toContain("Implemented the change");
    // The run is over, so its question is collapsed to a line.
    expect(markup).toContain("Not answered");
    expect(markup).toContain("Scope");
    expect(markup).toContain("pnpm test");
    expect(markup).toContain("Failure detail");
  });

  it("renders active, compact, and empty timeline states", () => {
    const active = renderToStaticMarkup(
      <RunActivityTimeline
        steps={[step("prompt", "log", { source: "user" }, "Continue"), step("answer", "output", {}, "Working")]}
        run={{ id: "run-active", status: "running", mode: "plan" }}
        density="compact"
        showLoading
      />,
    );
    expect(active).toContain("Agent is working");
    expect(renderToStaticMarkup(<RunActivityTimeline steps={[]} run={{ id: "empty", status: "completed", mode: "code" }} />)).toContain("No activity recorded");
  });

  it("shows a model switch as its own divider between the turn end and the next prompt", () => {
    const completion = { ...step("completion", "status", {}, "Run completed successfully"), title: "Run completed" };
    const handoff = {
      ...step("handoff", "status", {
        modelHandoff: {
          fromModelId: "m-1", fromModelLabel: "Claude Sonnet", toModelId: "m-2", toModelLabel: "GPT-6.1 Sol",
          toProviderLabel: "Codex", providerChanged: true, context: "history",
        },
      }, "Passing over to GPT-6.1 Sol · Codex"),
      title: "Model switched",
    };
    const markup = renderToStaticMarkup(<RunActivityTimeline
      steps={[completion, handoff, step("prompt", "log", { source: "user", mode: "code" }, "Do you agree?")]}
      run={{ id: "switch", status: "running", mode: "code" }}
    />);
    expect(markup).toContain('aria-label="Passing over to GPT-6.1 Sol · Codex, conversation handed over"');
    expect(markup).toContain("agent-turn-end--handoff");
    // The note is part of the visible label (never truncated) and of the accessible name.
    expect(markup).not.toMatch(/agent-turn-end-note[^"]*truncate/);
    expect(markup).toContain("conversation handed over");
    expect(markup).toContain("From Claude Sonnet to GPT-6.1 Sol · Codex");
    // Not folded into a generic status group with the completion divider.
    expect(markup).not.toContain(">Model switched<");
    expect(markup.match(/role="separator"/g)?.length).toBe(2);
  });

  it("shows effort changes on the handoff divider and as their own divider", () => {
    const handoff = {
      ...step("handoff", "status", {
        modelHandoff: {
          fromModelId: "m-1", fromModelLabel: "Claude Sonnet", toModelId: "m-2", toModelLabel: "GPT-6.1 Sol",
          toProviderLabel: "Codex", providerChanged: true, context: "history",
        },
        effortChange: { fromEffort: "medium", toEffort: "xhigh" },
      }, "Passing over to GPT-6.1 Sol · Codex"),
      title: "Model switched",
    };
    const effortOnly = {
      ...step("effort", "status", { effortChange: { fromEffort: "xhigh", toEffort: "auto" } }, "Effort Extra high → Provider default"),
      title: "Effort changed",
    };
    const markup = renderToStaticMarkup(<RunActivityTimeline
      steps={[handoff, step("prompt-1", "log", { source: "user", mode: "code" }, "Review"), effortOnly, step("prompt-2", "log", { source: "user", mode: "code" }, "Quick fix")]}
      run={{ id: "effort", status: "running", mode: "code" }}
    />);
    expect(markup).toContain('aria-label="Passing over to GPT-6.1 Sol · Codex, Extra high effort, conversation handed over"');
    expect(markup).toContain("Effort Medium → Extra high");
    expect(markup).toContain('aria-label="Effort Extra high → Provider default"');
    expect(markup).not.toContain(">Effort changed<");
    expect(markup.match(/role="separator"/g)?.length).toBe(2);
  });

  it("presents a completed coordinator turn as waiting while subagents are still running", () => {
    const completion = step(
      "completion",
      "status",
      {},
      "Run completed successfully.\nInput tokens: 100\nOutput tokens: 20",
    );
    completion.title = "Run completed";

    const waiting = renderToStaticMarkup(
      <RunActivityTimeline
        steps={[completion]}
        run={{ id: "coordinator", status: "completed", mode: "code", orchestrationStatus: "waiting" }}
      />,
    );
    const completed = renderToStaticMarkup(
      <RunActivityTimeline
        steps={[completion]}
        run={{ id: "coordinator", status: "completed", mode: "code", orchestrationStatus: "completed" }}
      />,
    );

    expect(waiting).toContain("Waiting for subagents to complete");
    expect(waiting).toContain("The coordinator turn completed and is waiting for delegated subagents.");
    expect(waiting).not.toContain("Run completed successfully");
    expect(completed).toContain("Run completed");
    expect(completed).not.toContain("Waiting for subagents to complete");
  });

  it("labels each coordinator wait by what that turn waited for", () => {
    const forSubagents = step(
      "wait-subagents",
      "status",
      { waitingForSubagents: true, orchestrationWakeMode: "all-terminal" },
      "The coordinator turn completed and is waiting for delegated subagents.\nInput tokens: 100\nOutput tokens: 20",
    );
    forSubagents.title = "Waiting for subagents to complete";
    const forDecision = step(
      "wait-decision",
      "status",
      { waitingForSubagents: true, orchestrationWakeMode: "adoption-decided" },
      "The coordinator turn completed and is waiting for you to adopt or reject the proposed changes in the Agents panel.\nInput tokens: 200\nOutput tokens: 30",
    );
    forDecision.title = "Waiting for your decision on proposed changes";
    const older = step("older", "status", {}, "The coordinator turn completed and is waiting for delegated subagents.\nInput tokens: 1");
    older.title = "Waiting for subagents to complete";

    // The orchestration now waits on the decision; the earlier turn still shows what it waited for.
    expect(resolveRunStatusStepPresentation(forSubagents, "waiting").title).toBe("Waiting for subagents to complete");
    expect(resolveRunStatusStepPresentation(forDecision, "waiting")).toEqual({
      title: "Waiting for your decision on proposed changes",
      content: "The coordinator turn completed and is waiting for you to adopt or reject the proposed changes in the Agents panel.\nInput tokens: 200\nOutput tokens: 30",
    });
    expect(resolveRunStatusStepPresentation(older, "waiting").title).toBe("Waiting for subagents to complete");

    const markup = renderToStaticMarkup(
      <RunActivityTimeline
        steps={[forDecision]}
        run={{ id: "coordinator", status: "completed", mode: "code", orchestrationStatus: "waiting" }}
      />,
    );
    expect(markup).toContain("Waiting for your decision on proposed changes");
    expect(markup).not.toContain("Waiting for subagents to complete");
  });

  it("cleans generated attachment text from single prompt entries", () => {
    const prompt = renderToStaticMarkup(
      <RunActivityTimeline
        steps={[step("prompt", "log", { source: "user", attachmentNames: ["spec.md"] }, "Update the form\nAttachments: spec.md")]}
        run={{ id: "run-prompt", status: "completed", mode: "code" }}
      />,
    );
    const attachmentOnly = renderToStaticMarkup(
      <RunActivityTimeline
        steps={[step("prompt", "log", { source: "user", attachmentNames: ["spec.md"] }, "(no text)\nAttachments: spec.md")]}
        run={{ id: "run-attachment", status: "completed", mode: "code" }}
      />,
    );

    expect(prompt).toContain("Update the form");
    expect(prompt).not.toContain("Attachments:");
    // The file keeps its tile, which sits over the bubble by default.
    expect(prompt.indexOf("spec.md")).toBeLessThan(prompt.indexOf("Update the form"));
    expect(attachmentOnly).not.toContain("(no text)");
    expect(attachmentOnly).not.toContain("Attachments:");
  });

  it("renders the virtualized timeline shell without crashing", () => {
    const virtualized = renderToStaticMarkup(
      <RunActivityTimeline
        steps={[step("prompt", "log", { source: "user" }, "Continue"), step("answer", "output", {}, "Working")]}
        run={{ id: "run-virtual", status: "running", mode: "code" }}
        virtualized
        showBoundaryControls
        showLoading
      />,
    );
    expect(virtualized).toContain("agent-virtual-spacer");
    expect(virtualized).toContain('aria-label="Scroll to top"');
    expect(virtualized).toContain('aria-label="Scroll to bottom"');
    expect(virtualized.indexOf('aria-label="Scroll controls"')).toBeLessThan(virtualized.indexOf('class="agent-worklog'));
  });

  it("keeps adjacent tool calls grouped as one tool batch", () => {
    const entries = buildActivityEntries([
      step("call-1", "tool-call", { callId: "1", toolName: "read_file", path: "a.ts" }),
      step("result-1", "tool-result", { callId: "1", toolName: "read_file", path: "a.ts" }),
      step("call-2", "tool-call", { callId: "2", toolName: "read_file", path: "b.ts" }),
      step("result-2", "tool-result", { callId: "2", toolName: "read_file", path: "b.ts" }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("tool-batch");
    expect(entries[0]?.kind === "tool-batch" ? entries[0].items : []).toHaveLength(2);
  });

  it("folds Codex file diffs into their matching collapsed tool batch", () => {
    const steps = ["a.ts", "b.ts", "c.ts"].flatMap((path, index) => {
      const callId = `file-change:${String(index)}`;
      const toolName = index === 1 ? "delete_file" : "write_file";
      return [
        step(`call-${String(index)}`, "tool-call", { callId, toolName: "write_file", path }),
        step(
          `diff-${String(index)}`,
          "diff-updated",
          { callId: `${callId}:diff`, toolName, path, writeFileUnifiedDiff: `diff --git a/${path} b/${path}` },
        ),
        step(`result-${String(index)}`, "tool-result", { callId, toolName, path, ok: true }),
      ];
    });

    const entries = buildActivityEntries(steps);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("tool-batch");
    expect(entries[0]?.kind === "tool-batch" ? entries[0].items : []).toHaveLength(3);

    const markup = renderToStaticMarkup(
      <RunToolCallCollapseThresholdProvider threshold={2}>
        <RunActivityTimeline steps={steps} run={{ id: "file-change-run", status: "completed", mode: "code" }} />
      </RunToolCallCollapseThresholdProvider>,
    );
    expect(markup).toContain('aria-label="Expand 3 consecutive tool calls"');
    expect(markup).toContain("Write ×2");
    expect(markup).toContain("Delete ×1");
    expect(markup).not.toContain("Diffs (3)");
    expect(markup).not.toContain("a.ts");
  });

  it("keeps consecutive same-path delete diffs in separate tool rows", () => {
    const firstDiff = "diff --git a/a.ts b/a.ts\n-deleted first version";
    const secondDiff = "diff --git a/a.ts b/a.ts\n-deleted second version";
    const items = [firstDiff, secondDiff].map((writeFileUnifiedDiff, index) => ({
      kind: "tool" as const,
      callStep: step(`delete-call-${String(index)}`, "tool-call", {
        callId: `delete-${String(index)}`,
        toolName: "write_file",
        path: "a.ts",
      }),
      callMetadata: { callId: `delete-${String(index)}`, toolName: "write_file", path: "a.ts" },
      resultStep: step(`delete-result-${String(index)}`, "tool-result", {
        callId: `delete-${String(index)}`,
        toolName: "delete_file",
        path: "a.ts",
        ok: true,
        writeFileUnifiedDiff,
      }),
      resultMetadata: {
        callId: `delete-${String(index)}`,
        toolName: "delete_file",
        path: "a.ts",
        ok: true,
        writeFileUnifiedDiff,
      },
    }));

    const rows = summarizeToolBatchItems(items);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.toolName)).toEqual(["delete_file", "delete_file"]);
    expect(rows.map((row) => row.writeFileDiff)).toEqual([firstDiff, secondDiff]);
  });

  it("describes what a tool acted on, relative to the workspace and never by the tool's own name", () => {
    const summarize = (callMetadata: Record<string, unknown>, resultMetadata: Record<string, unknown> = {}, input = "") =>
      summarizeToolBatchItems([{ kind: "tool", callStep: step("call", "tool-call", callMetadata, input), callMetadata, resultStep: step("result", "tool-result", resultMetadata), resultMetadata }], "/repo")[0]!;

    expect(summarize({ toolName: "read_file", path: "/repo/src/a.ts" }, { toolName: "read_file" }).detail).toBe("src/a.ts");
    expect(summarize({ toolName: "taskstop" }, { toolName: "taskstop" }, '{"task_id":"42"}').detail).toBeNull();
    expect(summarize({ toolName: "skill" }, {}, '{"skill":"code-review"}').detail).toBe("code-review");
    expect(summarize({ toolName: "search_repo", query: "TODO", path: "/repo/src" })).toMatchObject({ detail: "TODO in src", detailIsQuery: true });
    expect(summarize({ toolName: "run_shell", command: "cd /repo && pnpm test" }).command).toBe("pnpm test");
  });

  it("collapses only tool-call streaks that exceed the configured threshold", () => {
    const steps = ["a.ts", "b.ts", "c.ts"].flatMap((path, index) => [
      step(`call-${String(index)}`, "tool-call", { callId: String(index), toolName: "read_file", path }),
      step(`result-${String(index)}`, "tool-result", { callId: String(index), toolName: "read_file", path }),
    ]);
    const renderAtThreshold = (threshold: number) => renderToStaticMarkup(
      <RunToolCallCollapseThresholdProvider threshold={threshold}>
        <RunActivityTimeline steps={steps} run={{ id: `run-${String(threshold)}`, status: "completed", mode: "code" }} />
      </RunToolCallCollapseThresholdProvider>,
    );

    const collapsed = renderAtThreshold(2);
    expect(collapsed).toContain('aria-label="Expand 3 consecutive tool calls"');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain("3 tool calls");
    expect(collapsed).toContain("Read ×3");
    expect(collapsed).not.toContain("a.ts");

    const belowLimit = renderAtThreshold(3);
    expect(belowLimit).not.toContain("consecutive tool calls");
    expect(belowLimit).toContain("a.ts");
    expect(belowLimit).toContain("b.ts");
    expect(belowLimit).toContain("c.ts");
  });

  it("marks only workspace-file tool paths as openable", () => {
    expect(isOpenableToolPath("read_file", "src/App.tsx")).toBe(true);
    expect(isOpenableToolPath("write_file", "src/App.tsx")).toBe(true);
    expect(isOpenableToolPath("edit_file", "src/App.tsx")).toBe(true);
    expect(isOpenableToolPath("delete_file", "src/App.tsx")).toBe(true);
    expect(isOpenableToolPath("list_files", "src")).toBe(true);
    expect(isOpenableToolPath("search_repo", "src")).toBe(true);
    expect(isOpenableToolPath("run_shell", "pnpm test")).toBe(false);
    expect(isOpenableToolPath("read_file", "  ")).toBe(false);
  });

  it("appends plan decision, loading, and end spacer rows in order", () => {
    const entries = buildActivityEntries([step("prompt", "log", { source: "user" }, "Build a feature")]);
    const items = buildTimelineRenderItems({
      entries,
      density: "comfortable",
      canShowPlanDecision: true,
      latestPlanDecisionText: "Plan text",
      showLoading: true,
    });

    expect(items.map((item) => item.kind)).toEqual(["entry", "plan-decision", "loading", "end"]);
  });

  it("keeps virtual row keys stable while live activity groups grow", () => {
    const renderItems = (steps: RunActivityStep[]) =>
      buildTimelineRenderItems({
        entries: buildActivityEntries(steps, { runActive: true }),
        density: "comfortable",
        canShowPlanDecision: false,
        latestPlanDecisionText: null,
        showLoading: true,
      });

    const activityUpdates = [
      {
        before: [step("answer-1", "output", {}, "First answer")],
        after: [step("answer-1", "output", {}, "First answer"), step("answer-2", "output", {}, "Second answer")],
      },
      {
        before: [step("call-1", "tool-call", { callId: "1", toolName: "read_file", path: "a.ts" })],
        after: [
          step("call-1", "tool-call", { callId: "1", toolName: "read_file", path: "a.ts" }),
          step("result-1", "tool-result", { callId: "1", toolName: "read_file", path: "a.ts" }),
          step("call-2", "tool-call", { callId: "2", toolName: "read_file", path: "b.ts" }),
        ],
      },
      {
        before: [step("diff-1", "diff-updated", { toolName: "write_file", path: "a.ts" })],
        after: [
          step("diff-1", "diff-updated", { toolName: "write_file", path: "a.ts" }),
          step("diff-2", "diff-updated", { toolName: "write_file", path: "b.ts" }),
        ],
      },
      {
        before: [step("answer-1", "output", {}, "First answer")],
        after: [step("answer-1", "output", {}, "First answer"), step("error-1", "error", {}, "Something failed")],
      },
    ];

    for (const update of activityUpdates) {
      const before = renderItems(update.before);
      const after = renderItems(update.after);

      expect(after[0]?.key).toBe(before[0]?.key);
      expect(after.find((item) => item.kind === "loading")?.key).toBe(before.find((item) => item.kind === "loading")?.key);
      expect(after.at(-1)?.key).toBe(before.at(-1)?.key);
    }
  });

  it("omits tool rows from compact timeline items", () => {
    const entries = buildActivityEntries([
      step("call-1", "tool-call", { callId: "1", toolName: "run_shell", command: "pnpm test" }),
      step("result-1", "tool-result", { callId: "1", toolName: "run_shell", command: "pnpm test" }),
      step("answer", "output", { source: "assistant" }, "Done"),
    ]);

    const items = buildTimelineRenderItems({
      entries,
      density: "compact",
      canShowPlanDecision: false,
      latestPlanDecisionText: null,
      showLoading: false,
    });

    expect(items.map((item) => item.kind)).toEqual(["entry", "end"]);
    expect(items[0]?.kind === "entry" ? items[0].entry.kind : null).toBe("single");
  });

  it("groups consecutive diff updates into one diff batch", () => {
    const entries = buildActivityEntries([
      step("diff-1", "diff-updated", { toolName: "write_file", path: "a.ts" }, "diff --git a/a.ts b/a.ts"),
      step("diff-2", "diff-updated", { toolName: "write_file", path: "b.ts" }, "diff --git a/b.ts b/b.ts"),
      step("answer", "output", { source: "assistant" }, "Done"),
    ]);

    expect(entries).toHaveLength(2);
    expect(entries[0]?.kind).toBe("diff-batch");
    expect(entries[0]?.kind === "diff-batch" ? entries[0].items : []).toHaveLength(2);
  });

  it("omits all plan progress rows while preserving the conversation and proposed plans", () => {
    const entries = buildActivityEntries([
      step("progress-1", "plan-progress", { planProgress: { steps: [{ title: "First", status: "inProgress" }] } }, "1. [-] First"),
      step("answer", "output", { source: "assistant" }, "Working on it"),
      step("progress-2", "plan-progress", { planProgress: { steps: [{ title: "First", status: "completed" }] } }, "1. [x] First"),
      step("plan", "plan-updated", {}, "1. Next task\n2. Validate"),
    ]);

    const progressEntries = entries.filter((entry) => entry.kind === "single" && entry.step.eventType === "plan-progress");

    expect(progressEntries).toHaveLength(0);
    expect(entries.map((entry) => entry.kind === "single" ? entry.step.id : entry.kind)).toEqual(["answer", "plan"]);
  });
});

describe("run activity timeline subagents", () => {
  const subagentLifecycle = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
    id,
    source: "claude-code",
    status,
    name: "general-purpose",
    description: "Count .txt files",
    ...extra,
  });

  it("groups subagent lifecycle and stamped inner steps into one subagent entry", () => {
    const entries = buildActivityEntries([
      step("prompt", "log", { source: "user" }, "Count files"),
      step("spawn", "tool-progress", {
        toolName: "subagent",
        callId: "agent-1",
        subagent: { id: "agent-1", source: "claude-code", status: "completed", name: "general-purpose", summary: "2 files" },
      }),
      step("inner-call", "tool-call", { callId: "inner-1", toolName: "search_repo", subagentId: "agent-1" }),
      step("inner-result", "tool-result", { callId: "inner-1", toolName: "search_repo", subagentId: "agent-1" }),
      step("answer", "output", { source: "assistant" }, "There are 2 files."),
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual(["single", "subagent", "single"]);
    const subagentEntry = entries[1];
    if (subagentEntry?.kind !== "subagent") {
      throw new Error("expected a subagent entry");
    }
    expect(subagentEntry.info).toMatchObject({ id: "agent-1", status: "completed", summary: "2 files" });
    expect(subagentEntry.entries).toHaveLength(1);
    expect(subagentEntry.entries[0]?.kind).toBe("tool-batch");
  });

  it("keeps the subagent card anchored at its first lifecycle step across updates", () => {
    const entries = buildActivityEntries([
      step("spawn", "tool-progress", {
        toolName: "subagent",
        callId: "agent-1",
        subagent: subagentLifecycle("agent-1", "running"),
      }),
      step("answer", "output", { source: "assistant" }, "Delegating."),
      step("done", "tool-result", {
        toolName: "subagent",
        callId: "agent-1",
        subagent: { ...subagentLifecycle("agent-1", "completed"), summary: "All done" },
      }),
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual(["subagent", "single"]);
    const subagentEntry = entries[0];
    if (subagentEntry?.kind !== "subagent") {
      throw new Error("expected a subagent entry");
    }
    expect(subagentEntry.info.status).toBe("completed");
    expect(subagentEntry.info.summary).toBe("All done");
  });

  it("derives latest subagent states for header badges", () => {
    const subagents = deriveRunSubagents([
      step("spawn-1", "tool-progress", {
        subagent: { id: "agent-1", source: "codex-cli", status: "running" },
      }),
      step("spawn-2", "tool-progress", {
        subagent: { id: "agent-2", source: "codex-cli", status: "running" },
      }),
      step("done-1", "tool-result", {
        subagent: { id: "agent-1", source: "codex-cli", status: "completed" },
      }),
    ]);

    expect(subagents).toHaveLength(2);
    expect(subagents.find((subagent) => subagent.id === "agent-1")?.status).toBe("completed");
    expect(subagents.find((subagent) => subagent.id === "agent-2")?.status).toBe("running");
  });
});

describe("background shells that older Claude Code runs recorded as subagents", () => {
  const steps = [
    step("call", "tool-call", { provider: "claude-code", toolName: "run_shell", callId: "toolu_1", command: "npm ci" }, "npm ci"),
    step("task", "tool-result", {
      provider: "claude-code",
      toolName: "subagent",
      callId: "toolu_1",
      subagent: { id: "toolu_1", source: "claude-code", status: "completed", description: "npm ci" },
    }, "Command completed"),
  ];

  it("leaves them out of the subagent list", () => {
    expect(deriveRunSubagents(steps)).toEqual([]);
  });

  it("shows them as the one tool call they are", () => {
    const entries = buildActivityEntries(steps);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "tool-batch", items: [{ callStep: { id: "call" }, resultStep: { id: "task" } }] });
  });
});

describe("run activity timeline subagent cancellation", () => {
  const runningSubagentStep = step("spawn", "tool-progress", {
    toolName: "subagent",
    callId: "agent-1",
    subagent: { id: "agent-1", source: "codex-cli", status: "running", description: "Explore" },
  });

  it("coerces non-terminal subagents to cancelled once the run has stopped", () => {
    const entries = buildActivityEntries([runningSubagentStep], { runActive: false });
    const entry = entries[0];
    if (entry?.kind !== "subagent") {
      throw new Error("expected a subagent entry");
    }
    expect(entry.info.status).toBe("cancelled");

    const subagents = deriveRunSubagents([runningSubagentStep], { runActive: false });
    expect(subagents[0]?.status).toBe("cancelled");
  });

  it("keeps live statuses while the run is active and terminal statuses always", () => {
    const activeEntries = buildActivityEntries([runningSubagentStep], { runActive: true });
    expect(activeEntries[0]?.kind === "subagent" ? activeEntries[0].info.status : null).toBe("running");

    const completedStep = step("done", "tool-result", {
      toolName: "subagent",
      callId: "agent-2",
      subagent: { id: "agent-2", source: "codex-cli", status: "completed", summary: "ok" },
    });
    const stoppedEntries = buildActivityEntries([completedStep], { runActive: false });
    expect(stoppedEntries[0]?.kind === "subagent" ? stoppedEntries[0].info.status : null).toBe("completed");
  });
});

describe("tool target resolution", () => {
  it("keeps browser titles separate from targets, including result-side targets", () => {
    const call = { toolName: "buildwarden_browser", toolDisplayTitle: "Browser · screenshot", arguments: { action: "screenshot" } };
    expect(describeToolTarget(call, undefined)).toBeNull();
    expect(describeToolTarget(call, { arguments: { path: "screenshot.png" } })).toBe("screenshot.png");
    expect(describeToolTarget({ ...call, arguments: { action: "open", url: "http://localhost:4200/" } }, undefined)).toBe("http://localhost:4200/");
  });

  it("reads an ai-sdk path out of the call arguments while the tool is still running", () => {
    // ai-sdk only carries the raw arguments on the call and lifts `path` onto the result, so a
    // pending row has nothing but `arguments` to describe what the tool is touching.
    expect(describeToolTarget({ toolName: "read_file", arguments: { path: "src/app.css" } }, undefined)).toBe(
      "src/app.css",
    );
    expect(describeToolTarget({ toolName: "edit_file", arguments: { file_path: "src/app.ts" } }, undefined)).toBe(
      "src/app.ts",
    );
  });

  it("falls back to the tool result when the call carries no arguments", () => {
    expect(describeToolTarget({ toolName: "write_file" }, { toolName: "write_file", path: "src/app.html" })).toBe(
      "src/app.html",
    );
  });

  it("keeps using codex-style call metadata", () => {
    expect(describeToolTarget({ toolName: "run_shell", command: "npm run build" }, undefined)).toBe("npm run build");
    expect(describeToolTarget({ toolName: "write_file", path: "src/app.ts" }, { toolName: "write_file" })).toBe(
      "src/app.ts",
    );
  });

  it("never falls back to the tool name, which the row already labels", () => {
    expect(describeToolTarget({ toolName: "read_file" }, { toolName: "read_file", ok: true })).toBeNull();
    expect(describeToolTarget({ toolName: "read_file", arguments: { path: "  " } }, undefined)).toBeNull();
  });
});

describe("final answer detection", () => {
  const turn = (prefix: string) => [
    step(`${prefix}-prompt`, "log", { source: "user" }, "Do it"),
    step(`${prefix}-narration`, "output", {}, "Looking around"),
    step(`${prefix}-call`, "tool-call", { callId: `${prefix}-1`, toolName: "read_file", path: "a.ts" }),
    step(`${prefix}-result`, "tool-result", { callId: `${prefix}-1`, toolName: "read_file", path: "a.ts" }),
    step(`${prefix}-answer`, "output", {}, "Done"),
    step(`${prefix}-status`, "status", {}, "Run completed successfully"),
  ];
  const finalStepIds = (steps: RunActivityStep[], runActive: boolean) => {
    const entries = buildActivityEntries(steps);
    return [...findFinalAnswerEntries(entries, runActive)].map((entry) => (entry.kind === "single" ? entry.step.id : entry.kind));
  };

  it("marks only the last assistant message after a turn's tool work as final", () => {
    expect(finalStepIds([...turn("a"), ...turn("b")], false)).toEqual(["a-answer", "b-answer"]);
  });

  it("leaves the live turn without a final answer while the run is active", () => {
    expect(finalStepIds([...turn("a"), ...turn("b").slice(0, 5)], true)).toEqual(["a-answer"]);
  });

  it("treats a message followed by more tool work as narration", () => {
    const steps = turn("a");
    const [, narration, call, result] = steps;
    expect(finalStepIds([steps[0]!, narration!, call!, result!], false)).toEqual([]);
  });
});

describe("run cancellation", () => {
  const titled = (value: RunActivityStep, title: string): RunActivityStep => ({ ...value, title });

  it("keeps one standalone cancellation per turn and resets after a new prompt", () => {
    const entries = buildActivityEntries([
      step("queued", "status", {}, "Preparing workspace"),
      titled(step("cancel-request", "status", {}, "Cancellation requested."), "Run cancelled"),
      titled(step("cancel-error", "error", {}, "Run cancelled."), "Run cancelled"),
      step("follow-up", "log", { source: "user" }, "Try again"),
      titled(step("cancel-again", "error", {}, "Run cancelled."), "Run cancelled"),
    ]);
    expect(entries.map((entry) => (entry.kind === "single" ? entry.step.id : entry.kind))).toEqual([
      "queued",
      "cancel-request",
      "follow-up",
      "cancel-again",
    ]);
  });
});
