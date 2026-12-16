import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { buildDependencySummaryText } from "./project-insights";
import { PrReviewHttpError } from "./pr-review/pr-review-http-client";
import { GitlabMrReviewProvider } from "./pr-review/gitlab-mr-review-provider";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildWardenDatabase } from "@buildwarden/db";
import { APP_SETTING_KEYS, formatAutomationLocalDateTime, prWatchDeliveryMarker } from "@buildwarden/shared";
import type {
  ChatEvent,
  ChatRecord,
  GenerateProjectInsightInput,
  ModelRecord,
  OrchestrationRecord,
  OrchestrationTaskMessageRecord,
  OrchestrationTaskRecord,
  ProjectAutomationRecord,
  ProjectRecord,
  ProjectTaskRecord,
  PrWatchRecord,
  ProviderAccountRecord,
  RunInput,
  RunEvent,
  RunRecord,
  WorkspaceSetupProfile,
} from "@buildwarden/shared";
import type { SecretStore } from "@buildwarden/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitService } from "@buildwarden/git-service";
import { hydratePriorMessageAttachments } from "@buildwarden/provider-ai-sdk";
import { AppController } from "./app-controller";
import { internalsOf, serviceOf } from "./controller-test-internals";
import { buildPriorRunMessagesFromSteps, extractInitialRunAttachmentsFromSteps, mergeProjectTaskRunAttachments, readPrWatchTurnResult } from "./services/run-step-content";
import { latestRunExecutionSettings, latestUserTurnUsedFullAccess, mergeOrchestrationExecutionOptions, resolveOrchestrationChildFullAccess } from "./services/run-execution-settings";
import type { AppControllerDesktopServices } from "./desktop-platform-services";
import { HostEventBus } from "./host-events";
import type { ProjectPrReviewProvider } from "./pr-review/pr-review-types";
import type { PrWatchHost } from "./pr-watch-service";
import { advanceReportedTokenUsage, EMPTY_REPORTED_TOKEN_USAGE } from "./token-usage-accounting";
import * as utilityTextGeneration from "./utility-text-generation";
import * as chatWorkspace from "./chat-workspace";
import * as runForgeSource from "./run-forge-source";
import { lightweightForgeSummary } from "./run-forge-policy";
import { CursorAccountUsage } from "./cursor-account-usage";
import { ModelPriceList } from "./model-price-list";
import { SessionUsageWorkerClient } from "./session-usage-worker-client";
import { localDayKey } from "./usage-cost-report";

const project = {
  id: "project-1",
  name: "Project",
  kind: "git",
  repoPath: "C:\\repo",
  baseBranch: "main",
} as ProjectRecord;

const provider = {
  id: "provider-1",
  providerType: "ai-sdk",
  label: "Provider",
  apiBaseUrl: null,
  apiKeyRef: "secret-1",
  configJson: "{}",
} as ProviderAccountRecord;

const model = {
  id: "model-1",
  providerAccountId: provider.id,
  modelId: "gpt-5",
  displayName: "GPT-5",
  baseUrlOverride: null,
  configJson: "{}",
  capabilitiesJson: "{}",
  enabled: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as ModelRecord;

const task = {
  id: "task-1",
  projectId: project.id,
  title: "Task",
  prompt: "Prompt",
  attachments: [],
  status: "open",
  runId: null,
  pullRequestUrl: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} satisfies ProjectTaskRecord;

const automation = {
  id: "automation-1",
  projectId: project.id,
  name: "Daily review",
  prompt: "Review the project",
  attachments: [],
  scheduleKind: "cron",
  cronExpression: "0 9 * * *",
  timeZone: "UTC",
  modelId: model.id,
  effort: "high",
  executionOptions: { reasoningEffort: "high" },
  workspaceType: "worktree",
  baseBranch: "main",
  onlyIfPreviousFinished: true,
  enabled: true,
  lastScheduledAt: null,
  nextRunAt: "2026-08-20T09:00:00.000Z",
  lastError: null,
  trigger: { kind: "schedule" },
  workflow: { check: null, steps: [] },
  createdAt: "2026-08-19T09:00:00.000Z",
  updatedAt: "2026-08-19T09:00:00.000Z",
} satisfies ProjectAutomationRecord;

type DbOverrides = Partial<Record<keyof BuildWardenDatabase, unknown>>;

const createHarness = (overrides: DbOverrides = {}) => {
  const settings: Record<string, string> = {};
  const calls = {
    setSetting: vi.fn((key: string, value: string) => { settings[key] = value; }),
    deleteSetting: vi.fn((key: string) => { delete settings[key]; }),
    updateProjectBaseBranch: vi.fn((_projectId: string, baseBranch: string) => ({ ...project, baseBranch })),
  };
  const defaults: DbOverrides = {
    getFilePath: vi.fn(() => join(logDir, "state.sqlite")),
    getSettings: vi.fn(() => ({ ...settings })),
    getSnapshot: vi.fn(() => ({ projects: [], providerAccounts: [], models: [], runs: [], chats: [], bookmarks: [], chatBookmarks: [], settings: {} })),
    getProject: vi.fn(() => project),
    listProjects: vi.fn(() => [project]),
    touchProject: vi.fn(),
    updateProjectBaseBranch: calls.updateProjectBaseBranch,
    setSetting: calls.setSetting,
    deleteSetting: calls.deleteSetting,
    listRunTurnRestorePoints: vi.fn(() => []),
    getLatestRunTurnRestorePointId: vi.fn(() => null),
    listAutomationWorkflowRuns: vi.fn(() => []),
    hasAutomationWorkflowRunWithStatuses: vi.fn(() => false),
    getPrWatch: vi.fn(() => null),
    listPrWatchesWithStatuses: vi.fn(() => []),
    getPendingRunRewind: vi.fn(() => null),
    listPendingRewindWorkspaces: vi.fn(() => []),
    saveRunTurnRestorePoint: vi.fn(),
    getRunSteps: vi.fn(() => []),
    getRunPromptRestorePoint: vi.fn(() => null),
    getRunCheckpointJson: vi.fn(() => null),
    setRunCheckpointJson: vi.fn(),
    deleteRunCheckpoint: vi.fn(),
    recordRunReviewBaseline: vi.fn(),
    setRunPromptRestorePoint: vi.fn(),
    deleteRunPromptRestorePoint: vi.fn(),
    getProviderAccount: vi.fn(() => provider),
    addProviderAccount: vi.fn((input: object) => ({ ...provider, ...input })),
    countProviderAccountReferences: vi.fn(() => 0),
    deleteProviderAccount: vi.fn(),
    getModel: vi.fn(() => model),
    addModel: vi.fn((input: object) => ({ ...model, ...input })),
    getModelDeletionTargets: vi.fn(() => ({
      runIds: [],
      chatIds: [],
      projectInsightIds: [],
      projectLabThreadIds: [],
      projectLoopIds: [],
      orchestrationIds: [],
      automationIds: [],
    })),
    deleteProjectInsights: vi.fn(),
    deleteModel: vi.fn(),
    createProjectTask: vi.fn((_projectId: string, input: object) => ({ ...task, ...input })),
    getProjectTask: vi.fn(() => task),
    updateProjectTask: vi.fn((_taskId: string, input: object) => ({ ...task, ...input })),
    deleteProjectTask: vi.fn(),
    addRunNote: vi.fn((_runId: string, content: string) => ({ id: "note-1", runId: "run-1", content, status: "open" })),
    updateRunNote: vi.fn((_noteId: string, input: object) => ({ id: "note-1", runId: "run-1", content: "note", status: "open", ...input })),
    deleteRunNote: vi.fn(),
    updateRunListVisibility: vi.fn((_runId: string, visibility: string) => ({ id: "run-1", listVisibility: visibility } as RunRecord)),
    getOrchestrationTaskByChildRunId: vi.fn(() => null),
    getOrchestrationByCoordinatorRunId: vi.fn(() => null),
    listCouncilRounds: vi.fn(() => []),
    hasCouncilRoundWithStatuses: vi.fn(() => false),
    listModels: vi.fn(() => []),
    listCouncilChildRunIds: vi.fn(() => []),
    getProviderSessionRuntime: vi.fn(() => null),
    listRunsForProject: vi.fn(() => []),
    listAllChats: vi.fn(() => []),
    listProviderSessionWorkspaces: vi.fn(() => []),
  };
  const db = { ...defaults, ...overrides } as unknown as BuildWardenDatabase;
  const secrets = {
    readSecret: vi.fn(async (): Promise<string | null> => null),
    saveSecret: vi.fn(async () => undefined),
    deleteSecret: vi.fn(async () => undefined),
  } satisfies SecretStore;
  const desktop = {
    pickProjectDirectory: vi.fn(async () => null),
    pickIdeExecutable: vi.fn(async () => null),
    openPathInFileManager: vi.fn(async () => ({ ok: true })),
    openExternalUrl: vi.fn(async () => ({ ok: true })),
    launchIdeWithFolder: vi.fn(async () => undefined),
  } satisfies AppControllerDesktopServices;
  const terminal = { killForRunId: vi.fn() };
  const events = new HostEventBus();
  const lifecycle = { onRunDeleted: vi.fn() };
  const logDir = mkdtempSync(join(tmpdir(), "buildwarden-controller-"));
  return {
    controller: new AppController(db, secrets, logDir, desktop, terminal, events, lifecycle),
    db,
    secrets,
    desktop,
    terminal,
    events,
    lifecycle,
    settings,
    calls,
    logDir,
  };
};

const tempDirs: string[] = [];

describe("optional prompt restore capture", () => {
  it.each((["initial", "follow-up"] as const).flatMap((commandType) =>
    (["git", "folder"] as const).flatMap((workspaceVcs) =>
      (["getLatestUserCommandStep", "getRunPromptRestorePoint", "getProviderAccountSessionRuntime", "saveRunTurnRestorePoint"] as const)
        .map((failure) => ({ commandType, workspaceVcs, failure })))))("continues after $failure fails for $commandType in a $workspaceVcs workspace", async ({ commandType, workspaceVcs, failure }) => {
    const run = { id: "run-1", kind: "standard", providerAccountId: provider.id, worktreePath: project.repoPath, workspaceVcs } as RunRecord;
    const h = createHarness({
      getRun: () => run,
      getLatestUserCommandStep: vi.fn(() => ({ id: "prompt", content: "Task", metadataJson: JSON.stringify({ source: "user", commandType }) })),
      getProviderAccountSessionRuntime: vi.fn(() => null),
      [failure]: vi.fn(() => { throw new Error("restore storage unavailable"); }),
    });
    tempDirs.push(h.logDir);
    const internal = internalsOf(h.controller) as unknown as {
      capturePromptRestorePoint: (id: string, type: "initial" | "follow-up") => Promise<void>;
      logControllerWarn: (message: string, metadata: Record<string, unknown>) => void;
    };
    const warn = vi.spyOn(internal, "logControllerWarn").mockImplementation(() => {});
    vi.spyOn(GitService.prototype, "createPromptRestorePatch").mockResolvedValue("patch");
    vi.spyOn(GitService.prototype, "getHeadCommitSha").mockResolvedValue("head-sha");
    await expect(internal.capturePromptRestorePoint(run.id, commandType)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("rewind is unavailable"), { runId: run.id, error: "restore storage unavailable" });
    expect(h.db.deleteRunPromptRestorePoint).toHaveBeenCalledTimes(workspaceVcs === "folder" ? 1 : 0);
  });

  it.each(["initial", "follow-up"] as const)("clears a stale point and continues after %s capture fails", async (commandType) => {
    const run = { id: "run-1", worktreePath: project.repoPath, workspaceVcs: "git" } as RunRecord;
    const h = createHarness({ getRun: () => run });
    tempDirs.push(h.logDir);
    const internal = internalsOf(h.controller) as unknown as {
      capturePromptRestorePoint: (id: string, type: "initial" | "follow-up") => Promise<void>;
      logControllerWarn: (message: string, metadata: Record<string, unknown>) => void;
    };
    const warn = vi.spyOn(internal, "logControllerWarn").mockImplementation(() => {});
    const capture = vi.spyOn(GitService.prototype, "createPromptRestorePatch").mockResolvedValue("first patch");
    vi.spyOn(GitService.prototype, "getHeadCommitSha").mockResolvedValue("head-sha");
    await internal.capturePromptRestorePoint(run.id, "initial");
    expect(h.db.setRunPromptRestorePoint).toHaveBeenCalledWith(run.id, expect.objectContaining({ patch: "first patch", headSha: "head-sha" }));

    capture.mockRejectedValueOnce(new Error("Cannot capture dirty submodule content"));
    await expect(internal.capturePromptRestorePoint(run.id, commandType)).resolves.toBeUndefined();
    expect(h.db.deleteRunPromptRestorePoint).toHaveBeenCalledExactlyOnceWith(run.id);
    expect(h.db.setRunPromptRestorePoint).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("undo is unavailable"), { runId: run.id, error: "Cannot capture dirty submodule content" });

    await internal.capturePromptRestorePoint(run.id, commandType);
    expect(h.db.setRunPromptRestorePoint).toHaveBeenCalledTimes(2);
  });
});

describe("undo workspace isolation", () => {
  const setup = () => {
    const workspace = mkdtempSync(join(tmpdir(), "buildwarden-undo-workspace-"));
    tempDirs.push(workspace);
    const run = { id: "undo-run", projectId: project.id, worktreePath: workspace, workspaceType: "local", workspaceVcs: "git", status: "completed" } as RunRecord;
    const others: RunRecord[] = [];
    const sessions: Array<{ ownerId: string; ownerKind: "run" | "chat"; cwd: string }> = [];
    const harness = createHarness({
      getRun: () => run,
      listRunsForProject: () => [run, ...others],
      listProviderSessionWorkspaces: () => sessions,
      getRunPromptRestorePoint: () => ({ createdAt: "2026-11-01T00:00:00Z", commandType: "initial", patch: "patch" }),
    });
    tempDirs.push(harness.logDir);
    const internals = internalsOf(harness.controller) as unknown as {
      appendRunEvent: () => Promise<void>; clearRunCheckpoint: () => void; emitEvent: () => void;
      requireWorkspaceNotRestoring: (path: string) => void;
    };
    internals.appendRunEvent = vi.fn(async () => undefined);
    internals.clearRunCheckpoint = vi.fn();
    internals.emitEvent = vi.fn();
    const restore = vi.spyOn(GitService.prototype, "restorePromptRestorePatch").mockResolvedValue({ safetyPatchPath: null });
    const checkout = vi.spyOn(GitService.prototype, "checkoutWorktreeBranch").mockResolvedValue(undefined);
    return { ...harness, run, others, sessions, restore, checkout, internals };
  };

  it.each(["running", "completed"] as const)("refuses a workspace owned by another %s run", async (status) => {
    const h = setup();
    h.others.push({ ...h.run, id: "other-run", status });
    await expect(h.controller.undoRunToLastPrompt(h.run.id)).rejects.toThrow("shared with another run or chat");
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.checkout).not.toHaveBeenCalled();
  });

  it("refuses a nested workspace held by a chat's saved provider session", async () => {
    const h = setup();
    h.sessions.push({ ownerId: "chat-1", ownerKind: "chat", cwd: join(h.run.worktreePath, "nested") });
    await expect(h.controller.undoRunToLastPrompt(h.run.id)).rejects.toThrow("shared with another run or chat");
    expect(h.restore).not.toHaveBeenCalled();
  });

  it("allows an isolated workspace and prevents new workers until restoration finishes", async () => {
    const h = setup();
    h.sessions.push({ ownerId: h.run.id, ownerKind: "run", cwd: h.run.worktreePath });
    h.others.push({ ...h.run, id: "other", worktreePath: `${h.run.worktreePath}-other` });
    h.restore.mockImplementation(async (_path, _patch, options) => {
      expect(() => h.internals.requireWorkspaceNotRestoring(h.run.worktreePath)).toThrow("restoration to finish");
      options?.assertSafe?.();
      return { safetyPatchPath: null };
    });
    await h.controller.undoRunToLastPrompt(h.run.id);
    expect(h.restore).toHaveBeenCalledOnce();
    expect(() => h.internals.requireWorkspaceNotRestoring(h.run.worktreePath)).not.toThrow();
  });

  it("rechecks owners immediately before reset and releases the restoration guard on failure", async () => {
    const h = setup();
    h.restore.mockImplementation(async (_path, _patch, options) => {
      h.others.push({ ...h.run, id: "late-owner" });
      options?.assertSafe?.();
      return { safetyPatchPath: null };
    });
    await expect(h.controller.undoRunToLastPrompt(h.run.id)).rejects.toThrow("shared with another run or chat");
    expect(h.internals.clearRunCheckpoint).not.toHaveBeenCalled();
    expect(() => h.internals.requireWorkspaceNotRestoring(h.run.worktreePath)).not.toThrow();
  });

  it("rejects a local run during restoration before inserting a run or changing selection", async () => {
    const h = setup();
    const createRun = vi.fn();
    const updateRunStatus = vi.fn();
    h.db.createRun = createRun;
    h.db.updateRunStatus = updateRunStatus;
    h.db.getProject = vi.fn(() => ({ ...project, repoPath: h.run.worktreePath }));
    h.secrets.readSecret.mockResolvedValue("test-key");
    vi.spyOn(GitService.prototype, "getCurrentBranch").mockResolvedValue("main");
    const input: RunInput = {
      projectId: project.id, providerAccountId: provider.id, modelId: model.id,
      harnessType: "ai-sdk", mode: "code", workspaceType: "local", prompt: "New work",
    };
    h.restore.mockImplementation(async (_path, _patch, options) => {
      await expect(h.controller.createRun(input)).rejects.toThrow("restoration to finish");
      expect(createRun).not.toHaveBeenCalled();
      expect(updateRunStatus).not.toHaveBeenCalled();
      expect(h.calls.setSetting).not.toHaveBeenCalled();
      expect(h.internals.appendRunEvent).not.toHaveBeenCalled();
      options?.assertSafe?.();
      return { safetyPatchPath: null };
    });
    await h.controller.undoRunToLastPrompt(h.run.id);
    expect(h.restore).toHaveBeenCalledOnce();
    expect(() => h.internals.requireWorkspaceNotRestoring(h.run.worktreePath)).not.toThrow();
  });

  it.each(["undo", "continuation"])("serializes continuation copying with undo when %s starts first", async (first) => {
    const h = setup();
    h.db.getRunSteps = vi.fn(() => []);
    h.secrets.readSecret.mockResolvedValue("test-key");
    const sourceFile = join(h.run.worktreePath, "source.txt");
    writeFileSync(sourceFile, "original changes");
    const started = deferred<void>();
    const release = deferred<void>();
    const copied: string[] = [];
    const internals = internalsOf(h.controller) as unknown as {
      prepareContinuationWorkspace: () => Promise<never>;
    };
    const prepare = vi.spyOn(internals, "prepareContinuationWorkspace").mockImplementation(async () => {
      copied.push(readFileSync(sourceFile, "utf8"));
      if (first === "continuation") {
        started.resolve();
        await release.promise;
      }
      copied.push(readFileSync(sourceFile, "utf8"));
      // Stop before unrelated run insertion/worker startup, and exercise lock release on failure.
      throw new Error("Preparation stopped");
    });
    h.restore.mockImplementation(async () => {
      writeFileSync(sourceFile, "partially reset");
      if (first === "undo") {
        started.resolve();
        await release.promise;
      }
      writeFileSync(sourceFile, "restored changes");
      return { safetyPatchPath: null };
    });
    const continueRun = () => expect(h.controller.continueRun({
      sourceRunId: h.run.id, providerAccountId: provider.id, modelId: model.id,
      harnessType: "ai-sdk", mode: "code", prompt: "Continue", includeWorkspaceChanges: true,
    })).rejects.toThrow("Preparation stopped");
    const firstOperation = first === "undo" ? h.controller.undoRunToLastPrompt(h.run.id) : continueRun();
    await Promise.race([started.promise, firstOperation.then(() => { throw new Error("First operation finished before reaching its gate"); })]);
    const secondOperation = first === "undo" ? continueRun() : h.controller.undoRunToLastPrompt(h.run.id);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (first === "undo") expect(prepare).not.toHaveBeenCalled();
      else expect(h.restore).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([firstOperation, secondOperation]);
    }
    const expected = first === "undo" ? "restored changes" : "original changes";
    expect(copied).toEqual([expected, expected]);
    expect(readFileSync(sourceFile, "utf8")).toBe("restored changes");
  });
});
it("stops a rate-limited sweep and retries the project only after the host delay", async () => {
  vi.useFakeTimers();
  try {
    const runs = ["a", "b"].map((id) => ({ id, projectId: project.id, kind: "standard", workspaceVcs: "git", branchName: id } as RunRecord));
    const requests = runs.map((run, index) => ({ provider: "github", number: index + 1, url: `https://github.com/acme/repo/pull/${String(index + 1)}`, title: "PR", state: "open", sourceBranch: run.branchName, sourceRepository: "acme/repo", targetBranch: "main", draft: false }));
    const harness = createHarness({ listRunsForProject: () => runs, getRun: (id: string) => runs.find((run) => run.id === id), getRunForgeRequestCache: () => null, saveRunForgeRequest: vi.fn(), saveRunForgeSyncError: vi.fn() });
    tempDirs.push(harness.logDir);
    harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
    harness.secrets.readSecret.mockResolvedValue("token");
    vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
    const forge = { listRequests: vi.fn(async () => ({ items: requests })), getRequestStatus: vi.fn(async () => { throw new PrReviewHttpError("Rate limited", 429, 120_000); }) };
    const internal = internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider>; discoverProjectRunForgeRequests: (id: string, startup: boolean) => Promise<void> };
    internal.createProjectPrReviewProvider = async () => forge as unknown as ProjectPrReviewProvider;
    await internal.discoverProjectRunForgeRequests(project.id, true);
    expect(forge.getRequestStatus).toHaveBeenCalledExactlyOnceWith({ prUrl: requests[0]!.url });
    await vi.advanceTimersByTimeAsync(119_999);
    await internal.discoverProjectRunForgeRequests(project.id, true);
    expect(forge.listRequests).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await internal.discoverProjectRunForgeRequests(project.id, true);
    expect(forge.getRequestStatus).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});
it("shares successful GitLab source identities across provider instances, but retries failed lookups", async () => {
  const harness = createHarness();
  tempDirs.push(harness.logDir);
  const internal = internalsOf(harness.controller) as unknown as {
    resolveProjectPrReviewRemoteContext: () => Promise<object>;
    requireProjectForgeToken: () => Promise<string>;
    createProjectPrReviewProvider: (id: string) => Promise<ProjectPrReviewProvider>;
    forgeSourceIdentities: Map<string, unknown>;
  };
  internal.resolveProjectPrReviewRemoteContext = async () => ({ provider: "gitlab", webBaseUrl: "https://gitlab.com/group/project", repoLabel: "group/project", apiBaseUrl: "https://gitlab.com/api/v4", gitlab: { projectPath: "group/project", encodedProjectPath: "group%2Fproject" } });
  internal.requireProjectForgeToken = async () => "test-token";
  const resolve = vi.spyOn(GitlabMrReviewProvider.prototype, "getSourceRepository").mockRejectedValueOnce(new Error("offline")).mockResolvedValue("42");
  const first = await internal.createProjectPrReviewProvider(project.id);
  const second = await internal.createProjectPrReviewProvider(project.id);
  const url = "https://gitlab.com/group/project";
  await expect(first.getSourceRepository(url)).rejects.toThrow("offline");
  await expect(first.getSourceRepository(url)).resolves.toBe("42");
  await expect(second.getSourceRepository(url)).resolves.toBe("42");
  expect(resolve).toHaveBeenCalledTimes(2);
  internal.forgeSourceIdentities.clear();
  await second.getSourceRepository(url);
  expect(resolve).toHaveBeenCalledTimes(3);
});
it("ignores a deleted run when scheduling a completion refresh", () => {
  const harness = createHarness({ getRun: vi.fn(() => { throw new Error("Run not found"); }) });
  tempDirs.push(harness.logDir);
  const internal = internalsOf(harness.controller) as unknown as { syncRunForgeRequestInBackground: (id: string, force: boolean) => void };
  expect(() => internal.syncRunForgeRequestInBackground("deleted", true)).not.toThrow();
});

it("caches monitor settings until the database settings revision changes", () => {
  let revision = 0;
  const harness = createHarness({ getSettingsRevision: () => revision });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  const readSettings = vi.spyOn(harness.db, "getSettings");
  readSettings.mockClear();
  expect(harness.controller.shouldRunProjectForgeBackgroundCheck(project.id)).toBe(true);
  expect(harness.controller.shouldRunProjectForgeBackgroundCheck(project.id)).toBe(true);
  expect(readSettings).toHaveBeenCalledOnce();
  delete harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings];
  revision++;
  expect(harness.controller.shouldRunProjectForgeBackgroundCheck(project.id)).toBe(false);
  expect(readSettings).toHaveBeenCalledTimes(2);
});
it.each([
  { sourceRepository: "acme/repo", resolvedSource: "acme/repo" },
  { sourceRepository: undefined, resolvedSource: "acme/repo" },
  { sourceRepository: "acme/repo", resolvedSource: null },
])("confirms a saved PR when source identity is legacy or inconclusive: %j", async ({ sourceRepository, resolvedSource }) => {
  const request = { provider: "github" as const, number: 7, url: "https://github.com/acme/repo/pull/7", title: "PR", state: "open", sourceBranch: "feature", sourceRepository: "acme/repo", targetBranch: "main", draft: false, author: null, createdAt: null, updatedAt: null };
  const summary = { ...lightweightForgeSummary(request, null, "2020-01-01"), sourceRepository };
  const run = { id: "old-open", projectId: project.id, kind: "standard", workspaceVcs: "git", branchName: "feature", createdAt: "2020-01-01", forgeRequest: summary } as RunRecord;
  const harness = createHarness({
    listRunsForProject: vi.fn(() => [run]), getRun: vi.fn(() => run),
    getRunForgeRequestCache: vi.fn(() => ({ summary, branchName: "feature", headSha: null })), saveRunForgeRequest: vi.fn(),
  });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  harness.secrets.readSecret.mockResolvedValue("token");
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue(resolvedSource);
  const forge = { listRequests: vi.fn(async () => ({ items: [] })), getRequestSummary: vi.fn(async () => ({ ...request, state: "merged" })), getRequestStatus: vi.fn(), getRequestDetails: vi.fn() };
  const internal = internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider>; discoverProjectRunForgeRequests: (id: string) => Promise<void> };
  internal.createProjectPrReviewProvider = vi.fn(async () => forge as unknown as ProjectPrReviewProvider);
  await internal.discoverProjectRunForgeRequests(project.id);
  expect(forge.getRequestSummary).toHaveBeenCalledExactlyOnceWith({ prUrl: request.url });
  expect(forge.getRequestStatus).not.toHaveBeenCalled();
  expect(forge.getRequestDetails).not.toHaveBeenCalled();
  expect(harness.db.saveRunForgeRequest).toHaveBeenCalledWith(run.id, project.id, "feature", null, expect.objectContaining({ state: "merged" }), null);
});

it("stops an in-flight discovery before further reads when the toggle is disabled", async () => {
  const run = { id: "run", projectId: project.id, kind: "standard", workspaceVcs: "git", branchName: "feature" } as RunRecord;
  const harness = createHarness({ listRunsForProject: vi.fn(() => [run]), getRun: vi.fn(() => run), getRunForgeRequestCache: vi.fn(() => null), saveRunForgeRequest: vi.fn() });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  harness.secrets.readSecret.mockResolvedValue("token");
  const gate = deferred<{ items: [] }>();
  const started = deferred<void>();
  const forge = { listRequests: vi.fn(() => { started.resolve(); return gate.promise; }), getSourceRepository: vi.fn(), getRequestSummary: vi.fn(), getRequestStatus: vi.fn(), getRequestDetails: vi.fn() };
  const internal = internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider>; discoverProjectRunForgeRequests: (id: string, includeOlder: boolean) => Promise<void> };
  internal.createProjectPrReviewProvider = vi.fn(async () => forge as unknown as ProjectPrReviewProvider);
  const check = internal.discoverProjectRunForgeRequests(project.id, true);
  await started.promise;
  delete harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings];
  gate.resolve({ items: [] });
  await check;
  expect(forge.getSourceRepository).not.toHaveBeenCalled();
  expect(harness.db.saveRunForgeRequest).not.toHaveBeenCalled();
});

it("gates automatic view and panel checks, obeys the project interval, and always allows manual refresh", async () => {
  vi.useFakeTimers();
  try {
    const run = { id: "view", projectId: project.id, workspaceVcs: "git" } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run), getRunForgeRequestCache: vi.fn(() => null) });
    tempDirs.push(harness.logDir);
    const sync = vi.fn(async () => null);
    const internal = internalsOf(harness.controller) as unknown as { syncRunForgeRequest: typeof sync };
    internal.syncRunForgeRequest = sync;
    await harness.controller.refreshRunForgeRequest(run.id, { automatic: true });
    await harness.controller.getRunForgeRequestDetails(run.id);
    expect(sync).not.toHaveBeenCalled();
    await harness.controller.refreshRunForgeRequest(run.id);
    await harness.controller.getRunForgeRequestDetails(run.id, { refresh: true });
    expect(sync).toHaveBeenCalledTimes(2);
    sync.mockClear();
    harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
    await harness.controller.refreshRunForgeRequest(run.id, { automatic: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await harness.controller.refreshRunForgeRequest(run.id, { automatic: true });
    expect(sync).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledWith(run.id, false, false, undefined, true, false);
    await vi.advanceTimersByTimeAsync(240_000);
    await harness.controller.refreshRunForgeRequest(run.id, { automatic: true });
    expect(sync).toHaveBeenCalledTimes(2);
    delete harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings];
    await vi.advanceTimersByTimeAsync(600_000);
    await harness.controller.refreshRunForgeRequest(run.id, { automatic: true });
    expect(sync).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("checks again when reopening a run inside the polling interval and coalesces in-flight requests", async () => {
  const harness = createHarness({ getRun: vi.fn((id: string) => ({ id, projectId: project.id, workspaceVcs: "git" })), getRunForgeRequestCache: vi.fn(() => null) });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  let release!: () => void;
  const sync = vi.fn(() => new Promise<null>((resolve) => { release = () => resolve(null); }));
  const internal = internalsOf(harness.controller) as unknown as { syncRunForgeRequest: typeof sync };
  internal.syncRunForgeRequest = sync;
  const first = harness.controller.refreshRunForgeRequest("a", { automatic: true, onOpen: true });
  const repeated = harness.controller.refreshRunForgeRequest("a", { automatic: true, onOpen: true });
  expect(sync).toHaveBeenCalledOnce();
  release();
  await Promise.all([first, repeated]);
  sync.mockImplementation(async () => null);
  await harness.controller.refreshRunForgeRequest("b", { automatic: true, onOpen: true });
  await harness.controller.refreshRunForgeRequest("a", { automatic: true, onOpen: true });
  expect(sync).toHaveBeenCalledTimes(3);
  expect(sync).toHaveBeenLastCalledWith("a", false, false, undefined, true, true);
  await harness.controller.refreshRunForgeRequest("a", { automatic: true });
  expect(sync).toHaveBeenCalledTimes(3);
});

it.each([
  { state: "merged", vcs: "git", enabled: true, checks: 0 },
  { state: "closed", vcs: "git", enabled: true, checks: 1 },
  { state: "open", vcs: "git", enabled: false, checks: 0 },
  { state: "open", vcs: "folder", enabled: true, checks: 0 },
])("respects on-open eligibility: $state, $vcs, enabled=$enabled", async ({ state, vcs, enabled, checks }) => {
  const harness = createHarness({ getRun: vi.fn(() => ({ id: "run", projectId: project.id, workspaceVcs: vcs })), getRunForgeRequestCache: vi.fn(() => ({ summary: { state } })) });
  tempDirs.push(harness.logDir);
  if (enabled) harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  const sync = vi.fn(async () => null);
  const internal = internalsOf(harness.controller) as unknown as { syncRunForgeRequest: typeof sync };
  internal.syncRunForgeRequest = sync;
  await harness.controller.refreshRunForgeRequest("run", { automatic: true, onOpen: true });
  expect(sync).toHaveBeenCalledTimes(checks);
});

it("preserves API retry delays when opening a run", async () => {
  const run = { id: "backoff", projectId: project.id, workspaceType: "local", workspaceVcs: "git" } as RunRecord;
  const harness = createHarness({ getRun: vi.fn(() => run), getRunSteps: vi.fn(() => []), getRunForgeRequestCache: vi.fn(() => ({ summary: null, retryAfterAt: new Date(Date.now() + 60_000).toISOString() })) });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  const createProvider = vi.fn();
  const internal = internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: typeof createProvider };
  internal.createProjectPrReviewProvider = createProvider;
  await expect(harness.controller.refreshRunForgeRequest(run.id, { automatic: true, onOpen: true })).resolves.toBeNull();
  expect(createProvider).not.toHaveBeenCalled();
});

it.each([
  ["linked to another request", { linkSource: "auto", summary: { url: "https://github.com/acme/repo/pull/22" } }],
  ["unlinked by the user", { linkSource: "none", summary: null }],
  ["never linked", null],
])("refuses to watch a confirmed request the run is %s", async (_label, cache) => {
  const run = { id: "watch-run", projectId: project.id, kind: "standard", workspaceType: "local", workspaceVcs: "git", worktreePath: project.repoPath, branchName: "feature" } as RunRecord;
  const harness = createHarness({ getRun: vi.fn(() => run), getRunForgeRequestCache: vi.fn(() => cache), savePrWatch: vi.fn() });
  tempDirs.push(harness.logDir);
  const createProvider = vi.fn();
  (internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: typeof createProvider }).createProjectPrReviewProvider = createProvider;
  await expect(harness.controller.startPrWatch(run.id, { prUrl: "https://github.com/acme/repo/pull/21" })).rejects.toThrow("no longer linked");
  // Nothing was read, so the confirmed request was not forced back into the link.
  expect(createProvider).not.toHaveBeenCalled();
});

const watchHost = (harness: ReturnType<typeof createHarness>) =>
  (internalsOf(harness.controller) as unknown as { getPrWatchService: () => { host: PrWatchHost } }).getPrWatchService().host;

it("cannot tell whether a reply was posted while the request's comments failed to load", async () => {
  const run = { id: "watch-run", projectId: project.id } as RunRecord;
  const harness = createHarness({ getRun: vi.fn(() => run) });
  tempDirs.push(harness.logDir);
  const details = { activity: [], reviewThreads: [], warnings: ["Review threads could not be loaded."] };
  const getRequestDetails = vi.fn(async () => details);
  (internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider> })
    .createProjectPrReviewProvider = vi.fn(async () => ({ getRequestDetails }) as unknown as ProjectPrReviewProvider);
  const prUrl = "https://github.com/acme/repo/pull/21";
  await expect(watchHost(harness).hasPostedReply(run, prUrl, "Already renamed.")).rejects.toThrow("could not be read in full");
  details.warnings = [];
  await expect(watchHost(harness).hasPostedReply(run, prUrl, "Already renamed.")).resolves.toBe(false);
});

it("recognizes a posted reply by its delivery marker, not by text another thread shares", async () => {
  const run = { id: "watch-run", projectId: project.id } as RunRecord;
  const harness = createHarness({ getRun: vi.fn(() => run) });
  tempDirs.push(harness.logDir);
  const marker = prWatchDeliveryMarker("delivery-b");
  const comment = (body: string) => ({ id: body, providerCommentId: null, body, author: null, createdAt: null, updatedAt: null, url: null });
  const details = { activity: [], warnings: [], reviewThreads: [{ comments: [comment("This is intentional.\n<!-- buildwarden:pr-watch-delivery delivery-a -->")] }] };
  (internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider> })
    .createProjectPrReviewProvider = vi.fn(async () => ({ getRequestDetails: vi.fn(async () => details) }) as unknown as ProjectPrReviewProvider);
  const prUrl = "https://github.com/acme/repo/pull/21";
  await expect(watchHost(harness).hasPostedReply(run, prUrl, marker)).resolves.toBe(false);
  details.reviewThreads.push({ comments: [comment(`This is intentional.\r\n${marker}`)] });
  await expect(watchHost(harness).hasPostedReply(run, prUrl, marker)).resolves.toBe(true);
});

const watchStep = (eventType: string, content: string, metadata: Record<string, unknown> = {}, createdAt = "2026-11-21T10:00:00.000Z") =>
  ({ eventType, content, metadataJson: JSON.stringify(metadata), createdAt });

it("reads a wake's answer only from its own turn", () => {
  const earlierReport = "```pr-watch-report\n[{\"item\":\"C1\",\"verdict\":\"incorrect\",\"reply\":\"Old.\"}]\n```";
  const steps = [
    watchStep("log", "Earlier wake", { source: "user", prWatchWake: { wakeId: "wake-1" } }, "2026-11-21T09:00:00.000Z"),
    watchStep("output", earlierReport, {}, "2026-11-21T09:05:00.000Z"),
    watchStep("log", "This wake", { source: "user", prWatchWake: { wakeId: "wake-2" } }, "2026-11-21T10:00:00.000Z"),
    watchStep("status", "Run completed", {}, "2026-11-21T10:04:00.000Z"),
  ];
  const run = { status: "completed" as const, errorMessage: null, summary: earlierReport, finishedAt: "2026-11-21T10:04:00.000Z" };
  // The wake produced no answer, so neither the earlier turn's report nor the run summary may stand in for it.
  expect(readPrWatchTurnResult(run, steps, "wake-2")).toEqual({ status: "completed", answer: "", errorMessage: null });
  expect(readPrWatchTurnResult(run, [...steps, watchStep("output", "Fixed.")], "wake-2").answer).toBe("Fixed.");
  expect(readPrWatchTurnResult(run, steps, "wake-3").status).toBe("not-started");
});

it("does not finish a pending wake with a follow-up that ran after a restart", async () => {
  const run = { id: "watch-run", projectId: project.id, kind: "standard", status: "completed", workspaceType: "local", workspaceVcs: "git",
    worktreePath: project.repoPath, branchName: "feature", finishedAt: "2026-11-21T10:10:00.000Z", errorMessage: null } as RunRecord;
  // The wake's prompt was saved before the exit; after the restart the user sent a follow-up, which finished.
  const steps = [
    { id: "s1", runId: run.id, title: "Follow-up command", eventType: "log", content: "[PR watch] …", createdAt: "2026-11-21T10:00:00.000Z",
      metadataJson: JSON.stringify({ source: "user", commandType: "follow-up", prWatchWake: { wakeId: "wake-1" } }) },
    { id: "s2", runId: run.id, title: "Follow-up command", eventType: "log", content: "Rename the file", createdAt: "2026-11-21T10:05:00.000Z",
      metadataJson: JSON.stringify({ source: "user", commandType: "follow-up" }) },
    { id: "s3", runId: run.id, title: "Answer", eventType: "output", content: "Renamed it.", createdAt: "2026-11-21T10:09:00.000Z", metadataJson: "{}" },
  ];
  const watch: PrWatchRecord = {
    runId: run.id, projectId: project.id, prUrl: "https://github.com/acme/repo/pull/21", prNumber: 21, provider: "github", status: "working",
    options: { checks: true, feedback: true, conflicts: true }, message: null, endReason: null, wakeCount: 1, attemptsOnHead: 1, attemptHeadSha: "abc",
    lastCheckedAt: null, lastWakeAt: null, lastResult: null, attention: null, createdAt: "2026-11-21T09:00:00.000Z", updatedAt: "2026-11-21T09:00:00.000Z",
    pending: { id: "wake-1", triggers: ["checks"], headSha: "abc", handledKeys: ["checks:21:abc"], feedback: [], repairRequested: false, startedAt: "2026-11-21T10:00:00.000Z" },
  };
  const savePrWatch = vi.fn();
  const addPrWatchKeys = vi.fn();
  const harness = createHarness({
    getRun: vi.fn(() => run), getRunSteps: vi.fn(() => steps), getPrWatch: vi.fn(() => watch), savePrWatch, addPrWatchKeys,
    getRunForgeRequestCache: vi.fn(() => null),
  });
  tempDirs.push(harness.logDir);
  const push = vi.spyOn(internalsOf<AppController>(harness.controller), "publishRunBranch");
  await (internalsOf(harness.controller) as unknown as { handlePrWatchRunTerminal: (runId: string) => Promise<void> }).handlePrWatchRunTerminal(run.id);
  expect(savePrWatch).toHaveBeenLastCalledWith(expect.objectContaining({ status: "paused", message: expect.stringContaining("never started") }));
  expect(addPrWatchKeys).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
});

it("does not finish a pending wake with a checkpoint recovery that ran after a restart", async () => {
  const run = { id: "watch-run", projectId: project.id, kind: "standard", status: "completed", workspaceType: "local", workspaceVcs: "git",
    worktreePath: project.repoPath, branchName: "feature", finishedAt: "2026-11-21T10:10:00.000Z", errorMessage: null } as RunRecord;
  // The app exited after saving the wake's prompt but before the previous turn's checkpoint was cleared.
  // Startup marked the run interrupted, and recovering it resumed that checkpoint, which finished.
  const steps = [
    { id: "s1", runId: run.id, title: "Follow-up command", eventType: "log", content: "[PR watch] …", createdAt: "2026-11-21T10:00:00.000Z",
      metadataJson: JSON.stringify({ source: "user", commandType: "follow-up", prWatchWake: { wakeId: "wake-1" } }) },
    { id: "s2", runId: run.id, title: "Session interrupted", eventType: "status", content: "Interrupted.", createdAt: "2026-11-21T10:02:00.000Z",
      metadataJson: JSON.stringify({ sessionInterrupted: true, canRecoverInterruptedSession: true, recoveryKind: "checkpoint" }) },
    { id: "s3", runId: run.id, title: "Recovery confirmed", eventType: "status", content: "Restarted from the last completed tool round.", createdAt: "2026-11-21T10:03:00.000Z",
      metadataJson: JSON.stringify({ resumedFromCheckpoint: true, recoveredInterruptedSession: true, round: 4 }) },
    { id: "s4", runId: run.id, title: "Answer", eventType: "output", content: "Finished the earlier task.", createdAt: "2026-11-21T10:09:00.000Z", metadataJson: "{}" },
  ];
  const watch: PrWatchRecord = {
    runId: run.id, projectId: project.id, prUrl: "https://github.com/acme/repo/pull/21", prNumber: 21, provider: "github", status: "working",
    options: { checks: true, feedback: true, conflicts: true }, message: null, endReason: null, wakeCount: 1, attemptsOnHead: 1, attemptHeadSha: "abc",
    lastCheckedAt: null, lastWakeAt: null, lastResult: null, attention: null, createdAt: "2026-11-21T09:00:00.000Z", updatedAt: "2026-11-21T09:00:00.000Z",
    pending: { id: "wake-1", triggers: ["checks"], headSha: "abc", handledKeys: ["checks:21:abc"], feedback: [], repairRequested: false, startedAt: "2026-11-21T10:00:00.000Z" },
  };
  const savePrWatch = vi.fn();
  const addPrWatchKeys = vi.fn();
  const harness = createHarness({
    getRun: vi.fn(() => run), getRunSteps: vi.fn(() => steps), getPrWatch: vi.fn(() => watch), savePrWatch, addPrWatchKeys,
    getRunForgeRequestCache: vi.fn(() => null),
  });
  tempDirs.push(harness.logDir);
  const push = vi.spyOn(internalsOf<AppController>(harness.controller), "publishRunBranch");
  await (internalsOf(harness.controller) as unknown as { handlePrWatchRunTerminal: (runId: string) => Promise<void> }).handlePrWatchRunTerminal(run.id);
  expect(savePrWatch).toHaveBeenLastCalledWith(expect.objectContaining({ status: "paused", message: expect.stringContaining("app restarted") }));
  expect(addPrWatchKeys).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
});

it("does not take the previous turn's result for a wake whose turn never started", () => {
  // The app exited after saving the wake's prompt step but before the run left its previous state.
  const steps = [
    watchStep("log", "Fix it", { source: "user" }, "2026-11-21T09:00:00.000Z"),
    watchStep("output", "Done.", {}, "2026-11-21T09:05:00.000Z"),
    watchStep("log", "This wake", { source: "user", prWatchWake: { wakeId: "wake-2" } }, "2026-11-21T10:00:00.000Z"),
  ];
  const previous = { status: "completed" as const, errorMessage: null, finishedAt: "2026-11-21T09:05:00.000Z" };
  expect(readPrWatchTurnResult(previous, steps, "wake-2").status).toBe("not-started");
  // A turn interrupted mid-way is failed by startup recovery, which is a finish after the prompt.
  expect(readPrWatchTurnResult({ status: "failed", errorMessage: "Interrupted.", finishedAt: "2026-11-21T10:01:00.000Z" }, steps, "wake-2"))
    .toMatchObject({ status: "failed", errorMessage: "Interrupted." });
});

it.each([
  ["keeps", { status: "watching" }, false],
  ["keeps a paused watch's", { status: "paused" }, false],
  ["releases an ended watch's", { status: "ended" }, true],
  ["releases an unwatched", null, true],
])("%s branch when the user leaves the run", async (_label, watch, released) => {
  const run = { id: "watched", projectId: project.id, status: "completed", workspaceType: "worktree", workspaceVcs: "git", worktreePath: join(tmpdir(), "missing-watch-worktree"), branchName: "feature" } as RunRecord;
  const harness = createHarness({ getRun: vi.fn(() => run), getPrWatch: vi.fn(() => watch) });
  tempDirs.push(harness.logDir);
  const internal = internalsOf(harness.controller) as unknown as { updateWorktreeStatus: (run: RunRecord, status: string) => void };
  const updateWorktreeStatus = vi.spyOn(internal, "updateWorktreeStatus").mockImplementation(() => undefined);
  await harness.controller.releaseRun(run.id);
  expect(updateWorktreeStatus.mock.calls.some(([, status]) => status === "released")).toBe(released);
});

it("offers open GitLab merge requests as watch candidates", async () => {
  const run = { id: "gitlab-run", projectId: project.id, status: "completed", workspaceType: "local", workspaceVcs: "git", worktreePath: tmpdir(), branchName: "feature" } as RunRecord;
  const request = (number: number, state: string) => ({
    provider: "gitlab" as const, number, title: `MR ${String(number)}`, url: `https://gitlab.com/acme/repo/-/merge_requests/${String(number)}`, state,
    draft: false, author: null, sourceBranch: "feature", sourceRepository: "acme/repo", targetBranch: "main", createdAt: null, updatedAt: null,
  });
  const harness = createHarness({ getRun: vi.fn(() => run), getRunForgeRequestCache: vi.fn(() => null) });
  tempDirs.push(harness.logDir);
  vi.spyOn(GitService.prototype, "getCurrentBranch").mockResolvedValue("feature");
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
  const forge = { listRequests: vi.fn(async () => ({ items: [request(3, "opened"), request(4, "closed")] })) };
  (internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider> })
    .createProjectPrReviewProvider = vi.fn(async () => forge as unknown as ProjectPrReviewProvider);
  const result = await harness.controller.getRunPrWatchCandidates(run.id);
  expect(result.candidates.map((candidate) => [candidate.request.number, candidate.watchable])).toEqual([[3, true], [4, false]]);
});

it.each([
  ["refuses", "fork/repo", false],
  ["accepts", "acme/repo", true],
])("%s to start watching a request from %s", async (_label, sourceRepository, ok) => {
  const run = { id: "fork-run", projectId: project.id, status: "completed", workspaceType: "local", workspaceVcs: "git", worktreePath: tmpdir(), branchName: "feature" } as RunRecord;
  const harness = createHarness({ getRun: vi.fn(() => run) });
  tempDirs.push(harness.logDir);
  vi.spyOn(GitService.prototype, "getCurrentBranch").mockResolvedValue("feature");
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
  const internal = internalsOf(harness.controller) as unknown as {
    createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider>;
    checkPrWatchWorkspace: (run: RunRecord, summary: { provider: "github"; sourceBranch: string; sourceRepository: string; headSha: null }, mode: "start") => Promise<{ ok: boolean; message?: string }>;
  };
  internal.createProjectPrReviewProvider = vi.fn(async () => ({}) as ProjectPrReviewProvider);
  const result = await internal.checkPrWatchWorkspace(run, { provider: "github", sourceBranch: "feature", sourceRepository, headSha: null }, "start");
  expect(result.ok).toBe(ok);
  if (!ok) expect(result.message).toContain("another repository (fork/repo)");
});

it("checks a released worktree's branch out again before a watch wakes on it", async () => {
  const root = mkdtempSync(join(tmpdir(), "buildwarden-watch-release-"));
  tempDirs.push(root);
  const repo = join(root, "repo");
  const worktree = join(root, "worktree");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.test");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgSign", "false");
  writeFileSync(join(repo, "file.txt"), "base\n");
  git(repo, "add", "file.txt");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
  git(worktree, "checkout", "-q", "--detach");
  const run = { id: "watched", projectId: project.id, status: "completed", workspaceType: "worktree", workspaceVcs: "git", worktreePath: worktree, branchName: "feature" } as RunRecord;
  const harness = createHarness({ getRun: vi.fn(() => run), getProject: vi.fn(() => ({ ...project, repoPath: repo })) });
  tempDirs.push(harness.logDir);
  const internal = internalsOf(harness.controller) as unknown as {
    updateWorktreeStatus: (run: RunRecord, status: string) => void;
    checkPrWatchWorkspace: (run: RunRecord, summary: { provider: "github"; sourceBranch: string; headSha: string | null }, mode: "start" | "wake") => Promise<{ ok: boolean }>;
  };
  vi.spyOn(internal, "updateWorktreeStatus").mockImplementation(() => undefined);
  await expect(internal.checkPrWatchWorkspace(run, { provider: "github", sourceBranch: "feature", headSha: null }, "wake")).resolves.toEqual({ ok: true });
  expect(git(worktree, "branch", "--show-current")).toBe("feature");
});

it("bypasses negative probes and cached request lists when opening a run", async () => {
  const request = { provider: "github" as const, number: 21, url: "https://github.com/acme/repo/pull/21", title: "New PR", state: "open", sourceBranch: "feature", sourceRepository: "acme/repo", targetBranch: "main", draft: false, author: null, createdAt: null, updatedAt: null };
  const run = { id: "new-pr", projectId: project.id, workspaceType: "local", workspaceVcs: "git", worktreePath: project.repoPath, branchName: "feature" } as RunRecord;
  const harness = createHarness({
    getRun: vi.fn(() => run), getRunSteps: vi.fn(() => []),
    getRunForgeRequestCache: vi.fn(() => ({ summary: null, branchName: "feature", headSha: "head", negativeCacheUntil: new Date(Date.now() + 60_000).toISOString() })),
    saveRunForgeRequest: vi.fn(), saveRunForgeSyncError: vi.fn(() => null),
  });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  vi.spyOn(GitService.prototype, "getBranchCommitSha").mockResolvedValue("head");
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
  const forge = {
    listRequests: vi.fn(async () => ({ items: [request] })),
    getRequestStatus: vi.fn(async () => ({ state: "open", draft: false, checks: [], headSha: "head", mergeability: "mergeable", reviewDecision: "none", unresolvedThreadCount: 0, supportedActions: [], supportedMergeMethods: [] })),
    getRequestDetails: vi.fn(async () => ({ request, activity: [], commits: [], files: [], reviewThreads: [], warnings: [] })),
  };
  const internal = internalsOf(harness.controller) as unknown as {
    createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider>;
    projectForgeRequestListCache: Map<string, { expiresAt: number; result: { items: unknown[] } }>;
  };
  internal.createProjectPrReviewProvider = vi.fn(async () => forge as unknown as ProjectPrReviewProvider);
  internal.projectForgeRequestListCache.set(`${project.id}:all`, { expiresAt: Date.now() + 60_000, result: { items: [] } });
  await expect(harness.controller.refreshRunForgeRequest(run.id, { automatic: true })).resolves.toBeNull();
  expect(forge.listRequests).not.toHaveBeenCalled();
  await expect(harness.controller.refreshRunForgeRequest(run.id, { automatic: true, onOpen: true })).resolves.toMatchObject({ number: 21, readiness: "ready" });
  expect(forge.listRequests).toHaveBeenCalledExactlyOnceWith({ state: "all", sourceBranch: "feature", sourceRepository: "acme/repo" });
});

it.each(["acme/repo", null])("preserves saved links during on-open and manual checks with resolved source %s", async (resolvedSource) => {
  const request = { provider: "github" as const, number: 21, url: "https://github.com/acme/repo/pull/21", title: "PR", state: "open", sourceBranch: "feature", sourceRepository: "acme/repo", targetBranch: "main", draft: false, author: null, createdAt: null, updatedAt: null };
  const recentlySyncedAt = new Date(Date.now() - 30_000).toISOString();
  const summary = { ...lightweightForgeSummary(request, null, recentlySyncedAt), statusLastSyncedAt: recentlySyncedAt };
  const run = { id: "startup-view", projectId: project.id, workspaceVcs: "git", workspaceType: "local", worktreePath: project.repoPath, branchName: "feature" } as RunRecord;
  const harness = createHarness({
    getRun: vi.fn(() => run), getRunSteps: vi.fn(() => []),
    getRunForgeRequestCache: vi.fn(() => ({ summary, branchName: "feature", headSha: "head", details: { request, checks: [] } })),
    saveRunForgeRequest: vi.fn(), saveRunForgeSyncError: vi.fn(() => null),
  });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  vi.spyOn(GitService.prototype, "getBranchCommitSha").mockResolvedValue("head");
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
  const forge = {
    getRequestSummary: vi.fn(async () => request),
    getRequestStatus: vi.fn(async () => ({ state: "open", draft: true, mergeability: "mergeable", reviewDecision: "none", headSha: "head", checks: [], unresolvedThreadCount: 0, supportedActions: ["refresh", "open", "mark-ready"], supportedMergeMethods: [] })),
    getRequestDetails: vi.fn(),
  };
  const internal = internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider> };
  internal.createProjectPrReviewProvider = vi.fn(async () => forge as unknown as ProjectPrReviewProvider);
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue(resolvedSource);
  await expect(harness.controller.refreshRunForgeRequest(run.id, { automatic: true, onOpen: true })).resolves.toMatchObject({ draft: true });
  await harness.controller.refreshRunForgeRequest(run.id, { automatic: true });
  expect(forge.getRequestStatus).toHaveBeenCalledOnce();
  expect(forge.getRequestDetails).not.toHaveBeenCalled();
  await expect(harness.controller.refreshRunForgeRequest(run.id)).resolves.toMatchObject({ number: 21, draft: true });
  expect(forge.getRequestSummary).toHaveBeenCalledTimes(resolvedSource === null ? 2 : 0);
  expect(harness.db.saveRunForgeSyncError).not.toHaveBeenCalled();
});

it("does not discover requests at startup when the project toggle is off", async () => {
  const harness = createHarness();
  tempDirs.push(harness.logDir);
  const internal = internalsOf(harness.controller) as unknown as { discoverProjectRunForgeRequests: (projectId: string, includeOlder: boolean) => Promise<void> };
  await internal.discoverProjectRunForgeRequests(project.id, true);
  expect(harness.secrets.readSecret).not.toHaveBeenCalled();
});

it("clears discovery retry delays and queues a project refresh after saving its token", async () => {
  const clearProjectRunForgeRetryDelays = vi.fn();
  const harness = createHarness({ clearProjectRunForgeRetryDelays });
  tempDirs.push(harness.logDir);
  const refresh = vi.fn();
  const internal = internalsOf(harness.controller) as unknown as {
    resolveProjectPrReviewRemoteContext: () => Promise<object>;
    runForgeDiscovery: { refresh: typeof refresh };
    projectForgeDiscoveryRetryAt: Map<string, number>;
  };
  internal.resolveProjectPrReviewRemoteContext = vi.fn(async () => ({ provider: "github", webBaseUrl: "https://github.com/acme/repo", repoLabel: "acme/repo" }));
  internal.runForgeDiscovery = { refresh };
  internal.projectForgeDiscoveryRetryAt.set(project.id, Date.now() + 120_000);
  await harness.controller.saveProjectForgeAuthToken(project.id, "new-token");
  expect(clearProjectRunForgeRetryDelays).toHaveBeenCalledWith(project.id);
  expect(internal.projectForgeDiscoveryRetryAt.has(project.id)).toBe(false);
  expect(refresh).toHaveBeenCalledWith(project.id, true);
});

it("does not associate another fork's identically named branch or head commit", async () => {
  const harness = createHarness();
  tempDirs.push(harness.logDir);
  const request = {
    provider: "github", number: 1, title: "Other fork", url: "https://github.com/acme/repo/pull/1",
    state: "open", sourceBranch: "feature", sourceRepository: "other/repo", targetBranch: "main",
  };
  const getRequestStatus = vi.fn(async () => ({ headSha: "same-head" }));
  const forge = { listRequests: vi.fn(async () => ({ items: [request] })), getRequestStatus } as unknown as ProjectPrReviewProvider;
  const internal = internalsOf(harness.controller) as unknown as {
    selectRunForgeRequest: (...args: unknown[]) => Promise<{ selected: unknown }>;
  };
  const result = await internal.selectRunForgeRequest(
    { projectId: project.id }, project, forge, "feature", "same-head", null, undefined, false, "my/repo",
  );
  expect(result.selected).toBeNull();
  expect(getRequestStatus).not.toHaveBeenCalled();
});

it("persists failed manual discovery without starting background timers", async () => {
  vi.useFakeTimers();
  try {
    const run = { id: "initial-failure", projectId: project.id, workspaceVcs: "git", workspaceType: "local", worktreePath: project.repoPath, branchName: "feature" } as RunRecord;
    const harness = createHarness({
      getRun: vi.fn(() => run), getRunSteps: vi.fn(() => []), getRunForgeRequestCache: vi.fn(() => null), saveRunForgeSyncError: vi.fn(() => null),
    });
    tempDirs.push(harness.logDir);
    vi.spyOn(GitService.prototype, "getBranchCommitSha").mockResolvedValue("head");
    const internal = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider>;
    };
    internal.createProjectPrReviewProvider = vi.fn(async () => { throw new Error("Offline"); });
    await expect(harness.controller.refreshRunForgeRequest(run.id)).resolves.toBeNull();
    expect(harness.db.saveRunForgeSyncError).toHaveBeenCalledWith(run.id, "Offline", expect.any(String), { branchName: "feature", headSha: "head" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(internal.createProjectPrReviewProvider).toHaveBeenCalledTimes(1);
    await harness.controller.stopRunForgeDiscovery();
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes startup readiness once per matching PR across unopened runs without fetching full details", async () => {
  const request = {
    provider: "github" as const, number: 42, title: "Open PR", url: "https://github.com/acme/repo/pull/42",
    state: "open" as const, sourceBranch: "feature", sourceRepository: "acme/repo", targetBranch: "main",
    draft: false, author: null, createdAt: null, updatedAt: null,
  };
  const runs = Array.from({ length: 80 }, (_, index) => ({ id: `run-${String(index)}`, projectId: project.id, workspaceVcs: "git", workspaceType: "local", worktreePath: project.repoPath, branchName: index < 2 ? "feature" : `unlinked-${String(index)}`, kind: "standard" } as RunRecord));
  const harness = createHarness({
    getRun: vi.fn((id: string) => runs.find((run) => run.id === id)),
    listRunsForProject: vi.fn(() => runs), getRunSteps: vi.fn(() => []),
    getRunForgeRequestCache: vi.fn(() => ({ summary: null, branchName: "feature", headSha: "head", negativeCacheUntil: new Date(Date.now() + 900_000).toISOString(), retryAfterAt: null })),
    saveRunForgeRequest: vi.fn(), saveRunForgeSyncError: vi.fn(() => null),
  });
  tempDirs.push(harness.logDir);
  harness.secrets.readSecret.mockResolvedValue("token");
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  vi.spyOn(GitService.prototype, "getBranchCommitSha").mockResolvedValue("head");
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockImplementation((_git, _path, _branch, forge) => forge.getSourceRepository("https://github.com/acme/repo"));
  const forge = {
    getSourceRepository: vi.fn(async () => "acme/repo"),
    listRequests: vi.fn(async () => ({ items: [request] })),
    getRequestStatus: vi.fn(async () => ({ state: "open", draft: false, checks: [], headSha: "head", mergeability: "mergeable", reviewDecision: "none", unresolvedThreadCount: 0, supportedActions: [], supportedMergeMethods: [] })),
    getRequestDetails: vi.fn(async () => ({ request, activity: [], commits: [], files: [], reviewThreads: [], warnings: [] })),
  };
  const internal = internalsOf(harness.controller) as unknown as {
    createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider>;
  };
  internal.createProjectPrReviewProvider = vi.fn(async () => forge as unknown as ProjectPrReviewProvider);
  harness.controller.startRunForgeDiscovery();
  try {
    await vi.waitFor(() => expect(harness.db.saveRunForgeRequest).toHaveBeenCalledTimes(2));
  } finally {
    await harness.controller.stopRunForgeDiscovery();
  }
  expect(forge.listRequests).toHaveBeenCalledExactlyOnceWith({ state: "open" });
  expect(forge.getRequestStatus).toHaveBeenCalledExactlyOnceWith({ prUrl: request.url });
  expect(forge.getRequestDetails).not.toHaveBeenCalled();
  expect(harness.db.saveRunForgeRequest).toHaveBeenCalledTimes(2);
  expect(harness.db.saveRunForgeRequest).toHaveBeenCalledWith(expect.any(String), project.id, "feature", "head", expect.objectContaining({ readiness: "ready", statusLastSyncedAt: expect.any(String) }), null, expect.any(Object));
});

it.each([
  { cachedDraft: false, currentDraft: true, cachedReadiness: "ready", expectedReadiness: "pending" },
  { cachedDraft: true, currentDraft: false, cachedReadiness: "pending", expectedReadiness: "ready" },
  { cachedDraft: false, currentDraft: false, cachedReadiness: "unavailable", expectedReadiness: "ready" },
  { cachedDraft: false, currentDraft: false, cachedReadiness: "ready", expectedReadiness: "blocked" },
] as const)("updates unopened sidebar status at startup: $cachedReadiness → $expectedReadiness", async ({ cachedDraft, currentDraft, cachedReadiness, expectedReadiness }) => {
  const request = { provider: "github" as const, number: 21, url: "https://github.com/acme/repo/pull/21", title: "PR", state: "open", sourceBranch: "feature", sourceRepository: "acme/repo", targetBranch: "main", draft: currentDraft, author: null, createdAt: null, updatedAt: null };
  const summary = { ...lightweightForgeSummary(request, null, new Date().toISOString()), draft: cachedDraft, readiness: cachedReadiness };
  const run = { id: "unopened", projectId: project.id, kind: "standard", workspaceVcs: "git", branchName: "feature", forgeRequest: summary } as RunRecord;
  const cachedDetails = { summary, request: { ...request, draft: cachedDraft }, checks: [] };
  const harness = createHarness({
    listRunsForProject: vi.fn(() => [run]), getRun: vi.fn(() => run),
    getRunForgeRequestCache: vi.fn(() => ({ summary, branchName: "feature", headSha: "old-head", details: cachedDetails })),
    saveRunForgeRequest: vi.fn(), saveRunForgeSyncError: vi.fn(() => null),
  });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  harness.secrets.readSecret.mockResolvedValue("token");
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
  const check = { id: "ci", name: "CI", status: expectedReadiness === "blocked" ? "failure" : "success" };
  const forge = {
    listRequests: vi.fn(async () => ({ items: [request] })),
    getRequestStatus: vi.fn(async () => ({ state: "open", draft: currentDraft, checks: [check], headSha: "new-head", mergeability: "mergeable", reviewDecision: "none", unresolvedThreadCount: 0, supportedActions: ["refresh", "open", currentDraft ? "mark-ready" : "mark-draft"], supportedMergeMethods: [] })),
    getRequestDetails: vi.fn(),
  };
  const internal = internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider> };
  internal.createProjectPrReviewProvider = vi.fn(async () => forge as unknown as ProjectPrReviewProvider);
  const onForge = vi.fn();
  const unsubscribe = harness.events.subscribe("forge", onForge);
  harness.controller.startRunForgeDiscovery();
  try {
    await vi.waitFor(() => expect(onForge).toHaveBeenCalledWith(expect.objectContaining({ runId: run.id, forgeRequest: expect.objectContaining({ draft: currentDraft, readiness: expectedReadiness, statusLastSyncedAt: expect.any(String) }) })));
  } finally {
    await harness.controller.stopRunForgeDiscovery();
    unsubscribe();
  }
  expect(forge.getRequestStatus).toHaveBeenCalledExactlyOnceWith({ prUrl: request.url });
  expect(forge.getRequestDetails).not.toHaveBeenCalled();
  expect(harness.db.saveRunForgeRequest).toHaveBeenCalledWith(run.id, project.id, "feature", "new-head", expect.objectContaining({ readiness: expectedReadiness }), expect.objectContaining({ summary: expect.objectContaining({ readiness: expectedReadiness }), request: expect.objectContaining({ draft: currentDraft }), checks: [check] }), expect.any(Object));
});

it("does not publish or persist a background status result after checks are disabled", async () => {
  const request = { provider: "github" as const, number: 21, url: "https://github.com/acme/repo/pull/21", title: "PR", state: "open", sourceBranch: "feature", sourceRepository: "acme/repo", targetBranch: "main", draft: false, author: null, createdAt: null, updatedAt: null };
  const run = { id: "unopened", projectId: project.id, kind: "standard", workspaceVcs: "git", branchName: "feature" } as RunRecord;
  const harness = createHarness({
    listRunsForProject: vi.fn(() => [run]), getRun: vi.fn(() => run), getRunForgeRequestCache: vi.fn(() => null),
    saveRunForgeRequest: vi.fn(), saveRunForgeSyncError: vi.fn(),
  });
  tempDirs.push(harness.logDir);
  harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings] = JSON.stringify({ [project.id]: { intervalMinutes: 5 } });
  harness.secrets.readSecret.mockResolvedValue("token");
  vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
  const forge = {
    listRequests: vi.fn(async () => ({ items: [request] })),
    getRequestStatus: vi.fn(async () => {
      delete harness.settings[APP_SETTING_KEYS.projectForgePrMonitorSettings];
      return { state: "open", draft: false, checks: [], headSha: "head", mergeability: "mergeable", reviewDecision: "none", unresolvedThreadCount: 0, supportedActions: [], supportedMergeMethods: [] };
    }),
  };
  const internal = internalsOf(harness.controller) as unknown as { createProjectPrReviewProvider: () => Promise<ProjectPrReviewProvider>; discoverProjectRunForgeRequests: (id: string, includeOlder: boolean) => Promise<void> };
  internal.createProjectPrReviewProvider = vi.fn(async () => forge as unknown as ProjectPrReviewProvider);
  const onForge = vi.fn();
  const unsubscribe = harness.events.subscribe("forge", onForge);
  try {
    await internal.discoverProjectRunForgeRequests(project.id, true);
  } finally { unsubscribe(); }
  expect(forge.getRequestStatus).toHaveBeenCalledOnce();
  expect(harness.db.saveRunForgeRequest).not.toHaveBeenCalled();
  expect(harness.db.saveRunForgeSyncError).not.toHaveBeenCalled();
  expect(onForge).not.toHaveBeenCalled();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("project insights after Graphs removal", () => {
  it.each(["architecture-graph", "dependency-gravity"])("rejects retired %s requests before reading project data", async (kind) => {
    const { controller, db, logDir } = createHarness();
    tempDirs.push(logDir);

    await expect(controller.generateProjectInsight({ projectId: project.id, kind } as GenerateProjectInsightInput))
      .rejects.toThrow("Unsupported project insight kind");
    expect(db.getProject).not.toHaveBeenCalled();
  });

  it("keeps dependency and history evidence available to AI insights", () => {
    const summary = buildDependencySummaryText({
      modules: [
        { source: "src/app.ts", dependencies: [{ resolved: "src/shared.ts" }, { resolved: null }] },
        { source: "src/worker.ts", dependencies: [{ resolved: "src/shared.ts" }] },
        { source: "src/shared.ts", dependencies: [] },
      ],
    }, [
      { sha: "abc123", author: "Alex", date: "2026-10-01", title: "Update shared logic", files: ["src/shared.ts"] },
    ]);

    expect(summary).toBe([
      "Total modules: 3",
      "Total edges: 2",
      "Average inbound references: 0.7",
      "Top dependency gravity:",
      "- src/shared.ts (gravity 7, inbound 2, outbound 0)",
      "- src/app.ts (gravity 1, inbound 0, outbound 1)",
      "- src/worker.ts (gravity 1, inbound 0, outbound 1)",
      "Recent hotspots:",
      "- src/shared.ts (1 recent commits, owner Alex)",
    ].join("\n"));
    expect(buildDependencySummaryText({ modules: [] }, [])).toContain("Average inbound references: 0");
  });
});

it("notifies connected clients only after run organization is saved", async () => {
  const organization = { sections: [{ id: "work", name: "Current", position: 0 }], runs: [] };
  const createRunSection = vi.fn(() => organization);
  const updateRunOrganization = vi.fn(() => organization);
  const harness = createHarness({ createRunSection, updateRunOrganization });
  tempDirs.push(harness.logDir);
  const changed = vi.fn();
  harness.events.subscribe("runOrganization", changed);
  await expect(harness.controller.createRunSection("Current")).resolves.toEqual(organization);
  await expect(harness.controller.updateRunOrganization("run-1", { sectionId: "work" })).resolves.toEqual(organization);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenLastCalledWith({ changedAt: expect.any(String) });
  updateRunOrganization.mockImplementation(() => { throw new Error("Save failed"); });
  await expect(harness.controller.updateRunOrganization("run-1", { sectionId: null })).rejects.toThrow("Save failed");
  expect(changed).toHaveBeenCalledTimes(2);
});

it("keeps original image references in model history and excludes image-view display events", () => {
  const source = "1. **Saved versions** [Screenshot](work/versions.png)";
  const display = "1. **Saved versions** ![Screenshot](data:image/png;base64,iVBORw0KGgo=)";
  expect(buildPriorRunMessagesFromSteps([
    { eventType: "output", title: "Viewed image", content: "![Viewed image](data:image/png;base64,iVBORw0KGgo=)", metadataJson: '{"assistantKind":"image"}' },
    { eventType: "output", title: "Agent output", content: display, metadataJson: JSON.stringify({ responseSourceText: source }) },
    { eventType: "output", title: "Final summary", content: source, metadataJson: '{"assistantKind":"final-summary"}' },
  ])).toEqual([{ role: "assistant", content: source }]);
});

it("hydrates screenshot links when reopening and paging an existing agent run", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0WQAAAAASUVORK5CYII=", "base64");
  const step = { id: "saved-answer", eventType: "output", title: "Agent output", content: "[Screenshot](versions.png)", metadataJson: "{}", createdAt: "2026-01-01T00:00:00.000Z" };
  const history = { steps: [step], page: { hasEarlier: false } };
  const harness = createHarness({
    getRun: vi.fn(() => ({ id: "run-images", projectId: project.id, modelId: model.id, workspaceType: "local", worktreePath: harness.logDir })),
    getInitialRunHistory: vi.fn(() => history),
    getRunSteps: vi.fn(() => history.steps),
    getEarlierRunHistory: vi.fn(() => history),
    isRunSessionInterrupted: vi.fn(() => false),
    listRunNotes: vi.fn(() => []),
    listQueuedFollowUps: vi.fn(() => []),
    getRunWorkspaceSetup: vi.fn(() => null),
    getOrchestrationDetailByCoordinatorRunId: vi.fn(() => null),
  });
  tempDirs.push(harness.logDir);
  writeFileSync(join(harness.logDir, "versions.png"), png);
  const detail = await harness.controller.getRunDetail("run-images");
  const earlier = await harness.controller.getEarlierRunHistory("run-images", { beforeCursor: step.id, snapshotRevision: "revision-1" });
  for (const page of [detail, earlier]) {
    expect(page.steps[0].content).toContain("![Screenshot](data:image/png;base64,");
    expect(JSON.parse(page.steps[0].metadataJson).responseSourceText).toBe(step.content);
  }
  expect(step.content).toBe("[Screenshot](versions.png)");
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

describe("workspace setup profile capture", () => {
  it.each(["new", "continuation"])("keeps the %s run snapshot consistent when settings change during worktree creation", async (flow) => {
    const profile: WorkspaceSetupProfile = { id: "setup", name: "Setup", dependencies: "isolated", submodules: "none", commands: [], environmentFiles: [], previewCommand: "", previewUrl: "" };
    const root = mkdtempSync(join(tmpdir(), "bw-profile-race-"));
    tempDirs.push(root);
    const sourceRun = { id: "source", projectId: project.id, status: "completed", workspaceType: "worktree", workspaceVcs: "git", worktreePath: root, branchName: "source", prompt: "Task" } as RunRecord;
    const createRun = vi.fn(() => { throw new Error("stop after insert input"); });
    const harness = createHarness({ createRun, getRun: vi.fn(() => sourceRun), getRunSteps: vi.fn(() => []) });
    tempDirs.push(harness.logDir);
    harness.secrets.readSecret.mockResolvedValue("test-key");
    harness.calls.setSetting(APP_SETTING_KEYS.workspaceSetupProfiles, JSON.stringify({ [project.id]: { activeProfileId: profile.id, profiles: [profile] } }));
    const createWorkspace = vi.fn(async () => {
      await Promise.resolve();
      harness.calls.setSetting(APP_SETTING_KEYS.workspaceSetupProfiles, "{}");
      return { branchName: "new", worktreePath: root };
    });
    const internals = internalsOf(harness.controller) as unknown as { gitService: Pick<GitService, "createWorktreeForRun" | "createWorktreeForContinuation"> };
    internals.gitService = { createWorktreeForRun: createWorkspace, createWorktreeForContinuation: createWorkspace };
    const input = { projectId: project.id, providerAccountId: provider.id, modelId: model.id, harnessType: "ai-sdk" as const, mode: "code" as const, workspaceType: "worktree" as const, prompt: "Task" };
    await expect(flow === "new" ? harness.controller.createRun(input) : harness.controller.continueRun({ ...input, sourceRunId: sourceRun.id, includeWorkspaceChanges: false })).rejects.toThrow("stop after insert input");
    expect(createWorkspace).toHaveBeenCalledWith(project.repoPath, project.name, expect.any(String), flow === "new" ? project.baseBranch : sourceRun.branchName, undefined, false, "Task");
    expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ workspaceSetupProfile: profile }));
  });
});

const createMutableProjectHarness = () => {
  let currentProject = { ...project };
  const harness = createHarness({
    getProject: vi.fn(() => currentProject),
    updateProjectBaseBranch: vi.fn((_projectId: string, baseBranch: string) => {
      currentProject = { ...currentProject, baseBranch };
      return currentProject;
    }),
  });
  return { ...harness, getCurrentProject: () => currentProject };
};

describe("utility generation usage accounting", () => {
  it("records the completed call even when a PR draft fails local validation", async () => {
    const recordProjectTokenUsage = vi.fn();
    const harness = createHarness({ recordProjectTokenUsage });
    tempDirs.push(harness.logDir);
    vi.spyOn(utilityTextGeneration, "generateUtilityText").mockResolvedValue({
      text: '{"title":"Incomplete draft"}', usage: { inputTokens: 100, outputTokens: 20 },
    });
    const controller = internalsOf(harness.controller) as unknown as {
      askModelForUtilityText: (cwd: string, context: unknown, input: unknown) => Promise<string>;
    };
    await expect(controller.askModelForUtilityText(project.repoPath, {
      model, provider, apiKey: "test-key", providerConfig: {}, modelConfig: {}, networkProxy: undefined,
    }, {
      purpose: "pull-request-draft", prompt: "Diff", systemPrompt: "Generate a PR draft", maxTokens: 1300,
      temperature: 0.2, usageProjectId: project.id,
    })).rejects.toThrow("invalid pull request draft");
    expect(recordProjectTokenUsage).toHaveBeenCalledWith(project.id, "model-call", expect.any(String), 100, 20, expect.objectContaining({
      providerType: "ai-sdk",
      modelId: "gpt-5",
    }));
  });
});

interface StreamingInternals {
  handleRunWorkerChunk: (...args: unknown[]) => Promise<void>;
  handleChatWorkerChunk: (...args: unknown[]) => Promise<void>;
  emitEvent: (event: RunEvent) => void;
  emitChatEvent: (chatId: string, event: RunEvent) => void;
  upsertProviderSessionRuntime: (...args: unknown[]) => void;
}

describe("streaming summary updates", () => {
  it("persists run text without rereading or republishing its summary, and retains usage and lifecycle updates", async () => {
    const run = { id: "run-1", status: "running", inputTokens: 0, outputTokens: 0 } as RunRecord;
    const updatedRun = { ...run, outputTokens: 10 };
    let storedRun = run;
    const step = { id: "step-1", runId: run.id, eventType: "output", title: "Agent output", content: "", metadataJson: "{}", createdAt: "2026-01-01" };
    const harness = createHarness({
      getRun: vi.fn(() => storedRun),
      appendRunStep: vi.fn((_id, _type, _title, content) => ({ ...step, content })),
      updateRunStep: vi.fn((_id, fields: object) => ({ ...step, ...fields })),
      recordRunTokenUsage: vi.fn(() => { storedRun = updatedRun; return storedRun; }),
    });
    tempDirs.push(harness.logDir);
    const events: RunEvent[] = [];
    harness.events.subscribe("run", (event) => events.push(event));
    const streams = new Map<string, string>();
    const kinds = new Map<string, "assistant" | "reasoning" | "tool-result" | "tool-progress">();
    const tracker = { reportedUsage: { ...EMPTY_REPORTED_TOKEN_USAGE } };
    const post = (value: string, metadata: Record<string, unknown> = {}) => internalsOf<StreamingInternals>(harness.controller).handleRunWorkerChunk(
      run, provider, model.id,
      { type: "chunk", chunk: { type: "message", value, metadata: { streamId: "text", replace: true, ...metadata } } },
      0, vi.fn(), streams, kinds, vi.fn(), tracker,
    );
    const saveSession = vi.spyOn(internalsOf<StreamingInternals>(harness.controller), "upsertProviderSessionRuntime");
    await post("Hello", { providerSessionRuntime: { status: "running", resumeCursor: { threadId: "unsubmitted" } } });
    expect(saveSession).not.toHaveBeenCalled();
    await post("Hello world");
    expect(harness.db.getRun).not.toHaveBeenCalled();
    expect(harness.db.recordRunTokenUsage).not.toHaveBeenCalled();
    expect(events.map((event) => event.step?.content)).toEqual(["Hello", "Hello world"]);
    expect(events.every((event) => event.run === undefined)).toBe(true);
    expect(harness.db.updateRunStep).toHaveBeenCalledOnce();

    await post("Hello world!", { usageTotals: { outputTokens: 10 } });
    expect(harness.db.recordRunTokenUsage).toHaveBeenCalledOnce();
    expect(harness.db.recordRunTokenUsage).toHaveBeenCalledWith(run.id, 0, 10, undefined);
    expect(events.at(-1)?.run?.outputTokens).toBe(10);
    internalsOf<StreamingInternals>(harness.controller).emitEvent({ runId: run.id, type: "status", title: "Run completed", content: "", createdAt: step.createdAt });
    expect(events.at(-1)?.run).toBe(updatedRun);
    internalsOf<StreamingInternals>(harness.controller).emitEvent({ ...events[0], run: { ...run, status: "cancelled" } });
    expect(events.at(-1)?.run?.status).toBe("cancelled");
  });

  it("keeps chat text step-only while publishing usage, approvals, and terminal summaries", async () => {
    const chat = { id: "chat-1", status: "running", runId: null, inputTokens: 0, outputTokens: 0 } as ChatRecord;
    const updatedChat = { ...chat, outputTokens: 10 };
    let storedChat = chat;
    const step = { id: "step-1", chatId: chat.id, eventType: "output", title: "Agent output", content: "", metadataJson: "{}", createdAt: "2026-01-01" };
    const harness = createHarness({
      getChat: vi.fn(() => storedChat),
      appendChatEvent: vi.fn((_id, _type, _title, content) => ({ ...step, content })),
      updateChatStep: vi.fn((_id, fields: object) => ({ ...step, ...fields })),
      recordChatTokenUsage: vi.fn(() => { storedChat = updatedChat; return storedChat; }),
    });
    tempDirs.push(harness.logDir);
    const events: ChatEvent[] = [];
    harness.events.subscribe("chat", (event) => events.push(event));
    const streams = new Map<string, string>();
    const tracker = { reportedUsage: { ...EMPTY_REPORTED_TOKEN_USAGE } };
    const post = (value: string, metadata: Record<string, unknown> = {}) => internalsOf<StreamingInternals>(harness.controller).handleChatWorkerChunk(
      chat, provider, model,
      { type: "chunk", chunk: { type: "message", value, metadata: { streamId: "text", replace: true, ...metadata } } },
      streams, tracker,
    );
    const saveSession = vi.spyOn(internalsOf<StreamingInternals>(harness.controller), "upsertProviderSessionRuntime");
    await post("Hello", { providerSessionRuntime: { status: "running", resumeCursor: { threadId: "unsubmitted" } } });
    expect(saveSession).not.toHaveBeenCalled();
    await post("Hello world");
    expect(harness.db.getChat).not.toHaveBeenCalled();
    expect(events.every((event) => event.chat === undefined)).toBe(true);
    expect(events.at(-1)?.step?.content).toBe("Hello world");
    await post("Hello world!", { usageTotals: { outputTokens: 10 } });
    expect(harness.db.recordChatTokenUsage).toHaveBeenCalledOnce();
    expect(harness.db.recordChatTokenUsage).toHaveBeenCalledWith(chat.id, null, 0, 10, undefined);
    expect(events.at(-1)?.chat?.outputTokens).toBe(10);
    for (const type of ["user-input-requested", "approval-requested", "status"] as const) {
      internalsOf<StreamingInternals>(harness.controller).emitChatEvent(chat.id, { runId: chat.id, type, title: "State changed", content: "", createdAt: step.createdAt });
      expect(events.at(-1)?.chat).toBe(updatedChat);
    }
  });
});

describe("provider usage report baselines", () => {
  type UsageTrackerInternals = {
    initialUsageReportTracker: (
      account: ProviderAccountRecord,
      steps: ReadonlyArray<{ eventType: string; metadataJson: string }>,
      resumesNativeSession: boolean,
      model?: Pick<ModelRecord, "modelId">,
    ) => { reportedUsage: Record<string, number>; attribution?: { providerType: string; modelId: string } };
  };
  const codexProvider = { ...provider, providerType: "codex-cli" } satisfies ProviderAccountRecord;
  const turn = (providerAccountId: string) => ({
    eventType: "log",
    metadataJson: JSON.stringify({ source: "user", commandType: "follow-up", providerAccountId }),
  });
  const usage = (totals: Record<string, number>) => ({ eventType: "status", metadataJson: JSON.stringify({ usageTotals: totals }) });

  it("does not reduce the first Codex usage report by totals another provider reported", () => {
    const harness = createHarness({});
    tempDirs.push(harness.logDir);
    const controller = internalsOf(harness.controller) as unknown as UsageTrackerInternals;

    const tracker = controller.initialUsageReportTracker(codexProvider, [
      turn("claude-account"),
      usage({ inputTokens: 100, outputTokens: 20 }),
      turn(codexProvider.id),
    ], true);
    const advance = advanceReportedTokenUsage(
      { inputTokens: 100, outputTokens: 20 },
      tracker.reportedUsage,
      { inputTokens: 40, outputTokens: 8 },
    );

    expect(tracker.reportedUsage).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
    expect(advance).toMatchObject({ inputTokensDelta: 40, outputTokensDelta: 8 });
  });

  it("seeds a resumed Codex baseline with cache counters and attributes usage to the worker model", () => {
    const harness = createHarness({});
    tempDirs.push(harness.logDir);
    const controller = internalsOf(harness.controller) as unknown as UsageTrackerInternals;

    const tracker = controller.initialUsageReportTracker(codexProvider, [
      turn(codexProvider.id),
      usage({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 60, reasoningTokens: 5 }),
      turn("claude-account"),
      usage({ inputTokens: 999, outputTokens: 999 }),
      turn(codexProvider.id),
    ], true, model);

    expect(tracker.reportedUsage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0, reasoningTokens: 5 });
    expect(tracker.attribution).toEqual({ providerType: "codex-cli", modelId: "gpt-5" });
  });

  it("starts a fresh Codex baseline when the thread is not resumed", () => {
    const harness = createHarness({});
    tempDirs.push(harness.logDir);
    const controller = internalsOf(harness.controller) as unknown as UsageTrackerInternals;

    const tracker = controller.initialUsageReportTracker(codexProvider, [
      turn(codexProvider.id),
      usage({ inputTokens: 100, outputTokens: 20 }),
      turn(codexProvider.id),
    ], false);

    expect(tracker.reportedUsage).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });
});

describe("AppController settings and lightweight workflows", () => {
  it.each(["EBUSY", "EPERM"])("deletes chat state when workspace cleanup fails with %s", async (code) => {
    const cleanup = vi.spyOn(chatWorkspace, "removeChatWorkspace").mockRejectedValueOnce(Object.assign(new Error("Workspace locked"), { code }));
    const deleteChat = vi.fn();
    const deleteRuntime = vi.fn();
    const harness = createHarness({ getChat: vi.fn(() => ({ id: "locked-chat", runId: null })), deleteChat, deleteProviderSessionRuntime: deleteRuntime });
    tempDirs.push(harness.logDir);
    try {
      await expect(harness.controller.deleteChat("locked-chat")).resolves.toBeUndefined();
      expect(deleteRuntime).toHaveBeenCalledWith("locked-chat", "chat");
      expect(deleteChat).toHaveBeenCalledWith("locked-chat");
    } finally { cleanup.mockRestore(); }
  });
  it("uses the latest descriptive source output for follow-up memory, skipping image inspections", () => {
    const harness = createHarness({
      getRun: vi.fn(() => ({ id: "run-1" })),
      getRunSteps: vi.fn(() => [
        { eventType: "output", title: "Answer", content: "![Image](data:image/png;base64,AAAA)", metadataJson: JSON.stringify({ responseSourceText: "Descriptive answer ![Image](preview.png)" }) },
        ...Array.from({ length: 12 }, () => ({ eventType: "output", title: "Viewed image", content: "![Image](data:image/png;base64,BBBB)", metadataJson: JSON.stringify({ assistantKind: "image" }) })),
      ]),
    });
    tempDirs.push(harness.logDir);
    const memo = (internalsOf(harness.controller) as unknown as { buildRunFollowUpMemo(id: string, options: { sessionHoldsHistory: boolean }): string }).buildRunFollowUpMemo("run-1", { sessionHoldsHistory: false });
    expect(memo).toContain("Latest agent output: Descriptive answer ![Image](preview.png)");
    expect(memo).not.toContain("base64");
  });
  it("tells a resumed session only about a rewind since its latest turn, and gives a fresh one the run so far", () => {
    const turn = (content: string) => ({ eventType: "log", title: "Follow-up command", content, metadataJson: JSON.stringify({ source: "user", commandType: "follow-up" }) });
    const rewind = { eventType: "status", title: "Rewound", content: "Rewound", metadataJson: JSON.stringify({ rewindMode: "conversation" }) };
    const answer = { eventType: "output", title: "Answer", content: "Fixed the login bug.", metadataJson: "{}" };
    let steps = [turn("First"), answer, rewind];
    const harness = createHarness({ getRun: vi.fn(() => ({ id: "run-1", goalText: "Ship v2", summary: "" })), getRunSteps: vi.fn(() => steps) });
    tempDirs.push(harness.logDir);
    const memo = (options: { sessionHoldsHistory: boolean; includeGoal?: boolean }) =>
      (internalsOf(harness.controller) as unknown as { buildRunFollowUpMemo(id: string, options: { sessionHoldsHistory: boolean; includeGoal?: boolean }): string }).buildRunFollowUpMemo("run-1", options);

    expect(memo({ sessionHoldsHistory: true })).toMatch(/^<run_memory>[\s\S]*rewound[\s\S]*<\/run_memory>$/);
    const fresh = memo({ sessionHoldsHistory: false });
    expect(fresh).toContain("Latest agent output: Fixed the login bug.");
    expect(fresh).not.toContain("Ship v2");
    expect(memo({ sessionHoldsHistory: false, includeGoal: true })).toContain("Run goal: Ship v2");

    steps = [turn("First"), answer, rewind, turn("Second"), answer];
    expect(memo({ sessionHoldsHistory: true })).toBe("");
  });
  it("publishes an automation-started notification after its run is created", async () => {
    const setProjectAutomationError = vi.fn();
    const harness = createHarness({
      getProjectAutomation: vi.fn(() => automation),
      setProjectAutomationError,
    });
    tempDirs.push(harness.logDir);
    const run = {
      id: "automation-run-1",
      projectId: project.id,
      createdAt: "2026-08-19T09:00:00.000Z",
      startedAt: "2026-08-19T09:00:01.000Z",
    } as RunRecord;
    vi.spyOn(internalsOf<AppController>(harness.controller), "createRun").mockResolvedValue(run);
    const listener = vi.fn();
    harness.controller.onAutomationStarted(listener);

    await expect(harness.controller.runProjectAutomationNow(automation.id)).resolves.toBe(run);

    expect(internalsOf<AppController>(harness.controller).createRun).toHaveBeenCalledWith(expect.objectContaining({
      baseBranch: "main",
      kind: "automation",
      workspaceType: "worktree",
      yoloMode: true,
    }), { background: true });

    expect(listener).toHaveBeenCalledWith({
      automationId: automation.id,
      automationName: automation.name,
      projectId: project.id,
      projectName: project.name,
      runId: run.id,
      startedAt: run.startedAt,
    });
    expect(setProjectAutomationError).toHaveBeenCalledWith(automation.id, null);
  });

  it("keeps Run now from overlapping a previous run only where the editor offers that choice", async () => {
    const active = { id: "active-run", projectId: project.id, automationId: automation.id, status: "running" } as RunRecord;
    const scheduled = createHarness({ getProjectAutomation: vi.fn(() => automation), listRunsForProject: vi.fn(() => [active]) });
    tempDirs.push(scheduled.logDir);
    const scheduledStart = vi.spyOn(internalsOf<AppController>(scheduled.controller), "createRun");
    await expect(scheduled.controller.runProjectAutomationNow(automation.id)).rejects.toThrow("The previous automation run is still active.");
    expect(scheduledStart).not.toHaveBeenCalled();

    const manualAutomation = { ...automation, trigger: { kind: "manual" as const } };
    const manual = createHarness({ getProjectAutomation: vi.fn(() => manualAutomation), listRunsForProject: vi.fn(() => [active]), setProjectAutomationError: vi.fn() });
    tempDirs.push(manual.logDir);
    const run = { id: "manual-run", projectId: project.id, createdAt: "2026-08-19T09:00:00.000Z" } as RunRecord;
    vi.spyOn(internalsOf<AppController>(manual.controller), "createRun").mockResolvedValue(run);
    await expect(manual.controller.runProjectAutomationNow(automation.id)).resolves.toBe(run);
  });

  it("converts direct local automation run requests to an isolated worktree", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    const run = { id: "legacy-automation-run", projectId: project.id } as RunRecord;
    const createRunInternal = vi.fn(async (input: RunInput) => {
      expect(input.kind).toBe("automation");
      return run;
    });
    (internalsOf(harness.controller) as unknown as { createRunInternal: typeof createRunInternal }).createRunInternal = createRunInternal;

    await expect(harness.controller.createRun({
      projectId: project.id,
      providerAccountId: provider.id,
      modelId: model.id,
      harnessType: "ai-sdk",
      mode: "code",
      workspaceType: "local",
      baseBranch: "main",
      prompt: "Review the project",
      kind: "automation",
      automationId: automation.id,
    })).resolves.toBe(run);

    expect(createRunInternal).toHaveBeenCalledWith(expect.objectContaining({
      baseBranch: "main",
      kind: "automation",
      workspaceType: "worktree",
      yoloMode: true,
    }), undefined);
  });

  it("isolates startup catch-up failures and always releases the scheduler", async () => {
    const invalid = { ...automation, id: "invalid-automation", cronExpression: "invalid", nextRunAt: "2026-08-20T09:00:00.000Z" };
    const valid = { ...automation, id: "valid-automation", nextRunAt: "2026-08-20T09:00:00.000Z" };
    const setProjectAutomationError = vi.fn();
    const markProjectAutomationScheduled = vi.fn();
    const harness = createHarness({
      listProjectAutomations: vi.fn(() => [invalid, valid]),
      getProjectAutomation: vi.fn((automationId: string) => automationId === invalid.id ? invalid : valid),
      setProjectAutomationError,
      markProjectAutomationScheduled,
    });
    tempDirs.push(harness.logDir);
    const run = { id: "catch-up-run", projectId: project.id } as RunRecord;
    vi.spyOn(internalsOf<AppController>(harness.controller), "createRun").mockResolvedValue(run);
    const schedulerTick = vi.fn(async () => undefined);
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      automationSchedulerBlockedForStartup: boolean;
      runAutomationSchedulerTick: typeof schedulerTick;
    };
    controllerInternals.runAutomationSchedulerTick = schedulerTick;

    await expect(harness.controller.resolveStartupAutomationCatchUp([invalid.id, valid.id])).resolves.toEqual([run]);

    expect(setProjectAutomationError).toHaveBeenCalledWith(invalid.id, expect.stringMatching(/five-field/));
    expect(markProjectAutomationScheduled).toHaveBeenCalledWith(valid.id, valid.nextRunAt, expect.any(String));
    expect(controllerInternals.automationSchedulerBlockedForStartup).toBe(false);
    expect(schedulerTick).toHaveBeenCalledOnce();
  });

  describe("without anyone to review missed automations", () => {
    const setup = (missed: ProjectAutomationRecord[]) => {
      const markScheduled = vi.fn();
      const harness = createHarness({
        listProjectAutomations: vi.fn(() => missed),
        getProjectAutomation: vi.fn((id: string) => missed.find((entry) => entry.id === id)!),
        listRunsForProject: vi.fn(() => []),
        markProjectAutomationScheduled: markScheduled,
        setProjectAutomationError: vi.fn(),
      });
      tempDirs.push(harness.logDir);
      const createRun = vi.spyOn(serviceOf(harness.controller, "runLifecycle"), "createRun").mockResolvedValue({ id: "run", projectId: project.id } as RunRecord);
      const automations = serviceOf(harness.controller, "automations");
      const internals = automations as unknown as { automationSchedulerBlockedForStartup: boolean; runAutomationSchedulerTick: () => Promise<void> };
      internals.runAutomationSchedulerTick = vi.fn(async () => undefined);
      return { controller: harness.controller, automations, createRun, internals, markScheduled };
    };
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

    it("starts what came due during a short restart, skips older ones and releases the scheduler", async () => {
      const { controller, createRun, internals } = setup([
        { ...automation, id: "old", prompt: "old", nextRunAt: minutesAgo(60) },
        { ...automation, id: "recent", prompt: "recent", nextRunAt: minutesAgo(2) },
      ]);
      await controller.resolveStartupAutomationsUnattended(false);
      expect(createRun.mock.calls.map(([input]) => input.prompt)).toEqual(["recent"]);
      expect(internals.automationSchedulerBlockedForStartup).toBe(false);
      expect(internals.runAutomationSchedulerTick).toHaveBeenCalledOnce();
    });

    it("starts all missed ones when asked to", async () => {
      const { controller, createRun } = setup([{ ...automation, id: "old", prompt: "old", nextRunAt: minutesAgo(60) }]);
      await controller.resolveStartupAutomationsUnattended(true);
      expect(createRun).toHaveBeenCalledOnce();
    });

    it("leaves one that comes due meanwhile to the scheduler", async () => {
      const late = { ...automation, id: "late", prompt: "late", nextRunAt: minutesAgo(1) };
      const { controller, automations, createRun, markScheduled } = setup([late]);
      vi.spyOn(automations, "getStartupAutomationCatchUp").mockResolvedValueOnce([]);
      await controller.resolveStartupAutomationsUnattended(false);
      expect(createRun).not.toHaveBeenCalled();
      expect(markScheduled).not.toHaveBeenCalled();
    });

    it("keeps the scheduler blocked until the missed ones can be read and selected", async () => {
      const { controller, automations, createRun, internals, markScheduled } = setup([
        { ...automation, id: "old", prompt: "old", nextRunAt: minutesAgo(60) },
        { ...automation, id: "recent", prompt: "recent", nextRunAt: minutesAgo(2) },
      ]);
      const read = vi.spyOn(automations, "getStartupAutomationCatchUp").mockRejectedValue(new Error("database busy"));
      const resolved = controller.resolveStartupAutomationsUnattended(false, 1);
      await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(2));
      expect(internals.automationSchedulerBlockedForStartup).toBe(true);
      expect(internals.runAutomationSchedulerTick).not.toHaveBeenCalled();

      read.mockRestore();
      await resolved;
      expect(internals.automationSchedulerBlockedForStartup).toBe(false);
      expect(internals.runAutomationSchedulerTick).toHaveBeenCalledOnce();
      expect(createRun.mock.calls.map(([input]) => input.prompt)).toEqual(["recent"]);
      expect(markScheduled).toHaveBeenCalledTimes(2);
    });

    it("never starts a skipped one that could not be consumed at first, without holding up others", async () => {
      const stored: ProjectAutomationRecord[] = [
        { ...automation, id: "old", prompt: "old", nextRunAt: minutesAgo(60) },
        { ...automation, id: "recent", prompt: "recent", nextRunAt: minutesAgo(2) },
        { ...automation, id: "broken", prompt: "broken", cronExpression: "invalid", nextRunAt: minutesAgo(60) },
      ];
      const reschedule = (id: string, nextRunAt: string) => {
        const index = stored.findIndex((entry) => entry.id === id);
        stored[index] = { ...stored[index], nextRunAt };
      };
      const { controller, createRun, internals, markScheduled } = setup(stored);
      const failing = new Set(["old", "recent"]);
      markScheduled.mockImplementation((id: string, _scheduledAt: string, nextRunAt: string) => {
        if (failing.delete(id)) throw new Error("database busy");
        reschedule(id, nextRunAt);
      });
      // Use the real scheduler, which is released at the end.
      Reflect.deleteProperty(internals, "runAutomationSchedulerTick");
      await controller.resolveStartupAutomationsUnattended(false);
      await vi.waitFor(() => expect(createRun).toHaveBeenCalled());
      await internals.runAutomationSchedulerTick();
      expect(createRun.mock.calls.map(([input]) => input.prompt)).toEqual(["recent"]);
      expect(Date.parse(stored[0].nextRunAt)).toBeGreaterThan(Date.now());

      reschedule("old", minutesAgo(1));
      await internals.runAutomationSchedulerTick();
      expect(createRun.mock.calls.map(([input]) => input.prompt)).toEqual(["recent", "old"]);
    });

    it("stops trying to read the missed ones when the host shuts down", async () => {
      const { controller, automations, internals } = setup([]);
      const read = vi.spyOn(automations, "getStartupAutomationCatchUp").mockRejectedValue(new Error("database closed"));
      const resolved = controller.resolveStartupAutomationsUnattended(false, 1);
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      serviceOf(controller, "activeWorkers").agentWorkersStopping = true;
      await resolved;
      expect(internals.runAutomationSchedulerTick).not.toHaveBeenCalled();
    });
  });

  it("releases the scheduler when startup catch-up retrieval fails", async () => {
    const failure = new Error("database unavailable");
    const harness = createHarness({ listProjectAutomations: vi.fn(() => { throw failure; }) });
    tempDirs.push(harness.logDir);
    const schedulerTick = vi.fn(async () => undefined);
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      automationSchedulerBlockedForStartup: boolean;
      runAutomationSchedulerTick: typeof schedulerTick;
    };
    controllerInternals.runAutomationSchedulerTick = schedulerTick;

    await expect(harness.controller.resolveStartupAutomationCatchUp([])).rejects.toBe(failure);

    expect(controllerInternals.automationSchedulerBlockedForStartup).toBe(false);
    expect(schedulerTick).toHaveBeenCalledOnce();
  });

  it("continues a scheduler tick after one automation has an invalid schedule", async () => {
    const invalid = { ...automation, id: "invalid-scheduled-automation", cronExpression: "invalid", nextRunAt: "2026-08-20T09:00:00.000Z" };
    const valid = { ...automation, id: "valid-scheduled-automation", nextRunAt: "2026-08-20T09:00:00.000Z" };
    const setProjectAutomationError = vi.fn();
    const markProjectAutomationScheduled = vi.fn();
    const harness = createHarness({
      listProjectAutomations: vi.fn(() => [invalid, valid]),
      getProjectAutomation: vi.fn((automationId: string) => automationId === invalid.id ? invalid : valid),
      setProjectAutomationError,
      markProjectAutomationScheduled,
    });
    tempDirs.push(harness.logDir);
    const run = { id: "scheduled-run", projectId: project.id } as RunRecord;
    vi.spyOn(internalsOf<AppController>(harness.controller), "createRun").mockResolvedValue(run);
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      automationSchedulerBlockedForStartup: boolean;
      runAutomationSchedulerTick: () => Promise<void>;
    };
    controllerInternals.automationSchedulerBlockedForStartup = false;

    await controllerInternals.runAutomationSchedulerTick();

    expect(setProjectAutomationError).toHaveBeenCalledWith(invalid.id, expect.stringMatching(/five-field/));
    expect(markProjectAutomationScheduled).toHaveBeenCalledWith(valid.id, valid.nextRunAt, expect.any(String));
    expect(internalsOf<AppController>(harness.controller).createRun).toHaveBeenCalledOnce();
  });

  describe("one-time automations", () => {
    const oneTime = {
      ...automation,
      id: "one-time-automation",
      scheduleKind: "once",
      cronExpression: "",
      nextRunAt: "2026-08-20T09:00:00.000Z",
    } satisfies ProjectAutomationRecord;

    it("consumes and disables a due one-time automation before starting it, even while an earlier run is active", async () => {
      let stored: ProjectAutomationRecord = oneTime;
      const markProjectAutomationFired = vi.fn((_id: string, scheduledAt: string) => {
        stored = { ...stored, enabled: false, lastScheduledAt: scheduledAt };
      });
      const markProjectAutomationScheduled = vi.fn();
      const harness = createHarness({
        listProjectAutomations: vi.fn(() => [stored]),
        getProjectAutomation: vi.fn(() => stored),
        listRunsForProject: vi.fn(() => [{ id: "manual-run", automationId: oneTime.id, status: "running" }]),
        markProjectAutomationFired,
        markProjectAutomationScheduled,
        setProjectAutomationError: vi.fn(),
      });
      tempDirs.push(harness.logDir);
      const createRun = vi.spyOn(serviceOf(harness.controller, "runLifecycle"), "createRun").mockResolvedValue({ id: "one-time-run", projectId: project.id } as RunRecord);
      const controllerInternals = internalsOf(harness.controller) as unknown as {
        automationSchedulerBlockedForStartup: boolean;
        runAutomationSchedulerTick: () => Promise<void>;
      };
      controllerInternals.automationSchedulerBlockedForStartup = false;

      await controllerInternals.runAutomationSchedulerTick();
      await controllerInternals.runAutomationSchedulerTick();

      expect(markProjectAutomationFired).toHaveBeenCalledOnce();
      expect(markProjectAutomationFired).toHaveBeenCalledWith(oneTime.id, oneTime.nextRunAt);
      expect(markProjectAutomationScheduled).not.toHaveBeenCalled();
      expect(createRun).toHaveBeenCalledOnce();
      expect(markProjectAutomationFired.mock.invocationCallOrder[0]).toBeLessThan(createRun.mock.invocationCallOrder[0]!);
    });

    it("marks a skipped startup catch-up occurrence as consumed without starting it", async () => {
      const markProjectAutomationFired = vi.fn();
      const harness = createHarness({
        listProjectAutomations: vi.fn(() => [oneTime]),
        getProjectAutomation: vi.fn(() => oneTime),
        markProjectAutomationFired,
        markProjectAutomationScheduled: vi.fn(),
        setProjectAutomationError: vi.fn(),
      });
      tempDirs.push(harness.logDir);
      vi.spyOn(internalsOf<AppController>(harness.controller), "createRun");
      (internalsOf(harness.controller) as unknown as { runAutomationSchedulerTick: () => Promise<void> }).runAutomationSchedulerTick = vi.fn(async () => undefined);

      await expect(harness.controller.getStartupAutomationCatchUp()).resolves.toEqual([
        expect.objectContaining({ automationId: oneTime.id, scheduleKind: "once", scheduledAt: oneTime.nextRunAt }),
      ]);
      await expect(harness.controller.resolveStartupAutomationCatchUp([])).resolves.toEqual([]);

      expect(markProjectAutomationFired).toHaveBeenCalledWith(oneTime.id, oneTime.nextRunAt);
      expect(internalsOf<AppController>(harness.controller).createRun).not.toHaveBeenCalled();
    });

    it("leaves a catch-up occurrence alone when its automation is rescheduled while earlier ones launch", async () => {
      const first = { ...oneTime, id: "first-one-time" };
      const stored = new Map<string, ProjectAutomationRecord>([[first.id, first], [oneTime.id, oneTime]]);
      const markProjectAutomationFired = vi.fn((id: string, scheduledAt: string) => {
        stored.set(id, { ...stored.get(id)!, enabled: false, lastScheduledAt: scheduledAt });
      });
      const harness = createHarness({
        listProjectAutomations: vi.fn(() => [...stored.values()]),
        getProjectAutomation: vi.fn((id: string) => stored.get(id)!),
        listRunsForProject: vi.fn(() => []),
        markProjectAutomationFired,
        markProjectAutomationScheduled: vi.fn(),
        setProjectAutomationError: vi.fn(),
      });
      tempDirs.push(harness.logDir);
      vi.spyOn(internalsOf<AppController>(harness.controller), "createRun").mockImplementation(async () => {
        // The user moves the second automation to a future start while the first one launches.
        stored.set(oneTime.id, { ...oneTime, nextRunAt: "2099-01-01T09:00:00.000Z" });
        return { id: "first-run", projectId: project.id } as RunRecord;
      });
      (internalsOf(harness.controller) as unknown as { runAutomationSchedulerTick: () => Promise<void> }).runAutomationSchedulerTick = vi.fn(async () => undefined);

      await harness.controller.resolveStartupAutomationCatchUp([first.id, oneTime.id]);

      expect(markProjectAutomationFired).toHaveBeenCalledOnce();
      expect(markProjectAutomationFired).toHaveBeenCalledWith(first.id, first.nextRunAt);
      expect(internalsOf<AppController>(harness.controller).createRun).toHaveBeenCalledOnce();
      expect(stored.get(oneTime.id)).toMatchObject({ enabled: true, nextRunAt: "2099-01-01T09:00:00.000Z" });
    });

    it("creates a one-time automation from a future wall time in its time zone", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
      try {
        const createProjectAutomation = vi.fn((_projectId: string, input: object, nextRunAt: string, timeZone: string) => ({ ...oneTime, ...input, nextRunAt, timeZone }));
        const harness = createHarness({ createProjectAutomation });
        tempDirs.push(harness.logDir);
        vi.spyOn(internalsOf<AppController>(harness.controller), "getProjectBranches").mockResolvedValue(["main"]);

        await harness.controller.createProjectAutomation(project.id, {
          name: "Release audit",
          prompt: "Audit dependencies",
          scheduleKind: "once",
          cronExpression: "0 9 * * *",
          runAtLocal: "2026-11-20T09:00",
          timeZone: "Europe/Vienna",
          modelId: model.id,
          workspaceType: "worktree",
          baseBranch: "main",
        });

        expect(createProjectAutomation).toHaveBeenCalledWith(
          project.id,
          expect.objectContaining({ scheduleKind: "once", cronExpression: "" }),
          "2026-11-20T08:00:00.000Z",
          "Europe/Vienna",
        );
        await expect(harness.controller.createProjectAutomation(project.id, {
          name: "Past",
          prompt: "Too late",
          scheduleKind: "once",
          cronExpression: "",
          runAtLocal: "2026-11-17T11:00",
          timeZone: "UTC",
          modelId: model.id,
          workspaceType: "worktree",
          baseBranch: "main",
        })).rejects.toThrow(/in the future/);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps an elapsed start on plain edits but requires a future start to re-enable", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
      try {
        const fired = { ...oneTime, enabled: false, lastScheduledAt: oneTime.nextRunAt, attachments: [{ fileName: "a.txt", mimeType: "text/plain", dataBase64: "aGk=" }] };
        const updateProjectAutomation = vi.fn((_id: string, input: { attachments?: unknown }, nextRunAt?: string) => ({ ...fired, ...input, nextRunAt: nextRunAt ?? fired.nextRunAt }));
        const harness = createHarness({ getProjectAutomation: vi.fn(() => fired), updateProjectAutomation });
        tempDirs.push(harness.logDir);
        vi.spyOn(internalsOf<AppController>(harness.controller), "getProjectBranches").mockResolvedValue(["main"]);

        await harness.controller.updateProjectAutomation(fired.id, { name: "Renamed" });
        expect(updateProjectAutomation).toHaveBeenLastCalledWith(fired.id, expect.objectContaining({ name: "Renamed" }), undefined, "UTC");
        // The stored files stay; a file whose data is gone would be missing from the list read back.
        expect(updateProjectAutomation.mock.lastCall?.[1].attachments).toBeUndefined();

        await expect(harness.controller.updateProjectAutomation(fired.id, { enabled: true })).rejects.toThrow(/in the future/);

        await harness.controller.updateProjectAutomation(fired.id, { enabled: true, runAtLocal: "2026-11-18T09:00" });
        expect(updateProjectAutomation).toHaveBeenLastCalledWith(
          fired.id,
          expect.objectContaining({ enabled: true, scheduleKind: "once" }),
          "2026-11-18T09:00:00.000Z",
          "UTC",
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a one-time occurrence the scheduler fired while an edit was being validated", async () => {
      let stored: ProjectAutomationRecord = oneTime;
      const updateProjectAutomation = vi.fn((_id: string, input: object, nextRunAt?: string) => ({ ...stored, ...input, nextRunAt: nextRunAt ?? stored.nextRunAt }));
      const harness = createHarness({ getProjectAutomation: vi.fn(() => stored), updateProjectAutomation });
      tempDirs.push(harness.logDir);
      const getProjectBranches = vi.spyOn(internalsOf<AppController>(harness.controller), "getProjectBranches").mockImplementationOnce(async () => {
        // The scheduler tick consumes the due occurrence while the branch list loads.
        stored = { ...stored, enabled: false, lastScheduledAt: stored.nextRunAt, updatedAt: "2026-08-20T09:00:01.000Z" };
        return ["main"];
      }).mockResolvedValue(["main"]);

      await harness.controller.updateProjectAutomation(oneTime.id, {
        name: "Renamed",
        enabled: true,
        scheduleKind: "once",
        runAtLocal: formatAutomationLocalDateTime(oneTime.nextRunAt, oneTime.timeZone),
      });

      expect(getProjectBranches).toHaveBeenCalledTimes(2);
      expect(updateProjectAutomation).toHaveBeenCalledOnce();
      expect(updateProjectAutomation).toHaveBeenCalledWith(oneTime.id, expect.objectContaining({ name: "Renamed", enabled: false }), undefined, oneTime.timeZone);
    });

    it("keeps a reschedule enabled when the replaced occurrence fires while the edit is validated", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
      try {
        let stored: ProjectAutomationRecord = oneTime;
        const updateProjectAutomation = vi.fn((_id: string, input: object, nextRunAt?: string) => ({ ...stored, ...input, nextRunAt: nextRunAt ?? stored.nextRunAt }));
        const harness = createHarness({ getProjectAutomation: vi.fn(() => stored), updateProjectAutomation });
        tempDirs.push(harness.logDir);
        vi.spyOn(internalsOf<AppController>(harness.controller), "getProjectBranches").mockImplementationOnce(async () => {
          // The original occurrence fires while the user's new start is being validated.
          stored = { ...stored, enabled: false, lastScheduledAt: stored.nextRunAt, updatedAt: "2026-11-17T12:00:01.000Z" };
          return ["main"];
        }).mockResolvedValue(["main"]);

        await harness.controller.updateProjectAutomation(oneTime.id, {
          enabled: true,
          scheduleKind: "once",
          runAtLocal: "2026-11-18T09:00",
        });

        expect(updateProjectAutomation).toHaveBeenCalledOnce();
        expect(updateProjectAutomation).toHaveBeenCalledWith(oneTime.id, expect.objectContaining({ enabled: true }), "2026-11-18T09:00:00.000Z", oneTime.timeZone);
      } finally {
        vi.useRealTimers();
      }
    });

    it("requires a cron expression when switching a one-time automation back to repeating", async () => {
      const harness = createHarness({ getProjectAutomation: vi.fn(() => oneTime), updateProjectAutomation: vi.fn() });
      tempDirs.push(harness.logDir);
      vi.spyOn(internalsOf<AppController>(harness.controller), "getProjectBranches").mockResolvedValue(["main"]);

      await expect(harness.controller.updateProjectAutomation(oneTime.id, { scheduleKind: "cron" })).rejects.toThrow(/five-field/);
    });
  });

  it("combines task and launch attachments without sending duplicates to a run", () => {
    const taskAttachment = { fileName: "design.png", mimeType: "image/png", dataBase64: "AA==" };
    const launchAttachment = { fileName: "notes.md", mimeType: "text/markdown", dataBase64: "Iw==" };
    expect(mergeProjectTaskRunAttachments([taskAttachment], [taskAttachment, launchAttachment])).toEqual([
      taskAttachment,
      launchAttachment,
    ]);
  });

  it("rehydrates persisted initial attachments when run history is replayed", () => {
    const attachment = { fileName: "design.png", mimeType: "image/png", dataBase64: "AA==" };
    const steps = [
      {
        eventType: "log" as const,
        title: "Initial command",
        content: "Build the design",
        metadataJson: JSON.stringify({ source: "user", commandType: "initial", attachments: [attachment] }),
      },
      {
        eventType: "output" as const,
        title: "Result",
        content: "Initial work complete",
        metadataJson: "{}",
      },
      {
        eventType: "log" as const,
        title: "Follow-up command",
        content: "Continue",
        metadataJson: JSON.stringify({ source: "user", commandType: "follow-up" }),
      },
    ];

    expect(extractInitialRunAttachmentsFromSteps(steps)).toEqual([attachment]);
    const priorMessages = buildPriorRunMessagesFromSteps(steps);
    expect(priorMessages).toEqual([
      { role: "user", content: "Build the design", attachments: [attachment] },
      { role: "assistant", content: "Initial work complete" },
    ]);
    expect(hydratePriorMessageAttachments(priorMessages[0]!)).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Build the design" },
        { type: "image", image: "data:image/png;base64,AA==", mediaType: "image/png" },
      ],
    });
  });

  it("forwards stored task attachments through createRun metadata and worker options", async () => {
    const taskAttachment = { fileName: "design.png", mimeType: "image/png", dataBase64: "AA==" };
    const launchAttachment = { fileName: "notes.md", mimeType: "text/markdown", dataBase64: "Iw==" };
    let currentRun = {
      id: "run-1",
      projectId: project.id,
      providerAccountId: provider.id,
      modelId: model.id,
      harnessType: "ai-sdk",
      mode: "code",
      workspaceType: "local",
      workspaceVcs: "git",
      branchName: "main",
      worktreePath: project.repoPath,
      prompt: task.prompt,
      goalText: null,
      status: "queued",
      projectTaskId: task.id,
    } as RunRecord;
    const appendRunStep = vi.fn(async () => undefined);
    const harness = createHarness({
      getProjectTask: vi.fn(() => ({ ...task, attachments: [taskAttachment] })),
      createRun: vi.fn((input: object) => {
        currentRun = { ...currentRun, ...input };
        return currentRun;
      }),
      getRun: vi.fn(() => currentRun),
      updateRunStatus: vi.fn((_runId: string, status: RunRecord["status"]) => {
        currentRun = { ...currentRun, status };
        return currentRun;
      }),
      appendRunStep,
      linkProjectTaskToRun: vi.fn(),
    });
    harness.secrets.readSecret.mockResolvedValue("test-key");
    const startWorker = vi.fn(() => ({}));
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      gitService: { getCurrentBranch: (repoPath: string) => Promise<string> };
      syncRunForgeRequestInBackground: () => void;
      capturePromptRestorePoint: () => Promise<void>;
      resolveNetworkProxyRuntimeConfig: () => Promise<undefined>;
      startWorker: typeof startWorker;
    };
    controllerInternals.gitService = { getCurrentBranch: vi.fn(async () => "main") };
    controllerInternals.syncRunForgeRequestInBackground = vi.fn();
    controllerInternals.capturePromptRestorePoint = vi.fn(async () => undefined);
    controllerInternals.resolveNetworkProxyRuntimeConfig = vi.fn(async () => undefined);
    controllerInternals.startWorker = startWorker;

    await harness.controller.createRun({
      projectId: project.id,
      providerAccountId: provider.id,
      modelId: model.id,
      harnessType: "ai-sdk",
      mode: "code",
      workspaceType: "local",
      prompt: task.prompt,
      attachments: [taskAttachment, launchAttachment],
      projectTaskId: task.id,
    });

    const expectedAttachments = [taskAttachment, launchAttachment];
    expect(appendRunStep).toHaveBeenCalledWith(
      currentRun.id,
      "log",
      "Initial command",
      task.prompt,
      expect.stringContaining(`"attachments":${JSON.stringify(expectedAttachments)}`),
    );
    expect(startWorker).toHaveBeenCalledWith(
      currentRun,
      provider,
      model,
      "test-key",
      undefined,
      expect.objectContaining({ attachments: expectedAttachments }),
    );
  });

  it("links a run started from a task to the issue that task tracks", async () => {
    let currentRun = { id: "run-1", projectId: project.id, providerAccountId: provider.id, modelId: model.id, harnessType: "ai-sdk", mode: "code", workspaceType: "local", workspaceVcs: "git", branchName: "main", worktreePath: project.repoPath, prompt: task.prompt, goalText: null, status: "queued", projectTaskId: task.id } as RunRecord;
    const harness = createHarness({
      createRun: vi.fn((input: object) => {
        currentRun = { ...currentRun, ...input };
        return currentRun;
      }),
      getRun: vi.fn(() => currentRun),
      updateRunStatus: vi.fn((_runId: string, status: RunRecord["status"]) => {
        currentRun = { ...currentRun, status };
        return currentRun;
      }),
      appendRunStep: vi.fn(async () => undefined),
      linkProjectTaskToRun: vi.fn(),
    });
    tempDirs.push(harness.logDir);
    harness.secrets.readSecret.mockResolvedValue("test-key");
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      gitService: { getCurrentBranch: (repoPath: string) => Promise<string> };
      syncRunForgeRequestInBackground: () => void;
      capturePromptRestorePoint: () => Promise<void>;
      resolveNetworkProxyRuntimeConfig: () => Promise<undefined>;
      startWorker: () => object;
    };
    controllerInternals.gitService = { getCurrentBranch: vi.fn(async () => "main") };
    controllerInternals.syncRunForgeRequestInBackground = vi.fn();
    controllerInternals.capturePromptRestorePoint = vi.fn(async () => undefined);
    controllerInternals.resolveNetworkProxyRuntimeConfig = vi.fn(async () => undefined);
    controllerInternals.startWorker = vi.fn(() => ({}));
    const issueUrl = "https://github.com/acme/widgets/issues/183";
    harness.settings[APP_SETTING_KEYS.projectForgeIssueLinks] = JSON.stringify({
      [project.id]: [{ kind: "task", issueNumber: 183, issueUrl, issueTitle: "Default test runs must be headless", taskId: task.id, createdAt: "2026-11-11T00:00:00.000Z" }],
    });

    // The Task Board starts the run with the task only; it does not name the issue.
    await harness.controller.createRun({ projectId: project.id, providerAccountId: provider.id, modelId: model.id, harnessType: "ai-sdk", mode: "code", workspaceType: "local", prompt: task.prompt, projectTaskId: task.id });

    const stored = JSON.parse(harness.settings[APP_SETTING_KEYS.projectForgeIssueLinks] ?? "{}") as Record<string, unknown[]>;
    expect(stored[project.id]).toEqual([
      expect.objectContaining({ kind: "task", issueNumber: 183, taskId: task.id }),
      expect.objectContaining({ kind: "run", issueNumber: 183, issueUrl, runId: currentRun.id }),
    ]);
  });

  it("commits open run changes before creating a pull request", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature/open-changes",
      prompt: "Publish the open changes",
      status: "completed",
      projectTaskId: null,
    } as RunRecord;
    const appendRunStep = vi.fn(async () => undefined);
    const harness = createHarness({
      getRun: vi.fn(() => run),
      appendRunStep,
    });
    const commitAllChanges = vi.fn(async () => ({ commitHash: "abc123def456" }));
    const createPullRequest = vi.fn(async () => ({
      url: "https://example.test/pull/1",
      mode: "created" as const,
      requestKind: "pull-request" as const,
    }));
    const gitService = {
      getPullRequestContext: vi.fn()
        .mockResolvedValueOnce({
          targetRef: "refs/heads/main",
          mergeBase: "base",
          commits: [],
          hasOpenChanges: true,
          diff: "prospective diff",
        })
        .mockResolvedValueOnce({
          targetRef: "refs/heads/main",
          mergeBase: "base",
          commits: [{ hash: "abc123def456", subject: "Commit open changes" }],
          hasOpenChanges: false,
          diff: "committed diff",
        }),
      hasChanges: vi.fn(async () => true),
      commitAllChanges,
      createPullRequest,
    };
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      gitService: typeof gitService;
      syncRunForgeRequest: () => Promise<void>;
      syncRunForgeRequestInBackground: () => void;
    };
    controllerInternals.gitService = gitService;
    controllerInternals.syncRunForgeRequest = vi.fn(async () => undefined);
    controllerInternals.syncRunForgeRequestInBackground = vi.fn();

    await expect(harness.controller.createRunPullRequest(
      run.id,
      "main",
      "Publish open changes",
      undefined,
      "Description",
      "Commit open changes",
    )).resolves.toBe("https://example.test/pull/1");

    expect(commitAllChanges).toHaveBeenCalledWith(project.repoPath, "Commit open changes");
    expect(createPullRequest).toHaveBeenCalledWith(
      project.repoPath,
      run.branchName,
      "main",
      "Publish open changes",
      "Description",
    );
    expect(commitAllChanges.mock.invocationCallOrder[0]).toBeLessThan(createPullRequest.mock.invocationCallOrder[0]!);
    expect(appendRunStep).toHaveBeenCalledWith(
      run.id,
      "status",
      "Commit created",
      expect.stringContaining("abc123def456"),
      expect.stringContaining('"commitMessage":"Commit open changes"'),
    );
  });

  it.each(["created", "browser-draft"] as const)("returns the URL of a %s pull request when the host cannot open a browser", async (mode) => {
    const run = {
      id: "run-1", projectId: project.id, workspaceVcs: "git", workspaceType: "local", worktreePath: project.repoPath,
      branchName: "feature/x", prompt: "Publish", status: "completed", projectTaskId: null,
    } as RunRecord;
    const appendRunStep = vi.fn(async () => undefined);
    const harness = createHarness({ getRun: vi.fn(() => run), appendRunStep });
    harness.desktop.openExternalUrl.mockResolvedValue({ ok: false });
    const gitService = {
      getPullRequestContext: vi.fn(async () => ({ targetRef: "refs/heads/main", mergeBase: "base", commits: [], hasOpenChanges: false, diff: "diff" })),
      hasChanges: vi.fn(async () => false),
      createPullRequest: vi.fn(async () => ({ url: "https://example.test/pull/1", mode, requestKind: "pull-request" as const })),
    };
    Object.assign(internalsOf<object>(harness.controller), { gitService, syncRunForgeRequest: vi.fn(async () => undefined), syncRunForgeRequestInBackground: vi.fn() });

    await expect(harness.controller.createRunPullRequest(run.id, "main", "Title")).resolves.toBe("https://example.test/pull/1");

    const titles = (appendRunStep.mock.calls as unknown[][]).map((call) => call[2]);
    expect(titles.includes("Open the link to finish the pull request")).toBe(mode === "browser-draft");
  });

  it("commits before creating a custom PR branch and restores the run branch when the push fails", async () => {
    let run = {
      id: "run-1",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "worktree",
      worktreePath: "C:/worktrees/run-1",
      branchName: "project-run-1",
      prompt: "Publish under a custom branch",
      status: "completed",
      projectTaskId: null,
    } as RunRecord;
    const updateRunBranchName = vi.fn((_runId: string, branchName: string) => {
      run = { ...run, branchName };
      return run;
    });
    const harness = createHarness({
      getRun: vi.fn(() => run),
      appendRunStep: vi.fn(async () => undefined),
      updateRunBranchName,
    });
    const gitService = {
      checkoutWorktreeBranch: vi.fn(async () => undefined),
      getPullRequestContext: vi.fn(async () => ({
        targetRef: "refs/heads/main",
        mergeBase: "base",
        commits: [],
        hasOpenChanges: false,
        diff: "diff",
      })),
      assertPublishBranchAvailable: vi.fn(async (_path: string, branchName: string) => branchName),
      hasChanges: vi.fn(async () => true),
      commitAllChanges: vi.fn(async () => ({ commitHash: "abc123def456" })),
      getCurrentBranch: vi.fn(async (path: string) => (path === run.worktreePath ? "project-run-1" : "main")),
      createPublishBranchFromHead: vi.fn(async () => undefined),
      createPullRequest: vi.fn(async () => {
        throw new Error("push rejected");
      }),
      hasRemoteBranch: vi.fn(async () => false),
      getPushRemote: vi.fn(async () => "origin"),
      deleteProjectBranch: vi.fn(async () => undefined),
    };
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      gitService: typeof gitService;
      syncRunForgeRequestInBackground: () => void;
    };
    controllerInternals.gitService = gitService;
    controllerInternals.syncRunForgeRequestInBackground = vi.fn();

    await expect(harness.controller.createRunPullRequest(run.id, "main", "Title", "feature/custom")).rejects.toThrow("push rejected");

    expect(gitService.commitAllChanges.mock.invocationCallOrder[0]).toBeLessThan(
      gitService.createPublishBranchFromHead.mock.invocationCallOrder[0]!,
    );
    expect(gitService.checkoutWorktreeBranch).toHaveBeenLastCalledWith(run.worktreePath, "project-run-1");
    expect(updateRunBranchName.mock.calls.map(([, branchName]) => branchName)).toEqual(["feature/custom", "project-run-1"]);
    expect(gitService.deleteProjectBranch).toHaveBeenCalledWith(run.worktreePath, "feature/custom");
    expect(run.branchName).toBe("project-run-1");
  });

  it("refuses branch publishing and promotion while the agent is still running", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "worktree",
      worktreePath: "C:/worktrees/run-1",
      branchName: "project-run-1",
      prompt: "Still working",
      status: "running",
      projectTaskId: null,
    } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run) });
    const gitService = {
      hasChanges: vi.fn(async () => false),
      createPublishBranchFromHead: vi.fn(async () => undefined),
      publishBranch: vi.fn(async () => ({ branchName: run.branchName, remoteName: "origin" })),
      removeWorktree: vi.fn(async () => undefined),
    };
    (internalsOf(harness.controller) as unknown as { gitService: typeof gitService }).gitService = gitService;

    await expect(harness.controller.publishRunBranch(run.id, "feature/published")).rejects.toThrow("Wait for the agent to finish");
    await expect(harness.controller.createRunLocalBranch(run.id, "feature/local")).rejects.toThrow("Wait for the agent to finish");
    await expect(harness.controller.createRunPullRequest(run.id, "main", "Title", "feature/pr")).rejects.toThrow(
      "Wait for the agent to finish",
    );

    expect(gitService.createPublishBranchFromHead).not.toHaveBeenCalled();
    expect(gitService.publishBranch).not.toHaveBeenCalled();
    expect(gitService.removeWorktree).not.toHaveBeenCalled();
  });

  it("refuses to promote a branch into the project checkout while a local run is using it", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "worktree",
      worktreePath: "C:/worktrees/run-1",
      branchName: "project-run-1",
      prompt: "Done",
      status: "completed",
      projectTaskId: null,
    } as RunRecord;
    const localRun = {
      id: "run-local",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "main",
      status: "running",
    } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run), listRunsForProject: vi.fn(() => [run, localRun]) });
    const gitService = {
      hasChanges: vi.fn(async () => false),
      createPublishBranchFromHead: vi.fn(async () => undefined),
      publishBranch: vi.fn(async () => ({ branchName: run.branchName, remoteName: "origin" })),
      checkoutProjectBranch: vi.fn(async () => undefined),
    };
    (internalsOf(harness.controller) as unknown as { gitService: typeof gitService }).gitService = gitService;

    const message = "Wait for the agent using the project checkout to finish";
    await expect(harness.controller.publishRunBranch(run.id, "feature/published")).rejects.toThrow(message);
    await expect(harness.controller.createRunLocalBranch(run.id, "feature/local")).rejects.toThrow(message);
    await expect(harness.controller.createRunPullRequest(run.id, "main", "Title", "feature/pr")).rejects.toThrow(message);

    expect(gitService.hasChanges).not.toHaveBeenCalled();
    expect(gitService.createPublishBranchFromHead).not.toHaveBeenCalled();
    expect(gitService.publishBranch).not.toHaveBeenCalled();
    expect(gitService.checkoutProjectBranch).not.toHaveBeenCalled();
  });

  it("refuses to delete a branch while a linked run is still active", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "worktree",
      worktreePath: "C:/worktrees/run-1",
      branchName: "feature/busy",
      status: "running",
    } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run), listRunsForProject: vi.fn(() => [run]) });
    tempDirs.push(harness.logDir);
    const gitService = {
      getCurrentBranch: vi.fn(async () => "main"),
      hasLocalBranch: vi.fn(async () => true),
      isBranchMerged: vi.fn(async () => true),
      deleteProjectBranch: vi.fn(async () => undefined),
    };
    (internalsOf(harness.controller) as unknown as { gitService: typeof gitService }).gitService = gitService;
    const deleteRun = vi.spyOn(internalsOf<AppController>(harness.controller), "deleteRun");

    await expect(harness.controller.deleteProjectBranch(project.id, { branchName: "feature/busy", force: true })).rejects.toThrow(
      'Wait for the agent to finish before deleting the branch "feature/busy".',
    );

    expect(deleteRun).not.toHaveBeenCalled();
    expect(gitService.deleteProjectBranch).not.toHaveBeenCalled();
  });

  it.each([
    ["an orchestration child", { kind: "orchestration-task" }, "owned by an orchestration"],
    ["a validation review", { kind: "council-review" }, "Validation reviews are removed with the run they belong to"],
  ])("refuses to delete a branch linked to %s before changing Git", async (_label, overrides, message) => {
    const run = {
      id: "child-1",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "worktree",
      worktreePath: "C:/worktrees/child-1",
      branchName: "feature/owned",
      status: "completed",
      ...overrides,
    } as RunRecord;
    const harness = createHarness({
      getRun: vi.fn(() => run),
      listRunsForProject: vi.fn(() => [run]),
      getOrchestrationTaskByChildRunId: vi.fn((runId: string) => (runId === run.id && run.kind === "orchestration-task" ? { orchestrationId: "orch-1" } : null)),
      getOrchestration: vi.fn(() => ({ id: "orch-1", coordinatorRunId: "coordinator-1" })),
    });
    tempDirs.push(harness.logDir);
    const gitService = {
      getCurrentBranch: vi.fn(async () => "main"),
      hasLocalBranch: vi.fn(async () => true),
      isBranchMerged: vi.fn(async () => true),
      hasWorktreeGitMetadata: vi.fn(async () => true),
      releaseWorktreeBranch: vi.fn(async () => undefined),
      removeWorktree: vi.fn(async () => undefined),
      deleteProjectBranch: vi.fn(async () => undefined),
    };
    (internalsOf(harness.controller) as unknown as { gitService: typeof gitService }).gitService = gitService;

    await expect(harness.controller.deleteProjectBranch(project.id, { branchName: "feature/owned", force: true })).rejects.toThrow(message);

    expect(gitService.releaseWorktreeBranch).not.toHaveBeenCalled();
    expect(gitService.removeWorktree).not.toHaveBeenCalled();
    expect(gitService.deleteProjectBranch).not.toHaveBeenCalled();
  });

  it("generates a complete PR draft from the target-relative committed diff", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      modelId: model.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature/committed-change",
      prompt: "Implement the committed change",
      status: "completed",
    } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run) });
    const askModelForUtilityText = vi.fn<(
      cwd: string,
      context: unknown,
      input: { prompt: string },
    ) => Promise<string>>().mockResolvedValue(JSON.stringify({
        title: "Generated committed change",
        commitMessage: null,
        description: "## Summary\n\nCommitted change",
      }));
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      gitService: { getPullRequestContext: () => Promise<unknown> };
      resolveModelInvocationContext: () => Promise<unknown>;
      askModelForUtilityText: typeof askModelForUtilityText;
    };
    controllerInternals.gitService = {
      getPullRequestContext: vi.fn(async () => ({
        targetRef: "refs/heads/main",
        mergeBase: "base",
        commits: [{ hash: "abc123def456", subject: "Implement the committed change" }],
        hasOpenChanges: false,
        diff: "diff --git a/file.ts b/file.ts\n+committed change",
      })),
    };
    controllerInternals.resolveModelInvocationContext = vi.fn(async () => ({}));
    controllerInternals.askModelForUtilityText = askModelForUtilityText;

    await expect(harness.controller.suggestRunPullRequestDraft(run.id, "main")).resolves.toEqual({
      title: "Generated committed change",
      commitMessage: null,
      description: "## Summary\n\nCommitted change",
    });

    const prompt = askModelForUtilityText.mock.calls[0]?.[2].prompt ?? "";
    expect(askModelForUtilityText.mock.calls[0]?.[0]).toBe(project.repoPath);
    expect(askModelForUtilityText.mock.calls[0]?.[1]).toEqual({});
    expect(prompt).toContain("Committed PR diff against the target branch merge base:");
    expect(prompt).toContain("+committed change");
    expect(prompt).not.toContain("(empty diff)");
  });

  it("falls back to the generated PR title when an open-change draft omits its commit message", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      modelId: model.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature/open-change",
      prompt: "Implement the open change",
      status: "completed",
    } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run) });
    const askModelForUtilityText = vi.fn<(
      cwd: string,
      context: unknown,
      input: { prompt: string },
    ) => Promise<string>>().mockResolvedValue(JSON.stringify({
      title: "Generated open change",
      commitMessage: "",
      description: "## Summary\n\nOpen change",
    }));
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      gitService: { getPullRequestContext: () => Promise<unknown> };
      resolveModelInvocationContext: () => Promise<unknown>;
      askModelForUtilityText: typeof askModelForUtilityText;
    };
    controllerInternals.gitService = {
      getPullRequestContext: vi.fn(async () => ({
        targetRef: "refs/heads/main",
        mergeBase: "base",
        commits: [],
        hasOpenChanges: true,
        diff: "diff --git a/file.ts b/file.ts\n+open change",
      })),
    };
    controllerInternals.resolveModelInvocationContext = vi.fn(async () => ({}));
    controllerInternals.askModelForUtilityText = askModelForUtilityText;

    await expect(harness.controller.suggestRunPullRequestDraft(run.id, "main")).resolves.toEqual({
      title: "Generated open change",
      commitMessage: "Generated open change",
      description: "## Summary\n\nOpen change",
    });
    expect(askModelForUtilityText.mock.calls[0]?.[2].prompt).toContain(
      "Prospective PR diff, including open changes that BuildWarden will commit before publishing:",
    );
  });

  it("keeps publish options available when target-relative context cannot be resolved", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature/open-changes",
      prompt: "Publish changes",
      status: "completed",
    } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run) });
    const gitService = {
      listTargetBranches: vi.fn(async () => [] as string[]),
      getPullRequestContext: vi.fn(async () => {
        throw new Error("Target branch was not found.");
      }),
      hasChanges: vi.fn(async () => true),
    };
    const logControllerWarn = vi.fn();
    const controllerInternals = internalsOf(harness.controller) as unknown as {
      gitService: typeof gitService;
      logControllerWarn: typeof logControllerWarn;
    };
    controllerInternals.gitService = gitService;
    controllerInternals.logControllerWarn = logControllerWarn;

    await expect(harness.controller.getRunPublishOptions(run.id)).resolves.toMatchObject({
      defaultTargetBranch: project.baseBranch,
      defaultSourceBranch: run.branchName,
      defaultCommitMessage: "Publish changes",
      hasOpenChanges: true,
      suggestedTitle: "Publish changes",
      targetBranches: [],
    });
    expect(logControllerWarn).toHaveBeenCalledWith(
      "Could not resolve target-relative Git context for the publish dialog.",
      expect.objectContaining({ runId: run.id, targetBranch: project.baseBranch }),
    );
  });

  it("bypasses a cached forge request list for forced post-creation detection", async () => {
    const harness = createHarness();
    const empty = { provider: "github", webBaseUrl: "https://github.com/acme/repo", repoLabel: "acme/repo", items: [] } as const;
    const withRequest = {
      ...empty,
      items: [{
        provider: "github",
        number: 13,
        title: "New request",
        url: "https://github.com/acme/repo/pull/13",
        state: "open",
        draft: false,
        author: "author",
        sourceBranch: "feature",
        targetBranch: "main",
        createdAt: null,
        updatedAt: null,
      }],
    } as const;
    const forgeProvider = {
      listRequests: vi.fn().mockResolvedValueOnce(empty).mockResolvedValueOnce(withRequest),
    } as unknown as ProjectPrReviewProvider;
    const controller = internalsOf(harness.controller) as unknown as {
      loadProjectForgeRequests: (
        projectId: string,
        provider: ProjectPrReviewProvider,
        input: { state: "all" },
        bypassCache?: boolean,
      ) => Promise<{ items: readonly unknown[] }>;
    };

    expect((await controller.loadProjectForgeRequests(project.id, forgeProvider, { state: "all" })).items).toHaveLength(0);
    expect((await controller.loadProjectForgeRequests(project.id, forgeProvider, { state: "all" })).items).toHaveLength(0);
    expect((await controller.loadProjectForgeRequests(project.id, forgeProvider, { state: "all" }, true)).items).toHaveLength(1);
    expect(forgeProvider.listRequests).toHaveBeenCalledTimes(2);
  });

  it("relinks a terminal request to a newer open request on the same branch", async () => {
    vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature",
    } as RunRecord;
    const oldRequest = {
      sourceRepository: "acme/repo",
      provider: "github" as const,
      number: 13,
      title: "Closed request",
      url: "https://github.com/acme/repo/pull/13",
      state: "closed",
      draft: false,
      author: "author",
      sourceBranch: "feature",
      targetBranch: "main",
      createdAt: "2026-08-08T08:00:00.000Z",
      updatedAt: "2026-08-08T09:00:00.000Z",
    };
    const newRequest = {
      ...oldRequest,
      number: 14,
      title: "Replacement request",
      url: "https://github.com/acme/repo/pull/14",
      state: "open",
      createdAt: "2026-08-08T10:00:00.000Z",
      updatedAt: "2026-08-08T11:00:00.000Z",
    };
    const oldSummary = {
      ...oldRequest,
      state: "closed" as const,
      readiness: "closed" as const,
      mergeability: "unknown" as const,
      reviewDecision: "none" as const,
      headSha: "head-sha",
      checks: { completed: 0, total: 0, successful: 0, failed: 0, running: 0 },
      unresolvedThreadCount: 0,
      supportedActions: ["refresh", "open", "reopen"] as const,
      supportedMergeMethods: ["merge"] as const,
      lastSyncedAt: "2026-08-08T09:00:00.000Z",
      stale: false,
      syncError: null,
    };
    const saveRunForgeRequest = vi.fn();
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getRunSteps: vi.fn(() => []),
      getRunForgeRequestCache: vi.fn(() => ({
        runId: run.id,
        projectId: project.id,
        branchName: "feature",
        headSha: "head-sha",
        lastProbeAt: oldSummary.lastSyncedAt,
        negativeCacheUntil: null,
        summary: oldSummary,
        details: null,
        etag: null,
        lastModified: null,
        errorCount: 0,
        retryAfterAt: null,
      })),
      saveRunForgeRequest,
      saveRunForgeSyncError: vi.fn(() => null),
    });
    vi.spyOn(GitService.prototype, "getBranchCommitSha").mockResolvedValue("head-sha");
    const forgeProvider = {
      listRequests: vi.fn(async () => ({
        provider: "github" as const,
        webBaseUrl: "https://github.com/acme/repo",
        repoLabel: "acme/repo",
        items: [oldRequest, newRequest],
      })),
      getRequestStatus: vi.fn(async () => ({
        state: "open" as const,
        draft: false,
        mergeability: "mergeable" as const,
        reviewDecision: "none" as const,
        headSha: "head-sha",
        checks: [],
        unresolvedThreadCount: 0,
        supportedActions: ["refresh", "open", "mark-draft", "merge", "close"] as const,
        supportedMergeMethods: ["merge"] as const,
      })),
      getRequestDetails: vi.fn(async () => ({
        provider: "github" as const,
        webBaseUrl: "https://github.com/acme/repo",
        repoLabel: "acme/repo",
        request: {
          ...newRequest,
          description: "Replacement details",
          authorUser: null,
          labels: [],
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          commentCount: 0,
          reviewCommentCount: 0,
        },
        activity: [],
        commits: [],
        files: [],
        reviewThreads: [],
        warnings: [],
      })),
    } as unknown as ProjectPrReviewProvider;
    const internalController = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
    };
    internalController.createProjectPrReviewProvider = vi.fn(async () => forgeProvider);

    const result = await harness.controller.refreshRunForgeRequest(run.id);

    expect(result?.number).toBe(14);
    expect(forgeProvider.getRequestStatus).toHaveBeenCalledWith(expect.objectContaining({ prUrl: newRequest.url }));
    expect(forgeProvider.getRequestDetails).toHaveBeenCalledWith({ prUrl: newRequest.url });
    expect(saveRunForgeRequest).toHaveBeenCalledWith(
      run.id,
      project.id,
      "feature",
      "head-sha",
      expect.objectContaining({ number: 14, url: newRequest.url }),
      expect.objectContaining({ request: expect.objectContaining({ number: 14 }) }),
      expect.any(Object),
    );
  });

  it("keeps local runs associated with their recorded branch when the shared checkout changes", async () => {
    vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
    const run = {
      id: "run-local-branch-a",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature-a",
    } as RunRecord;
    const requestA = {
      sourceRepository: "acme/repo",
      provider: "github" as const,
      number: 16,
      title: "Request A",
      url: "https://github.com/acme/repo/pull/16",
      state: "open" as const,
      draft: false,
      author: "author",
      sourceBranch: "feature-a",
      targetBranch: "main",
      createdAt: "2026-08-08T08:00:00.000Z",
      updatedAt: "2026-08-08T09:00:00.000Z",
    };
    const requestB = {
      ...requestA,
      number: 17,
      title: "Request B",
      url: "https://github.com/acme/repo/pull/17",
      sourceBranch: "feature-b",
      updatedAt: "2026-08-08T10:00:00.000Z",
    };
    const incorrectlyLinkedSummary = {
      ...requestB,
      readiness: "ready" as const,
      mergeability: "mergeable" as const,
      reviewDecision: "none" as const,
      headSha: "sha-b",
      checks: { completed: 0, total: 0, successful: 0, failed: 0, running: 0 },
      unresolvedThreadCount: 0,
      supportedActions: ["refresh", "open", "mark-draft", "merge", "close"] as const,
      supportedMergeMethods: ["merge"] as const,
      lastSyncedAt: "2026-08-08T10:00:00.000Z",
      stale: false,
      syncError: null,
    };
    const saveRunForgeRequest = vi.fn();
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getRunSteps: vi.fn(() => []),
      getRunForgeRequestCache: vi.fn(() => ({
        runId: run.id,
        projectId: project.id,
        branchName: requestB.sourceBranch,
        headSha: "sha-b",
        lastProbeAt: incorrectlyLinkedSummary.lastSyncedAt,
        negativeCacheUntil: null,
        summary: incorrectlyLinkedSummary,
        details: null,
        etag: null,
        lastModified: null,
        errorCount: 0,
        retryAfterAt: null,
      })),
      saveRunForgeRequest,
      saveRunForgeSyncError: vi.fn(() => null),
    });
    const getBranchCommitSha = vi.spyOn(GitService.prototype, "getBranchCommitSha").mockResolvedValue("sha-a");
    const getHeadCommitSha = vi.spyOn(GitService.prototype, "getHeadCommitSha");
    const getCurrentBranch = vi.spyOn(GitService.prototype, "getCurrentBranch").mockResolvedValue(requestB.sourceBranch);
    const forgeProvider = {
      listRequests: vi.fn(async () => ({
        provider: "github" as const,
        webBaseUrl: "https://github.com/acme/repo",
        repoLabel: "acme/repo",
        items: [requestA, requestB],
      })),
      getRequestStatus: vi.fn(async () => ({
        state: "open" as const,
        draft: false,
        mergeability: "mergeable" as const,
        reviewDecision: "none" as const,
        headSha: "sha-a",
        checks: [],
        unresolvedThreadCount: 0,
        supportedActions: ["refresh", "open", "mark-draft", "merge", "close"] as const,
        supportedMergeMethods: ["merge"] as const,
      })),
      getRequestDetails: vi.fn(async () => ({
        provider: "github" as const,
        webBaseUrl: "https://github.com/acme/repo",
        repoLabel: "acme/repo",
        request: {
          ...requestA,
          description: "Request A details",
          authorUser: null,
          labels: [],
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          commentCount: 0,
          reviewCommentCount: 0,
        },
        activity: [],
        commits: [],
        files: [],
        reviewThreads: [],
        warnings: [],
      })),
    } as unknown as ProjectPrReviewProvider;
    const internalController = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
    };
    internalController.createProjectPrReviewProvider = vi.fn(async () => forgeProvider);

    const result = await harness.controller.refreshRunForgeRequest(run.id);

    expect(result).toMatchObject({ number: 16, sourceBranch: run.branchName, headSha: "sha-a" });
    expect(getBranchCommitSha).toHaveBeenCalledWith(project.repoPath, run.branchName);
    expect(getHeadCommitSha).not.toHaveBeenCalled();
    expect(getCurrentBranch).not.toHaveBeenCalled();
    expect(saveRunForgeRequest).toHaveBeenCalledWith(
      run.id,
      project.id,
      run.branchName,
      "sha-a",
      expect.objectContaining({ number: 16, url: requestA.url }),
      expect.objectContaining({ request: expect.objectContaining({ number: 16 }) }),
      expect.any(Object),
    );
  });

  it("prefers a newly created request URL over branch-based request priority", async () => {
    vi.spyOn(runForgeSource, "resolveRunForgeSourceRepository").mockResolvedValue("acme/repo");
    const run = {
      id: "run-created-request",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature",
    } as RunRecord;
    const baseBranchRequest = {
      sourceRepository: "acme/repo",
      provider: "github" as const,
      number: 13,
      title: "Existing request",
      url: "https://github.com/acme/repo/pull/13",
      state: "open" as const,
      draft: false,
      author: "author",
      sourceBranch: "feature",
      targetBranch: "main",
      createdAt: "2026-08-08T08:00:00.000Z",
      updatedAt: "2026-08-08T09:00:00.000Z",
    };
    const createdRequest = {
      ...baseBranchRequest,
      number: 14,
      title: "New release request",
      url: "https://github.com/acme/repo/pull/14",
      targetBranch: "release",
      createdAt: "2026-08-08T10:00:00.000Z",
      updatedAt: "2026-08-08T11:00:00.000Z",
    };
    const cachedSummary = {
      ...baseBranchRequest,
      readiness: "ready" as const,
      mergeability: "mergeable" as const,
      reviewDecision: "none" as const,
      headSha: "head-sha",
      checks: { completed: 0, total: 0, successful: 0, failed: 0, running: 0 },
      unresolvedThreadCount: 0,
      supportedActions: ["refresh", "open", "mark-draft", "merge", "close"] as const,
      supportedMergeMethods: ["merge"] as const,
      lastSyncedAt: "2026-08-08T09:00:00.000Z",
      stale: false,
      syncError: null,
    };
    const saveRunForgeRequest = vi.fn();
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getRunSteps: vi.fn(() => []),
      getRunForgeRequestCache: vi.fn(() => ({
        runId: run.id,
        projectId: project.id,
        branchName: run.branchName,
        headSha: "head-sha",
        lastProbeAt: cachedSummary.lastSyncedAt,
        negativeCacheUntil: null,
        summary: cachedSummary,
        details: null,
        etag: null,
        lastModified: null,
        errorCount: 0,
        retryAfterAt: null,
      })),
      saveRunForgeRequest,
      saveRunForgeSyncError: vi.fn(() => null),
    });
    vi.spyOn(GitService.prototype, "getBranchCommitSha").mockResolvedValue("head-sha");
    const forgeProvider = {
      listRequests: vi.fn(async () => ({
        provider: "github" as const,
        webBaseUrl: "https://github.com/acme/repo",
        repoLabel: "acme/repo",
        items: [baseBranchRequest, createdRequest],
      })),
      getRequestSummary: vi.fn(async () => createdRequest),
      getRequestStatus: vi.fn(async () => ({
        state: "open" as const,
        draft: false,
        mergeability: "mergeable" as const,
        reviewDecision: "none" as const,
        headSha: "head-sha",
        checks: [],
        unresolvedThreadCount: 0,
        supportedActions: ["refresh", "open", "mark-draft", "merge", "close"] as const,
        supportedMergeMethods: ["merge"] as const,
      })),
      getRequestDetails: vi.fn(async () => ({
        provider: "github" as const,
        webBaseUrl: "https://github.com/acme/repo",
        repoLabel: "acme/repo",
        request: {
          ...createdRequest,
          description: "New release request details",
          authorUser: null,
          labels: [],
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          commentCount: 0,
          reviewCommentCount: 0,
        },
        activity: [],
        commits: [],
        files: [],
        reviewThreads: [],
        warnings: [],
      })),
    } as unknown as ProjectPrReviewProvider;
    const internalController = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
      syncRunForgeRequest: (
        runId: string,
        force: boolean,
        includeDetails: boolean,
        preferredRequestUrl?: string,
      ) => Promise<RunRecord["forgeRequest"] | null>;
    };
    internalController.createProjectPrReviewProvider = vi.fn(async () => forgeProvider);

    const result = await internalController.syncRunForgeRequest(run.id, true, true, createdRequest.url);

    expect(result).toMatchObject({ number: 14, url: createdRequest.url, targetBranch: "release" });
    expect(forgeProvider.getRequestStatus).toHaveBeenCalledWith(expect.objectContaining({ prUrl: createdRequest.url }));
    expect(saveRunForgeRequest).toHaveBeenCalledWith(
      run.id,
      project.id,
      run.branchName,
      "head-sha",
      expect.objectContaining({ number: 14, url: createdRequest.url }),
      expect.objectContaining({ request: expect.objectContaining({ number: 14 }) }),
      expect.any(Object),
    );
  });

  it("reads the forge cache after entering the project sync queue", async () => {
    const run = {
      id: "run-queued-cache",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature",
    } as RunRecord;
    const getRunForgeRequestCache = vi.fn(() => null);
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getRunSteps: vi.fn(() => []),
      getRunForgeRequestCache,
      saveRunForgeNegativeProbe: vi.fn(),
      saveRunForgeSyncError: vi.fn(() => null),
    });
    vi.spyOn(GitService.prototype, "getBranchCommitSha").mockResolvedValue("head-sha");
    const forgeProvider = {
      listRequests: vi.fn(async () => ({
        provider: "github" as const,
        webBaseUrl: "https://github.com/acme/repo",
        repoLabel: "acme/repo",
        items: [],
      })),
    } as unknown as ProjectPrReviewProvider;
    const internalController = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
      serializeProjectForgeSync: <T>(projectId: string, operation: () => Promise<T>) => Promise<T>;
    };
    internalController.createProjectPrReviewProvider = vi.fn(async () => forgeProvider);
    const gate = deferred<void>();
    const blockingSync = internalController.serializeProjectForgeSync(project.id, () => gate.promise);

    const refresh = harness.controller.refreshRunForgeRequest(run.id);
    await Promise.resolve();
    expect(getRunForgeRequestCache).not.toHaveBeenCalled();

    gate.resolve();
    await blockingSync;
    await refresh;
    // The manual entry point also reads the outcome to report initial lookup errors.
    expect(getRunForgeRequestCache).toHaveBeenCalledTimes(2);
  });

  it("honors a persisted forge retry delay on non-forced syncs", async () => {
    const run = {
      id: "run-backed-off",
      projectId: project.id,
      workspaceVcs: "git",
      workspaceType: "local",
      worktreePath: project.repoPath,
      branchName: "feature",
    } as RunRecord;
    const cachedSummary = { number: 13 } as NonNullable<RunRecord["forgeRequest"]>;
    const retryAfterAt = new Date(Date.now() + 60_000).toISOString();
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getRunSteps: vi.fn(() => []),
      getRunForgeRequestCache: vi.fn(() => ({
        runId: run.id,
        projectId: project.id,
        branchName: run.branchName,
        headSha: "head-sha",
        lastProbeAt: null,
        negativeCacheUntil: null,
        summary: cachedSummary,
        details: null,
        etag: null,
        lastModified: null,
        errorCount: 1,
        retryAfterAt,
      })),
    });
    const internalController = internalsOf(harness.controller) as unknown as {
      syncRunForgeRequest: (runId: string, force: boolean, includeDetails: boolean) => Promise<RunRecord["forgeRequest"] | null>;
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
    };
    internalController.createProjectPrReviewProvider = vi.fn();

    await expect(internalController.syncRunForgeRequest(run.id, false, false)).resolves.toBe(cachedSummary);
    expect(internalController.createProjectPrReviewProvider).not.toHaveBeenCalled();

  });

  it("does not report a successful forge mutation as failed when refresh loses the association", async () => {
    const run = { id: "run-mutation", projectId: project.id } as RunRecord;
    const summary = {
      provider: "github",
      number: 13,
      title: "Request",
      url: "https://github.com/acme/repo/pull/13",
      state: "open",
      readiness: "ready",
      draft: false,
      mergeability: "mergeable",
      reviewDecision: "approved",
      author: "author",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "head-sha",
      checks: { completed: 1, total: 1, successful: 1, failed: 0, running: 0 },
      unresolvedThreadCount: 0,
      supportedActions: ["refresh", "open", "merge", "close"],
      supportedMergeMethods: ["merge"],
      updatedAt: null,
      lastSyncedAt: "2026-08-08T09:00:00.000Z",
      stale: false,
      syncError: null,
    } as NonNullable<RunRecord["forgeRequest"]>;
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getRunForgeRequestCache: vi.fn(() => ({ summary })),
    });
    const forgeProvider = {
      updateRequest: vi.fn(async () => ({ message: "updated", url: summary.url })),
      mergeRequest: vi.fn(async () => ({ message: "merged", url: summary.url })),
    } as unknown as ProjectPrReviewProvider;
    const internalController = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
      syncRunForgeRequest: (runId: string, force: boolean, includeDetails: boolean) => Promise<RunRecord["forgeRequest"] | null>;
    };
    internalController.createProjectPrReviewProvider = vi.fn(async () => forgeProvider);
    internalController.syncRunForgeRequest = vi.fn(async () => null);

    await expect(harness.controller.updateRunForgeRequest(run.id, { action: "close" })).resolves.toMatchObject({
      readiness: "unavailable",
      stale: true,
      syncError: "The request was updated, but its state could not be refreshed.",
    });
    await expect(harness.controller.mergeRunForgeRequest(run.id, { method: "merge", expectedHeadSha: "head-sha" })).resolves.toMatchObject({
      readiness: "unavailable",
      stale: true,
      syncError: "The request was merged, but its state could not be refreshed.",
    });
  });

  it("updates project-level request state without requiring a run association", async () => {
    const harness = createHarness();
    const readyStatus = {
      state: "open",
      draft: false,
      mergeability: "mergeable",
      reviewDecision: "approved",
      headSha: "head-sha",
      checks: [{
        id: "check-1",
        name: "Unit tests",
        status: "success",
        url: "https://ci.example/unit-tests",
        description: "test",
        startedAt: null,
        completedAt: null,
        durationMs: 8_000,
      }],
      unresolvedThreadCount: 0,
      supportedActions: ["refresh", "open", "mark-draft", "merge", "close"],
      supportedMergeMethods: ["merge", "squash"],
    } as const;
    const draftStatus = {
      ...readyStatus,
      draft: true,
      supportedActions: ["refresh", "open", "mark-ready", "merge", "close"],
    } as const;
    const closedStatus = {
      ...draftStatus,
      state: "closed",
      supportedActions: ["refresh", "open", "reopen"],
    } as const;
    const forgeProvider = {
      getRequestStatus: vi.fn()
        .mockResolvedValueOnce(readyStatus)
        .mockResolvedValueOnce(draftStatus)
        .mockResolvedValueOnce(draftStatus)
        .mockResolvedValueOnce(closedStatus),
      updateRequest: vi.fn(async () => ({ message: "updated" })),
    } as unknown as ProjectPrReviewProvider;
    const internalController = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
    };
    internalController.createProjectPrReviewProvider = vi.fn(async () => forgeProvider);
    const prUrl = "https://github.com/acme/repo/pull/17";

    await expect(harness.controller.updateProjectForgeRequest(project.id, {
      prUrl,
      action: "mark-draft",
      expectedHeadSha: "head-sha",
    })).resolves.toMatchObject({
      state: "open",
      draft: true,
      readiness: "pending",
      checks: { completed: 1, total: 1, successful: 1, failed: 0, running: 0 },
      checkRuns: [{ id: "check-1", name: "Unit tests", status: "success" }],
    });
    await expect(harness.controller.updateProjectForgeRequest(project.id, {
      prUrl,
      action: "close",
      expectedHeadSha: "head-sha",
    })).resolves.toMatchObject({ state: "closed", readiness: "closed" });

    expect(forgeProvider.updateRequest).toHaveBeenNthCalledWith(1, {
      prUrl,
      action: "mark-draft",
      expectedHeadSha: "head-sha",
    });
    expect(forgeProvider.updateRequest).toHaveBeenNthCalledWith(2, {
      prUrl,
      action: "close",
      expectedHeadSha: "head-sha",
    });
  });

  it("uses normalized readiness and expected HEAD validation for project-level merges", async () => {
    const harness = createHarness();
    const readyStatus = {
      state: "open",
      draft: false,
      mergeability: "mergeable",
      reviewDecision: "approved",
      headSha: "head-sha",
      checks: [],
      unresolvedThreadCount: 0,
      supportedActions: ["refresh", "open", "mark-draft", "merge", "close"],
      supportedMergeMethods: ["squash"],
    } as const;
    const mergedStatus = {
      ...readyStatus,
      state: "merged",
      supportedActions: ["refresh", "open"],
    } as const;
    const forgeProvider = {
      getRequestStatus: vi.fn().mockResolvedValueOnce(readyStatus).mockResolvedValueOnce(mergedStatus),
      mergeRequest: vi.fn(async () => ({ message: "merged" })),
    } as unknown as ProjectPrReviewProvider;
    const internalController = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
    };
    internalController.createProjectPrReviewProvider = vi.fn(async () => forgeProvider);
    const prUrl = "https://github.com/acme/repo/pull/17";

    await expect(harness.controller.mergeProjectForgeRequest(project.id, {
      prUrl,
      method: "squash",
      expectedHeadSha: "head-sha",
    })).resolves.toMatchObject({ state: "merged", readiness: "merged" });
    expect(forgeProvider.mergeRequest).toHaveBeenCalledWith({ prUrl, method: "squash", expectedHeadSha: "head-sha" });
  });

  it("keeps a successful project request mutation usable when its immediate refresh fails", async () => {
    const harness = createHarness();
    const currentStatus = {
      state: "open",
      draft: false,
      mergeability: "mergeable",
      reviewDecision: "approved",
      headSha: "head-sha",
      checks: [],
      unresolvedThreadCount: 0,
      supportedActions: ["refresh", "open", "mark-draft", "merge", "close"],
      supportedMergeMethods: ["merge"],
    } as const;
    const forgeProvider = {
      getRequestStatus: vi.fn().mockResolvedValueOnce(currentStatus).mockRejectedValueOnce(new Error("refresh unavailable")),
      updateRequest: vi.fn(async () => ({ message: "closed" })),
    } as unknown as ProjectPrReviewProvider;
    const internalController = internalsOf(harness.controller) as unknown as {
      createProjectPrReviewProvider: (projectId: string) => Promise<ProjectPrReviewProvider>;
    };
    internalController.createProjectPrReviewProvider = vi.fn(async () => forgeProvider);

    await expect(harness.controller.updateProjectForgeRequest(project.id, {
      prUrl: "https://github.com/acme/repo/pull/17",
      action: "close",
      expectedHeadSha: "head-sha",
    })).resolves.toMatchObject({
      state: "closed",
      readiness: "closed",
      supportedActions: ["refresh", "open", "reopen"],
    });
  });

  it("inherits full access only from the latest coordinator user turn", () => {
    expect(latestUserTurnUsedFullAccess([
      { metadataJson: JSON.stringify({ source: "user", commandType: "initial", yoloMode: true }) },
      { metadataJson: "{malformed" },
      { metadataJson: JSON.stringify({ source: "user", commandType: "goal" }) },
      { metadataJson: JSON.stringify({ source: "user", commandType: "follow-up", yoloMode: false }) },
    ])).toBe(false);

    expect(latestUserTurnUsedFullAccess([
      { metadataJson: JSON.stringify({ source: "user", commandType: "initial", yoloMode: false }) },
      { metadataJson: JSON.stringify({ source: "user", commandType: "follow-up", yoloMode: true }) },
    ])).toBe(true);
  });

  it("restores every persisted orchestration child execution setting", () => {
    expect(latestRunExecutionSettings([
      { metadataJson: JSON.stringify({ source: "user", commandType: "initial", yoloMode: false }) },
      { metadataJson: "{malformed" },
      {
        metadataJson: JSON.stringify({
          source: "orchestration",
          commandType: "initial",
          yoloMode: true,
          reasoningEffort: "high",
          anthropicEffort: "max",
          executionOptions: { reasoningEffort: "high", serviceTier: "priority", contextMode: "max" },
        }),
      },
    ])).toEqual({
      yoloMode: true,
      reasoningEffort: "high",
      anthropicEffort: "max",
      executionOptions: { reasoningEffort: "high", serviceTier: "priority", contextMode: "max" },
    });
  });

  it("inherits parent execution options while honoring explicit orchestration effort overrides", () => {
    expect(mergeOrchestrationExecutionOptions({
      reasoningEffort: "medium",
      anthropicEffort: "low",
      serviceTier: "priority",
      contextMode: "max",
    }, undefined)).toEqual({
      reasoningEffort: "medium",
      anthropicEffort: "low",
      serviceTier: "priority",
      contextMode: "max",
    });

    expect(mergeOrchestrationExecutionOptions({
      reasoningEffort: "medium",
      serviceTier: "priority",
    }, "high")).toEqual({
      reasoningEffort: "high",
      anthropicEffort: "high",
      serviceTier: "priority",
    });
  });

  it("uses the child's persisted Full Access setting for every task intent and recovery", () => {
    const parentEnabled = [
      { metadataJson: JSON.stringify({ source: "user", commandType: "initial", yoloMode: true }) },
    ];
    const childEnabled = [
      { metadataJson: JSON.stringify({ source: "orchestration", commandType: "initial", yoloMode: true }) },
    ];
    const childDisabled = [
      { metadataJson: JSON.stringify({ source: "orchestration", commandType: "initial", yoloMode: false }) },
    ];

    expect(resolveOrchestrationChildFullAccess("inspect", childEnabled, parentEnabled)).toBe(true);
    expect(resolveOrchestrationChildFullAccess("implement", childDisabled, parentEnabled)).toBe(false);
    expect(resolveOrchestrationChildFullAccess("inspect", [], parentEnabled)).toBe(false);
    expect(resolveOrchestrationChildFullAccess("implement", [], parentEnabled)).toBe(true);
  });

  it.each(["inherit", "supervised"] as const)("respects %s permissions on queued orchestration child follow-ups", async (permissionMode) => {
    const child = { id: "child-1", mode: "ask", modelId: model.id } as RunRecord;
    const orchestrationTask = {
      id: "orchestration-task-1",
      childRunId: child.id,
      permissionMode,
    } as OrchestrationTaskRecord;
    const message = {
      id: "message-1",
      orchestrationId: "orchestration-1",
      taskId: orchestrationTask.id,
      source: "coordinator",
      content: "Continue the inspection.",
      status: "queued",
      createdAt: "2026-01-01T00:00:00.000Z",
      deliveredAt: null,
    } as OrchestrationTaskMessageRecord;
    const updateMessage = vi.fn();
    const updateTask = vi.fn();
    const harness = createHarness({
      listOrchestrationTaskMessages: vi.fn(() => [message]),
      listPendingOrchestrationEffects: vi.fn(() => []),
      getRun: vi.fn(() => child),
      getRunSteps: vi.fn(() => [
        { metadataJson: JSON.stringify({ source: "orchestration", commandType: "initial", yoloMode: true }) },
      ]),
      updateOrchestrationTaskMessage: updateMessage,
      updateOrchestrationTask: updateTask,
      flushDurable: vi.fn(async () => undefined),
    });
    const followUp = vi.fn(async () => child);
    const internalController = internalsOf(harness.controller) as unknown as {
      deliverQueuedOrchestrationMessages: (task: OrchestrationTaskRecord, reserved?: boolean) => Promise<boolean>;
      followUpRunInternal: (
        runId: string,
        prompt: string,
        options?: { mode?: RunRecord["mode"]; modelId?: string; yoloMode?: boolean },
        metadata?: Record<string, unknown>,
      ) => Promise<RunRecord>;
    };
    internalController.followUpRunInternal = followUp;

    // Admission is covered by the real-database multi-coordinator tests.
    await expect(internalController.deliverQueuedOrchestrationMessages(orchestrationTask, true)).resolves.toBe(true);
    expect(followUp).toHaveBeenCalledWith(
      child.id,
      expect.stringContaining(message.content),
      { mode: "ask", modelId: model.id, yoloMode: permissionMode === "inherit" },
      expect.objectContaining({ orchestrationTaskId: orchestrationTask.id, orchestrationMessageIds: [message.id] }),
      { background: true },
    );
    expect(updateMessage).toHaveBeenCalledWith(message.id, "delivered");
    expect(updateTask).toHaveBeenLastCalledWith(orchestrationTask.id, expect.objectContaining({ status: "running" }));
  });

  it("cancels the durable orchestration when its coordinator run is cancelled", async () => {
    let orchestration: OrchestrationRecord = {
      id: "orchestration-1",
      projectId: project.id,
      coordinatorRunId: "coordinator-1",
      status: "active",
      teamSnapshot: {
        version: 1,
        maxConcurrentTasks: 3,
        maxTasksPerOrchestration: 12,
        models: [],
        roles: [],
      },
      wakeMode: "all-terminal",
      wakeTaskIds: ["orchestration-task-1"],
      lastEventSequence: 1,
      lastDeliveredSequence: 0,
      errorMessage: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      finishedAt: null,
    };
    let orchestrationTask: OrchestrationTaskRecord = {
      id: "orchestration-task-1",
      orchestrationId: orchestration.id,
      waveId: "wave-1",
      clientTaskId: "client-task-1",
      title: "Inspect the workspace",
      prompt: "Inspect the workspace.",
      roleId: "researcher",
      modelId: model.id,
      intent: "inspect",
      status: "running",
      childRunId: "child-1",
      retryOfTaskId: null,
      summary: null,
      errorMessage: null,
      attentionReason: null,
      adoptionStatus: "none",
      deferredUntil: null,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      startedAt: "2026-01-01T00:00:10.000Z",
      finishedAt: null,
    };
    const updateOrchestration = vi.fn((_id: string, input: Partial<OrchestrationRecord>) => {
      orchestration = { ...orchestration, ...input };
      return orchestration;
    });
    const updateOrchestrationTask = vi.fn((_id: string, input: Partial<OrchestrationTaskRecord>) => {
      orchestrationTask = { ...orchestrationTask, ...input };
      return orchestrationTask;
    });
    const flushDurable = vi.fn(async () => undefined);
    const harness = createHarness({
      getOrchestrationByCoordinatorRunId: vi.fn((runId: string) =>
        runId === orchestration.coordinatorRunId ? orchestration : null),
      getOrchestration: vi.fn(() => orchestration),
      // The child has no worker in this test; it already finished, so there is nothing left to stop.
      getRun: vi.fn((id: string) => ({ id, status: "completed" }) as RunRecord),
      getOrchestrationTask: vi.fn(() => orchestrationTask),
      findOrchestrationTask: vi.fn(() => orchestrationTask),
      listOrchestrationTasks: vi.fn(() => [orchestrationTask]),
      listOrchestrationTaskMessages: vi.fn(() => []),
      listPendingOrchestrationEffects: vi.fn(() => []),
      transaction: <T>(work: () => T) => work(),
      prepareOrchestrationRuntimeEffect: vi.fn((input: Parameters<BuildWardenDatabase["prepareOrchestrationRuntimeEffect"]>[0]) => ({
        ...input, id: "cancel-effect", status: "pending", attempts: 0, errorMessage: null, createdAt: "", updatedAt: "",
      })),
      updateOrchestrationEffect: vi.fn(),
      updateOrchestration,
      updateOrchestrationTask,
      appendOrchestrationEvent: vi.fn(),
      flushDurable,
    });
    tempDirs.push(harness.logDir);

    await harness.controller.cancelRun(orchestration.coordinatorRunId);

    expect(updateOrchestration).toHaveBeenCalledWith(orchestration.id, expect.objectContaining({
      status: "cancelled",
      finishedAt: expect.any(String),
    }));
    expect(updateOrchestrationTask).toHaveBeenCalledWith(orchestrationTask.id, expect.objectContaining({
      status: "cancelled",
      finishedAt: expect.any(String),
    }));
    expect(flushDurable).toHaveBeenCalled();
    expect(orchestration.status).toBe("cancelled");
    expect(orchestrationTask.status).toBe("cancelled");
  });

  it("does not create retries after an orchestration is terminal", async () => {
    const orchestration = {
      id: "orchestration-1",
      status: "completed",
      teamSnapshot: { maxTasksPerOrchestration: 12 },
    } as OrchestrationRecord;
    const completedTask = {
      id: "orchestration-task-1",
      orchestrationId: orchestration.id,
      status: "completed",
    } as OrchestrationTaskRecord;
    const createOrchestrationTask = vi.fn();
    const harness = createHarness({
      getOrchestrationTask: vi.fn(() => completedTask),
      getOrchestration: vi.fn(() => orchestration),
      createOrchestrationTask,
    });
    tempDirs.push(harness.logDir);

    await expect(harness.controller.retryOrchestrationTask(completedTask.id))
      .rejects.toThrow("Tasks cannot be retried while the orchestration is completed.");
    expect(createOrchestrationTask).not.toHaveBeenCalled();
  });

  it("serializes adoption decisions and re-reads task state inside the lock", async () => {
    const orchestration = {
      id: "orchestration-1",
      coordinatorRunId: "coordinator-1",
    } as OrchestrationRecord;
    let adoptionTask = {
      id: "orchestration-task-1",
      orchestrationId: orchestration.id,
      waveId: "wave-1",
      title: "Implementation",
      adoptionStatus: "proposed",
    } as OrchestrationTaskRecord;
    const firstFlush = deferred<void>();
    const updateOrchestrationTask = vi.fn((_taskId: string, input: Partial<OrchestrationTaskRecord>) => {
      adoptionTask = { ...adoptionTask, ...input };
      return adoptionTask;
    });
    const flushDurable = vi.fn()
      .mockImplementationOnce(() => firstFlush.promise)
      .mockResolvedValue(undefined);
    const appendOrchestrationEvent = vi.fn();
    const harness = createHarness({
      getOrchestrationTask: vi.fn(() => adoptionTask),
      getOrchestration: vi.fn(() => orchestration),
      getRun: vi.fn(() => ({ id: orchestration.coordinatorRunId, worktreePath: project.repoPath } as RunRecord)),
      getOrchestrationWave: vi.fn(() => ({ id: adoptionTask.waveId })),
      getOrchestrationAdoption: vi.fn(() => null),
      listOrchestrationTaskResults: vi.fn(() => []),
      updateOrchestrationTask,
      upsertOrchestrationAdoption: vi.fn(),
      appendOrchestrationEvent,
      flushDurable,
    });
    tempDirs.push(harness.logDir);

    const first = harness.controller.decideOrchestrationAdoption({ taskId: adoptionTask.id, decision: "reject" });
    const second = harness.controller.decideOrchestrationAdoption({ taskId: adoptionTask.id, decision: "reject" });
    await vi.waitFor(() => expect(flushDurable).toHaveBeenCalledTimes(1));
    expect(updateOrchestrationTask).toHaveBeenCalledTimes(1);

    firstFlush.resolve();
    await Promise.all([first, second]);

    expect(adoptionTask.adoptionStatus).toBe("rejected");
    expect(updateOrchestrationTask).toHaveBeenCalledTimes(1);
    expect(appendOrchestrationEvent).toHaveBeenCalledTimes(1);
  });

  it("refuses repository subfolders and BuildWarden run workspaces as projects", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    const root = mkdtempSync(join(tmpdir(), "buildwarden-add-project-"));
    tempDirs.push(root);
    const managedWorkspace = join(root, ".buildwarden-worktrees", "repo", "project-run-1");
    mkdirSync(managedWorkspace, { recursive: true });
    const subfolder = join(root, "repo", "packages");
    mkdirSync(subfolder, { recursive: true });
    const controller = internalsOf(harness.controller) as unknown as { gitService: { validateProject: (path: string) => Promise<unknown> } };
    controller.gitService.validateProject = vi.fn(async (path: string) => ({
      repoPath: path,
      repoRoot: join(root, "repo"),
      repoName: "packages",
      baseBranch: "main",
      isGitRepo: true,
      isWorktree: false,
      isDirty: false,
    }));

    await expect(harness.controller.addProject({ repoPath: managedWorkspace })).rejects.toThrow("BuildWarden created for a run");
    await expect(harness.controller.addProject({ repoPath: subfolder })).rejects.toThrow("inside the Git repository");
  });

  it("retries transient Windows worktree locks during run deletion", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceType: "worktree",
      workspaceVcs: "git",
      // Platform separators: run cleanup derives the generated branch name from the worktree folder.
      worktreePath: join("C:", "managed", "buildwarden-run-1"),
      branchName: "buildwarden-run-1",
    } as RunRecord;
    const removeWorktree = vi.fn()
      .mockRejectedValueOnce(new Error("filesystem removal failed: EBUSY: resource busy or locked"))
      .mockResolvedValueOnce(undefined);
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    const controller = internalsOf(harness.controller) as unknown as {
      gitService: { removeWorktree: typeof removeWorktree };
      deleteRunResources: (repoPath: string, run: RunRecord, context: "run" | "project") => Promise<void>;
    };
    controller.gitService.removeWorktree = removeWorktree;

    await controller.deleteRunResources(project.repoPath, run, "run");

    expect(removeWorktree).toHaveBeenCalledTimes(2);
    expect(removeWorktree).toHaveBeenLastCalledWith(project.repoPath, run.worktreePath, run.branchName, undefined);
  });

  it("marks a running run stopped when its deletion cleanup fails", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      status: "running",
      workspaceType: "worktree",
      workspaceVcs: "git",
      worktreePath: join("C:", "managed", "buildwarden-run-1"),
      branchName: "buildwarden-run-1",
    } as RunRecord;
    let status: RunRecord["status"] = "running";
    const updateRunStatus = vi.fn((_runId: string, next: RunRecord["status"]) => { status = next; });
    const harness = createHarness({ getRun: vi.fn(() => ({ ...run, status })), updateRunStatus, appendRunStep: vi.fn(() => ({ id: "step-1" })) });
    tempDirs.push(harness.logDir);
    const controller = internalsOf(harness.controller) as unknown as {
      gitService: Record<string, unknown>;
      deleteRunResources: (repoPath: string, run: RunRecord, context: "run" | "project") => Promise<void>;
    };
    controller.gitService.removeWorktree = vi.fn().mockRejectedValue(new Error("EPERM: operation not permitted"));
    controller.gitService.isWorktreeRegistered = vi.fn(async () => true);
    controller.gitService.hasWorktreeGitMetadata = vi.fn(async () => true);
    controller.gitService.hasLocalBranch = vi.fn(async () => true);
    vi.useFakeTimers();
    try {
      const deletion = expect(controller.deleteRunResources(project.repoPath, run, "run")).rejects.toThrow("EPERM");
      await vi.runAllTimersAsync();
      await deletion;
    } finally {
      vi.useRealTimers();
    }

    expect(updateRunStatus).toHaveBeenCalledWith("run-1", "cancelled", expect.objectContaining({ errorMessage: expect.any(String) }));
    expect(status).toBe("cancelled");
  });

  it("refuses a new turn while the run's deletion cleanup is under way, and allows one after it failed", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      status: "completed",
      workspaceType: "worktree",
      workspaceVcs: "git",
      worktreePath: join("C:", "managed", "buildwarden-run-1"),
      branchName: "buildwarden-run-1",
    } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run), appendRunStep: vi.fn(() => ({ id: "step-1" })) });
    tempDirs.push(harness.logDir);
    const controller = internalsOf(harness.controller) as unknown as {
      gitService: Record<string, unknown>;
      deleteRunResources: (repoPath: string, run: RunRecord, context: "run" | "project") => Promise<void>;
      beginRunStart: (runId: string) => Disposable;
    };
    let failCleanup!: (error: Error) => void;
    controller.gitService.removeWorktree = vi.fn(() => new Promise((_resolve, reject) => { failCleanup = reject; }));
    controller.gitService.isWorktreeRegistered = vi.fn(async () => true);
    controller.gitService.hasWorktreeGitMetadata = vi.fn(async () => true);
    controller.gitService.hasLocalBranch = vi.fn(async () => true);

    const deletion = controller.deleteRunResources(project.repoPath, run, "project").catch((error: unknown) => error);
    await vi.waitFor(() => expect(controller.gitService.removeWorktree).toHaveBeenCalled());
    expect(() => controller.beginRunStart("run-1")).toThrow("The run is being deleted.");

    failCleanup(new Error("invalid argument"));
    await deletion;
    using start = controller.beginRunStart("run-1");
    expect(start).toBeDefined();
  });

  it("keeps a user-named run branch and honors preserveBranch during run deletion", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceType: "worktree",
      workspaceVcs: "git",
      worktreePath: join("C:", "managed", "buildwarden-run-1"),
      branchName: "feature/published",
    } as RunRecord;
    const removeWorktree = vi.fn().mockResolvedValue(undefined);
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    const controller = internalsOf(harness.controller) as unknown as {
      gitService: { removeWorktree: typeof removeWorktree };
      deleteRunResources: (
        repoPath: string,
        run: RunRecord,
        context: "run" | "project",
        options?: { preserveBranch?: boolean },
      ) => Promise<void>;
    };
    controller.gitService.removeWorktree = removeWorktree;

    await controller.deleteRunResources(project.repoPath, run, "run");
    await controller.deleteRunResources(project.repoPath, { ...run, branchName: "buildwarden-run-1" }, "run", { preserveBranch: true });

    expect(removeWorktree).toHaveBeenNthCalledWith(1, project.repoPath, run.worktreePath, undefined, undefined);
    expect(removeWorktree).toHaveBeenNthCalledWith(2, project.repoPath, run.worktreePath, undefined, undefined);
  });

  it("does not expose Git command details when a worktree summary fails", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "buildwarden-summary-error-"));
    tempDirs.push(workspacePath);
    const run = {
      id: "run-summary-error",
      projectId: project.id,
      workspaceType: "local",
      workspaceVcs: "git",
      worktreePath: workspacePath,
      branchName: "main",
    } as RunRecord;
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getRunSteps: vi.fn(() => []),
    });
    tempDirs.push(harness.logDir);
    const getDiffSummary = vi.fn().mockRejectedValue(new Error(`git failed in ${workspacePath}`));
    (internalsOf(harness.controller) as unknown as { gitService: { getDiffSummary: typeof getDiffSummary } }).gitService.getDiffSummary = getDiffSummary;

    const result = await harness.controller.getRunWorktreeDiffSummary(run.id);

    expect(result).toEqual({
      summary: { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0 },
      worktreeUnavailable: true,
      diffUnavailableReason: "The Git workspace is no longer available.",
    });
  });

  it("coalesces concurrent worktree summaries for the same path", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "buildwarden-summary-coalesce-"));
    tempDirs.push(workspacePath);
    const run = {
      id: "run-summary-coalesce",
      projectId: project.id,
      workspaceType: "local",
      workspaceVcs: "git",
      worktreePath: workspacePath,
      branchName: "main",
    } as RunRecord;
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getRunSteps: vi.fn(() => []),
    });
    tempDirs.push(harness.logDir);
    const summaryRequest = deferred<Awaited<ReturnType<GitService["getDiffSummary"]>>>();
    const getDiffSummary = vi.fn(() => summaryRequest.promise);
    (internalsOf(harness.controller) as unknown as { gitService: { getDiffSummary: typeof getDiffSummary } }).gitService.getDiffSummary = getDiffSummary;

    const first = harness.controller.getRunWorktreeDiffSummary(run.id);
    const second = harness.controller.getRunWorktreeDiffSummary(run.id);
    expect(getDiffSummary).toHaveBeenCalledTimes(1);

    const summary = { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0 };
    summaryRequest.resolve(summary);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { summary, worktreeUnavailable: false },
      { summary, worktreeUnavailable: false },
    ]);

    await harness.controller.getRunWorktreeDiffSummary(run.id);
    expect(getDiffSummary).toHaveBeenCalledTimes(2);
  });

  it("automatically completes an orchestration after its delivered terminal wave is summarized", async () => {
    const orchestration = {
      id: "orchestration-1",
      projectId: project.id,
      coordinatorRunId: "coordinator-1",
      status: "active",
      teamSnapshot: {
        version: 1,
        maxConcurrentTasks: 3,
        maxTasksPerOrchestration: 12,
        models: [],
        roles: [],
      },
      wakeMode: null,
      wakeTaskIds: [],
      lastEventSequence: 4,
      lastDeliveredSequence: 4,
      errorMessage: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      finishedAt: null,
    } satisfies OrchestrationRecord;
    const completedTask = {
      id: "orchestration-task-1",
      orchestrationId: orchestration.id,
      waveId: "wave-1",
      clientTaskId: "client-task-1",
      title: "Inspect the workspace",
      prompt: "Inspect the workspace.",
      roleId: "researcher",
      modelId: model.id,
      intent: "inspect",
      status: "completed",
      childRunId: "child-1",
      retryOfTaskId: null,
      summary: "Inspection complete.",
      errorMessage: null,
      attentionReason: null,
      adoptionStatus: "none",
      deferredUntil: null,
      inputTokens: 100,
      outputTokens: 20,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      startedAt: "2026-01-01T00:00:10.000Z",
      finishedAt: "2026-01-01T00:01:00.000Z",
    } satisfies OrchestrationTaskRecord;
    const updateOrchestration = vi.fn();
    const appendOrchestrationEvent = vi.fn();
    const harness = createHarness({
      getOrchestrationByCoordinatorRunId: vi.fn(() => orchestration),
      getOrchestration: vi.fn(() => orchestration),
      listOrchestrationTasks: vi.fn(() => [completedTask]),
      listOrchestrationEvents: vi.fn(() => []),
      listPendingOrchestrationEffects: vi.fn(() => []),
      listRunSubagentStates: vi.fn(() => []),
      flushDurable: vi.fn(async () => undefined),
      updateOrchestration,
      appendOrchestrationEvent,
    });
    tempDirs.push(harness.logDir);

    await (internalsOf(harness.controller) as unknown as {
      handleOrchestrationCoordinatorTurnTerminal: (runId: string) => Promise<void>;
    }).handleOrchestrationCoordinatorTurnTerminal(orchestration.coordinatorRunId);

    expect(updateOrchestration).toHaveBeenCalledWith(orchestration.id, expect.objectContaining({
      status: "completed",
      wakeMode: null,
      wakeTaskIds: [],
    }));
    expect(appendOrchestrationEvent).toHaveBeenCalledWith(expect.objectContaining({
      orchestrationId: orchestration.id,
      type: "completed",
    }));
  });

  it("satisfies an attention wake after every selected task completes successfully", () => {
    const orchestration = {
      status: "waiting",
      wakeMode: "attention",
      wakeTaskIds: ["task-1", "task-2"],
    } as OrchestrationRecord;
    const tasks = [
      { id: "task-1", status: "completed" },
      { id: "task-2", status: "completed" },
      { id: "unrelated-task", status: "running" },
    ] as OrchestrationTaskRecord[];
    const harness = createHarness();
    tempDirs.push(harness.logDir);

    const satisfied = (internalsOf(harness.controller) as unknown as {
      orchestrationWakeSatisfied: (
        currentOrchestration: OrchestrationRecord,
        currentTasks: OrchestrationTaskRecord[],
      ) => boolean;
    }).orchestrationWakeSatisfied(orchestration, tasks);

    expect(satisfied).toBe(true);
  });

  it("keeps an attention wake waiting while a selected task is still active", () => {
    const orchestration = {
      status: "waiting",
      wakeMode: "attention",
      wakeTaskIds: ["task-1", "task-2"],
    } as OrchestrationRecord;
    const tasks = [
      { id: "task-1", status: "completed" },
      { id: "task-2", status: "running" },
    ] as OrchestrationTaskRecord[];
    const harness = createHarness();
    tempDirs.push(harness.logDir);

    const satisfied = (internalsOf(harness.controller) as unknown as {
      orchestrationWakeSatisfied: (
        currentOrchestration: OrchestrationRecord,
        currentTasks: OrchestrationTaskRecord[],
      ) => boolean;
    }).orchestrationWakeSatisfied(orchestration, tasks);

    expect(satisfied).toBe(false);
  });

  it("notifies host services after a run is deleted", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceType: "local",
      workspaceVcs: "git",
      worktreePath: project.repoPath,
      branchName: "main",
    } as RunRecord;
    const deleteRun = vi.fn();
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getChatsForRun: vi.fn(() => []),
      deleteProviderSessionRuntime: vi.fn(),
      deleteRun,
    });
    tempDirs.push(harness.logDir);

    await harness.controller.deleteRun(run.id);

    expect(deleteRun).toHaveBeenCalledWith(run.id);
    expect(harness.lifecycle.onRunDeleted).toHaveBeenCalledWith(run.id);
  });

  it("continues post-delete cleanup when a run lifecycle callback throws", async () => {
    const run = {
      id: "run-1",
      projectId: project.id,
      workspaceType: "local",
      workspaceVcs: "git",
      worktreePath: project.repoPath,
      branchName: "main",
    } as RunRecord;
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getChatsForRun: vi.fn(() => []),
      deleteProviderSessionRuntime: vi.fn(),
      deleteRun: vi.fn(),
    });
    tempDirs.push(harness.logDir);
    harness.settings.selectedRunId = run.id;
    harness.lifecycle.onRunDeleted.mockImplementation(() => {
      throw new Error("cleanup failed");
    });

    await expect(harness.controller.deleteRun(run.id)).resolves.toBeUndefined();

    expect(harness.calls.deleteSetting).toHaveBeenCalledWith("selectedRunId");
    expect(harness.calls.setSetting).toHaveBeenCalledWith("selectedProjectId", project.id);
  });

  it.each(["EBUSY", "EPERM"])("finishes run resource and state cleanup when a chat workspace fails with %s", async (code) => {
    const run = { id: "run-1", projectId: project.id } as RunRecord;
    const cleanup = vi.spyOn(chatWorkspace, "removeChatWorkspace").mockRejectedValue(Object.assign(new Error("Workspace locked"), { code }));
    const harness = createHarness({
      getRun: vi.fn(() => run),
      getChatsForRun: vi.fn(() => [{ id: "chat-1" }, { id: "chat-2" }]),
      deleteProviderSessionRuntime: vi.fn(),
      deleteRun: vi.fn(),
    });
    tempDirs.push(harness.logDir);
    harness.settings.selectedRunId = run.id;
    const resources = vi.spyOn(internalsOf(harness.controller) as unknown as {
      deleteRunResources: (repoPath: string, run: RunRecord, context: string) => Promise<void>;
    }, "deleteRunResources").mockResolvedValue();
    try {
      await expect(harness.controller.deleteRun(run.id)).resolves.toBeUndefined();
      expect(cleanup).toHaveBeenCalledTimes(2);
      expect(resources).toHaveBeenCalledWith(project.repoPath, run, "run", {});
      expect(harness.db.deleteProviderSessionRuntime).not.toHaveBeenCalled();
      expect(harness.db.deleteRun).toHaveBeenCalledWith(run.id);
      expect(harness.lifecycle.onRunDeleted).toHaveBeenCalledWith(run.id);
      expect(harness.calls.deleteSetting).toHaveBeenCalledWith("selectedRunId");
    } finally {
      cleanup.mockRestore();
      resources.mockRestore();
    }
  });

  it("migrates the former run base into the single project base branch", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    harness.settings[APP_SETTING_KEYS.projectRunDefaults] = JSON.stringify({
      [project.id]: { mode: "code", workspaceType: "worktree", baseBranch: "release/next", modelId: "" },
    });

    await harness.controller.migrateProjectBaseBranches();

    expect(harness.calls.updateProjectBaseBranch).toHaveBeenCalledWith(project.id, "release/next");
    expect(JSON.parse(harness.settings[APP_SETTING_KEYS.projectRunDefaults]!)).toEqual({
      [project.id]: { mode: "code", workspaceType: "worktree", modelId: "" },
    });
    expect(harness.settings[APP_SETTING_KEYS.projectBaseBranchMigrationVersion]).toBe("1");
  });

  it("finishes the base-branch migration when a project's repository cannot be read", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    const validate = vi.spyOn(GitService.prototype, "validateProject").mockRejectedValue(new Error("Cannot use simple-git on a directory that does not exist"));
    try {
      await harness.controller.migrateProjectBaseBranches();

      expect(validate).toHaveBeenCalledWith(project.repoPath);
      expect(harness.calls.updateProjectBaseBranch).not.toHaveBeenCalled();
      expect(harness.settings[APP_SETTING_KEYS.projectBaseBranchMigrationVersion]).toBe("1");
    } finally {
      validate.mockRestore();
    }
  });

  it("retains legacy base-branch settings and retries after a project migration fails", async () => {
    const harness = createHarness({
      updateProjectBaseBranch: vi.fn(() => {
        throw new Error("database unavailable");
      }),
    });
    tempDirs.push(harness.logDir);
    const legacySettings = JSON.stringify({
      [project.id]: { mode: "code", workspaceType: "worktree", baseBranch: "release/next", modelId: "" },
    });
    harness.settings[APP_SETTING_KEYS.projectRunDefaults] = legacySettings;

    await expect(harness.controller.migrateProjectBaseBranches()).rejects.toThrow("Could not migrate the base branch for 1 project.");

    expect(harness.settings[APP_SETTING_KEYS.projectRunDefaults]).toBe(legacySettings);
    expect(harness.settings[APP_SETTING_KEYS.projectBaseBranchMigrationVersion]).toBeUndefined();
  });

  it("serializes project base-branch updates in request order", async () => {
    const harness = createMutableProjectHarness();
    tempDirs.push(harness.logDir);
    const firstBranchList = deferred<string[]>();
    const listTargetBranches = vi
      .spyOn(GitService.prototype, "listTargetBranches")
      .mockImplementationOnce(() => firstBranchList.promise)
      .mockResolvedValue(["main", "release/next", "develop"]);

    const firstUpdate = harness.controller.updateProjectBaseBranch(project.id, "release/next");
    await vi.waitFor(() => expect(listTargetBranches).toHaveBeenCalledTimes(1));
    const secondUpdate = harness.controller.updateProjectBaseBranch(project.id, "develop");
    await Promise.resolve();

    expect(listTargetBranches).toHaveBeenCalledTimes(1);
    firstBranchList.resolve(["main", "release/next", "develop"]);
    await Promise.all([firstUpdate, secondUpdate]);

    expect(harness.getCurrentProject().baseBranch).toBe("develop");
  });

  it("rechecks the latest base branch before a queued rename", async () => {
    const harness = createMutableProjectHarness();
    tempDirs.push(harness.logDir);
    const branchList = deferred<string[]>();
    vi.spyOn(GitService.prototype, "listTargetBranches").mockReturnValue(branchList.promise);
    const renameProjectBranch = vi.spyOn(GitService.prototype, "renameProjectBranch").mockResolvedValue(undefined);

    const update = harness.controller.updateProjectBaseBranch(project.id, "release/next");
    await vi.waitFor(() => expect(GitService.prototype.listTargetBranches).toHaveBeenCalledTimes(1));
    const rename = harness.controller.renameProjectBranch(project.id, {
      oldName: "release/next",
      newName: "release/renamed",
    });
    branchList.resolve(["main", "release/next"]);

    await update;
    await expect(rename).rejects.toThrow("Choose a different project base branch");
    expect(renameProjectBranch).not.toHaveBeenCalled();
  });

  it("rechecks the latest base branch before a queued deletion", async () => {
    const harness = createMutableProjectHarness();
    tempDirs.push(harness.logDir);
    const branchList = deferred<string[]>();
    vi.spyOn(GitService.prototype, "listTargetBranches").mockReturnValue(branchList.promise);
    const deleteProjectBranch = vi.spyOn(GitService.prototype, "deleteProjectBranch").mockResolvedValue(undefined);

    const update = harness.controller.updateProjectBaseBranch(project.id, "release/next");
    await vi.waitFor(() => expect(GitService.prototype.listTargetBranches).toHaveBeenCalledTimes(1));
    const deletion = harness.controller.deleteProjectBranch(project.id, {
      branchName: "release/next",
      force: false,
    });
    branchList.resolve(["main", "release/next"]);

    await update;
    await expect(deletion).rejects.toThrow("Choose a different project base branch");
    expect(deleteProjectBranch).not.toHaveBeenCalled();
  });

  it("validates, persists, reads, and clears network proxy credentials", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);

    await expect(harness.controller.saveNetworkProxySettings({ enabled: true, protocol: "http", host: "", port: "8080", username: "" })).rejects.toThrow("host");
    await expect(harness.controller.saveNetworkProxySettings({ enabled: true, protocol: "http", host: "proxy", port: "", username: "" })).rejects.toThrow("port");
    await expect(harness.controller.saveNetworkProxySettings({ enabled: true, protocol: "http", host: "proxy", port: "0", username: "" })).rejects.toThrow("whole number");
    await expect(harness.controller.saveNetworkProxySettings({ enabled: true, protocol: "http", host: "bad host", port: "80", username: "" })).rejects.toThrow("spaces");
    await expect(harness.controller.saveNetworkProxySettings({ enabled: true, protocol: "http", host: "proxy", port: "80", username: "bad\nname" })).rejects.toThrow("line breaks");

    const saved = await harness.controller.saveNetworkProxySettings({
      enabled: true,
      protocol: "https",
      host: " proxy.example ",
      port: " 443 ",
      username: " user ",
      password: "secret",
    });
    expect(saved).toMatchObject({ enabled: true, protocol: "https", host: "proxy.example", port: "443", username: "user" });
    expect(harness.secrets.saveSecret).toHaveBeenCalledWith("app:network-proxy-password", "secret");

    await harness.controller.saveNetworkProxySettings({
      enabled: false,
      protocol: "http",
      host: "",
      port: "",
      username: "",
      clearSavedPassword: true,
    });
    expect(harness.secrets.deleteSecret).toHaveBeenCalledWith("app:network-proxy-password");
  });

  it("updates selection and normalizes project ordering", async () => {
    const other = { ...project, id: "project-2" };
    const harness = createHarness({ listProjects: vi.fn(() => [project, other]) });
    tempDirs.push(harness.logDir);

    await harness.controller.selectProject(project.id);
    expect(harness.db.touchProject).toHaveBeenCalledWith(project.id);
    expect(harness.calls.deleteSetting).toHaveBeenCalledTimes(2);
    await harness.controller.reorderProjects([other.id, other.id, "missing", project.id]);
    expect(JSON.parse(harness.settings.projectOrder ?? "[]")).toEqual([other.id, project.id]);

    const empty = createHarness({ listProjects: vi.fn(() => []) });
    tempDirs.push(empty.logDir);
    await expect(empty.controller.reorderProjects(["missing"])).rejects.toThrow("valid projects");
  });

  it("links work to the issue it was started for and names issue branches after it", async () => {
    const run = { id: "run-1", projectId: project.id, workspaceVcs: "git", branchName: "buildwarden-run-1", worktreePath: "C:\\repo-run", prompt: "Fix it", modelId: model.id } as RunRecord;
    const harness = createHarness({ getRun: vi.fn(() => run) });
    tempDirs.push(harness.logDir);
    const forgeIssue = { projectId: project.id, provider: "github" as const, number: 183, url: "https://github.com/acme/widgets/issues/183", title: "Default test runs must be headless" };

    await harness.controller.createProjectTask(project.id, { title: "#183", prompt: "Fix", forgeIssue });
    // A malformed reference from a client must not fail the task it came with.
    await expect(harness.controller.createProjectTask(project.id, { title: "Other", prompt: "Fix", forgeIssue: { number: "183" } as never })).resolves.toMatchObject({ title: "Other" });
    const stored = JSON.parse(harness.settings[APP_SETTING_KEYS.projectForgeIssueLinks] ?? "{}") as Record<string, unknown[]>;
    expect(stored[project.id]).toEqual([expect.objectContaining({ kind: "task", issueNumber: 183, taskId: task.id, issueUrl: forgeIssue.url })]);

    harness.settings[APP_SETTING_KEYS.projectForgeIssueLinks] = JSON.stringify({
      [project.id]: [{ kind: "run", issueNumber: 183, issueUrl: forgeIssue.url, issueTitle: forgeIssue.title, runId: run.id, createdAt: "2026-11-11T00:00:00.000Z" }],
    });
    const askModel = vi.spyOn(utilityTextGeneration, "generateUtilityText");
    await expect(harness.controller.suggestRunBranchName(run.id)).resolves.toBe("issue/183-default-test-runs-must-be-headless");
    expect(askModel).not.toHaveBeenCalled();
  });

  it("validates and delegates task, model, note, and visibility operations", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);

    await expect(harness.controller.createProjectTask(project.id, { title: " ", prompt: "prompt" })).rejects.toThrow("title");
    await expect(harness.controller.createProjectTask(project.id, { title: "title", prompt: " " })).rejects.toThrow("prompt");
    await expect(harness.controller.createProjectTask(project.id, { title: "title", prompt: "prompt", attachments: [{ fileName: "", mimeType: "image/png", dataBase64: "AA==" }] })).rejects.toThrow("file name");
    const attachment = { fileName: "design.png", mimeType: "image/png", dataBase64: "AA==" };
    await expect(harness.controller.createProjectTask(project.id, { title: " Title ", prompt: " Prompt ", attachments: [attachment] })).resolves.toMatchObject({ title: "Title", prompt: "Prompt", attachments: [attachment] });
    await expect(harness.controller.updateProjectTask(task.id, { title: " Updated " })).resolves.toMatchObject({ title: "Updated", prompt: task.prompt });
    await expect(harness.controller.updateProjectTask(task.id, { status: "in_progress" })).resolves.toMatchObject({ status: "in_progress" });
    await expect(harness.controller.updateProjectTask(task.id, { attachments: [attachment] })).resolves.toMatchObject({ attachments: [attachment] });
    await expect(harness.controller.updateProjectTask(task.id, { status: "invalid" as "open" })).rejects.toThrow("Unsupported");
    await expect(harness.controller.updateProjectTask(task.id, { title: " " })).rejects.toThrow("title");
    await expect(harness.controller.updateProjectTask(task.id, { prompt: " " })).rejects.toThrow("prompt");
    await harness.controller.deleteProjectTask(task.id);

    await expect(harness.controller.addModel({ providerAccountId: provider.id, modelId: "gpt-5", displayName: "GPT-5", capabilities: {}, config: {} })).resolves.toMatchObject({ modelId: "gpt-5" });
    await harness.controller.deleteModel(model.id);
    await expect(harness.controller.addRunNote("run-1", { content: "note" })).resolves.toMatchObject({ content: "note" });
    await harness.controller.updateRunNote("note-1", { status: "closed" });
    await harness.controller.deleteRunNote("note-1");
    await expect(harness.controller.setRunListVisibility("run-1", "for-later")).resolves.toMatchObject({ listVisibility: "for-later" });
    await expect(harness.controller.setRunListVisibility("run-1", "invalid" as "default")).rejects.toThrow("Unsupported");
  });

  it("handles ordinary settings, worktree path validation, snapshots, and log sizes", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    writeFileSync(join(harness.logDir, "one.log"), "12345");

    await harness.controller.setAppSetting("theme", "dark");
    await harness.controller.setAppSetting("worktreeRootOverride", " ");
    await expect(harness.controller.setAppSetting("worktreeRootOverride", "relative/path")).rejects.toThrow("absolute");
    const paths = await harness.controller.getAppPaths();
    expect(paths.logDirectorySize).toMatchObject({ totalBytes: 5, fileCount: 1, unreadableEntryCount: 0 });
    await expect(harness.controller.getSnapshot()).resolves.toMatchObject({ projects: [] });
    await expect(harness.controller.refreshSnapshot()).resolves.toMatchObject({ projects: [] });
  });

  it("summarizes and deletes chats that reference a model", async () => {
    const targets = {
      runIds: [],
      chatIds: ["chat-1"],
      projectInsightIds: [],
      projectLabThreadIds: [],
      projectLoopIds: [],
      orchestrationIds: [],
      automationIds: [],
    };
    const emptyTargets = { ...targets, chatIds: [] };
    const getModelDeletionTargets = vi.fn()
      .mockReturnValueOnce(targets)
      .mockReturnValueOnce(targets)
      .mockReturnValueOnce(emptyTargets);
    const deleteChatRow = vi.fn();
    const deleteModelRow = vi.fn();
    const harness = createHarness({
      getModelDeletionTargets,
      getChat: vi.fn(() => ({ id: "chat-1", runId: null })),
      deleteProviderSessionRuntime: vi.fn(),
      deleteChat: deleteChatRow,
      deleteModel: deleteModelRow,
    });
    tempDirs.push(harness.logDir);
    harness.settings[APP_SETTING_KEYS.projectRunDefaults] = JSON.stringify({
      [project.id]: {
        modelId: model.id,
        worktreeModelIds: [model.id],
        modelConfigurations: { [model.id]: { effort: "high", executionMode: "auto" } },
      },
    });
    harness.settings[APP_SETTING_KEYS.orchestrationTeam] = JSON.stringify({
      version: 1,
      maxConcurrentTasks: 3,
      maxTasksPerOrchestration: 12,
      models: [{ modelId: model.id, enabled: true, maxConcurrent: 1 }],
      roles: [],
    });

    await expect(harness.controller.getModelDeletionImpact(model.id)).resolves.toMatchObject({
      modelId: model.id,
      modelDisplayName: model.displayName,
      chatCount: 1,
      runCount: 0,
    });
    await harness.controller.deleteModel(model.id);

    expect(deleteChatRow).toHaveBeenCalledWith("chat-1");
    expect(deleteModelRow).toHaveBeenCalledWith(model.id);
    const persistedRunDefaults = JSON.parse(harness.settings[APP_SETTING_KEYS.projectRunDefaults] ?? "{}") as Record<string, {
      modelId: string;
      worktreeModelIds: string[];
      modelConfigurations: Record<string, unknown>;
    }>;
    expect(persistedRunDefaults[project.id]).toMatchObject({ modelId: "", worktreeModelIds: [], modelConfigurations: {} });
    const persistedTeam = JSON.parse(harness.settings[APP_SETTING_KEYS.orchestrationTeam] ?? "{}") as { models: unknown[] };
    expect(persistedTeam.models).toEqual([]);
  });

  it("preserves selected runs and chats that are outside a model deletion cascade", async () => {
    const targets = {
      runIds: ["deleted-run"],
      chatIds: ["deleted-chat"],
      projectInsightIds: [],
      projectLabThreadIds: [],
      projectLoopIds: [],
      orchestrationIds: [],
      automationIds: [],
    };
    const harness = createHarness({
      getModelDeletionTargets: vi.fn()
        .mockReturnValueOnce(targets)
        .mockReturnValueOnce({ ...targets, runIds: [], chatIds: [] }),
      getRun: vi.fn((runId: string) => ({ id: runId, projectId: project.id } as RunRecord)),
      getChat: vi.fn((chatId: string) => ({ id: chatId, runId: null })),
    });
    tempDirs.push(harness.logDir);
    harness.settings.selectedProjectId = project.id;
    harness.settings.selectedRunId = "surviving-run";
    harness.settings.selectedChatId = "surviving-chat";
    vi.spyOn(internalsOf<AppController>(harness.controller), "deleteRun").mockImplementation(async () => {
      harness.calls.deleteSetting("selectedRunId");
      harness.calls.setSetting("selectedProjectId", project.id);
    });
    vi.spyOn(internalsOf<AppController>(harness.controller), "deleteChat").mockImplementation(async () => {
      harness.calls.deleteSetting("selectedChatId");
    });

    await harness.controller.deleteModel(model.id);

    expect(harness.settings).toMatchObject({
      selectedProjectId: project.id,
      selectedRunId: "surviving-run",
      selectedChatId: "surviving-chat",
    });
  });

  it("does not execute retention deletion for bookmarked, For later, or favorite-chat data", async () => {
    const bookmarkedRun = {
      id: "bookmarked-run",
      projectId: project.id,
      updatedAt: "2020-01-01T00:00:00.000Z",
      listVisibility: "default",
    } as RunRecord;
    const forLaterRun = {
      ...bookmarkedRun,
      id: "for-later-run",
      listVisibility: "for-later",
    } as RunRecord;
    const favoriteChatRun = {
      ...bookmarkedRun,
      id: "favorite-chat-run",
    } as RunRecord;
    const chats = [
      { id: "bookmarked-run-chat", runId: bookmarkedRun.id, updatedAt: "2020-01-01T00:00:00.000Z" },
      { id: "for-later-run-chat", runId: forLaterRun.id, updatedAt: "2020-01-01T00:00:00.000Z" },
      { id: "favorite-chat", runId: favoriteChatRun.id, updatedAt: "2020-01-01T00:00:00.000Z" },
    ] as ChatRecord[];
    const harness = createHarness({
      listRetentionInputs: vi.fn(() => ({ runs: [bookmarkedRun, forLaterRun, favoriteChatRun], chats, coordinators: new Map() })),
      listAllChats: vi.fn(() => chats),
      listBookmarks: vi.fn(() => [{ id: "bookmark-1", originalRunId: bookmarkedRun.id }]),
      listChatBookmarks: vi.fn(() => [{ id: "chat-bookmark-1", originalChatId: "favorite-chat" }]),
      listProjectLabThreads: vi.fn(() => []),
      listProjectLoops: vi.fn(() => []),
    });
    tempDirs.push(harness.logDir);
    const deleteRun = vi.spyOn(internalsOf<AppController>(harness.controller), "deleteRun");
    const deleteChat = vi.spyOn(internalsOf<AppController>(harness.controller), "deleteChat");
    const cutoffAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString();

    await expect(harness.controller.deleteDataRetentionCandidates(30, cutoffAt)).resolves.toMatchObject({
      runCount: 0,
      chatCount: 0,
      projectLabThreadCount: 0,
      projectLoopCount: 0,
    });
    expect(deleteRun).not.toHaveBeenCalled();
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it("executes retention deletion for eligible runs and standalone chats", async () => {
    const oldRun = {
      id: "old-run",
      projectId: project.id,
      updatedAt: "2020-01-01T00:00:00.000Z",
      listVisibility: "default",
    } as RunRecord;
    const oldChat = {
      id: "old-chat",
      runId: null,
      updatedAt: "2020-01-01T00:00:00.000Z",
    } as ChatRecord;
    let runExists = true;
    let chatExists = true;
    const harness = createHarness({
      listRetentionInputs: vi.fn(() => ({ runs: [oldRun], chats: [oldChat], coordinators: new Map() })),
      listAllChats: vi.fn(() => [oldChat]),
      listBookmarks: vi.fn(() => []),
      listChatBookmarks: vi.fn(() => []),
      listProjectLabThreads: vi.fn(() => []),
      listProjectLoops: vi.fn(() => []),
      getRun: vi.fn(() => {
        if (!runExists) throw new Error("Run not found");
        return oldRun;
      }),
      getChat: vi.fn(() => {
        if (!chatExists) throw new Error("Chat not found");
        return oldChat;
      }),
    });
    tempDirs.push(harness.logDir);
    const deleteRun = vi.spyOn(internalsOf<AppController>(harness.controller), "deleteRun").mockImplementation(async () => {
      runExists = false;
    });
    const deleteChat = vi.spyOn(internalsOf<AppController>(harness.controller), "deleteChat").mockImplementation(async () => {
      chatExists = false;
    });
    const cutoffAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString();

    await expect(harness.controller.deleteDataRetentionCandidates(30, cutoffAt)).resolves.toMatchObject({
      runCount: 1,
      chatCount: 1,
      projectLabThreadCount: 0,
      projectLoopCount: 0,
    });
    expect(deleteRun).toHaveBeenCalledWith(oldRun.id);
    expect(deleteChat).toHaveBeenCalledWith(oldChat.id);
  });

  it("deletes surviving child runs when stale orchestration tasks reference missing owners", async () => {
    const staleTask = { orchestrationId: "missing-orchestration" } as OrchestrationTaskRecord;
    const targets = {
      runIds: ["orphaned-child-run"],
      chatIds: [],
      projectInsightIds: [],
      projectLabThreadIds: [],
      projectLoopIds: [],
      orchestrationIds: [],
      automationIds: [],
    };
    const harness = createHarness({
      getModelDeletionTargets: vi.fn()
        .mockReturnValueOnce(targets)
        .mockReturnValueOnce({ ...targets, runIds: [] }),
      getRun: vi.fn((runId: string) => ({ id: runId, projectId: project.id } as RunRecord)),
      getOrchestrationTaskByChildRunId: vi.fn(() => staleTask),
      getOrchestration: vi.fn(() => { throw new Error("Orchestration not found"); }),
    });
    tempDirs.push(harness.logDir);
    const deleteRun = vi.spyOn(internalsOf<AppController>(harness.controller), "deleteRun").mockResolvedValue();

    await harness.controller.deleteModel(model.id);

    expect(deleteRun).toHaveBeenCalledWith("orphaned-child-run");
  });

  it("deletes a Lab implementation run when its orchestration owner is missing", async () => {
    const harness = createHarness({
      getProjectLabThread: vi.fn(() => ({ id: "lab-1", implementationRunId: "orphaned-child-run" })),
      getRun: vi.fn((runId: string) => ({ id: runId, projectId: project.id } as RunRecord)),
      deleteProjectLabThread: vi.fn(),
      getOrchestrationTaskByChildRunId: vi.fn(() => ({ orchestrationId: "missing-orchestration" } as OrchestrationTaskRecord)),
      getOrchestration: vi.fn(() => { throw new Error("Orchestration not found"); }),
    });
    tempDirs.push(harness.logDir);
    const deleteRun = vi.spyOn(internalsOf<AppController>(harness.controller), "deleteRun").mockResolvedValue();

    await harness.controller.deleteProjectLabThread("lab-1");

    expect(deleteRun).toHaveBeenCalledWith("orphaned-child-run");
  });

  it("deletes an orphaned orchestration child through the real run cleanup path", async () => {
    const orphanedRun = {
      id: "orphaned-child-run",
      projectId: project.id,
      workspaceType: "local",
      workspaceVcs: "git",
      branchName: project.baseBranch,
      worktreePath: project.repoPath,
    } as RunRecord;
    const deleteRunRow = vi.fn();
    const harness = createHarness({
      getRun: vi.fn(() => orphanedRun),
      getOrchestrationTaskByChildRunId: vi.fn(() => ({
        orchestrationId: "missing-orchestration",
      } as OrchestrationTaskRecord)),
      getOrchestration: vi.fn(() => { throw new Error("Orchestration not found"); }),
      getChatsForRun: vi.fn(() => []),
      deleteProviderSessionRuntime: vi.fn(),
      deleteRun: deleteRunRow,
    });
    tempDirs.push(harness.logDir);

    await expect(harness.controller.deleteRun(orphanedRun.id)).resolves.toBeUndefined();

    expect(deleteRunRow).toHaveBeenCalledWith(orphanedRun.id);
    expect(harness.lifecycle.onRunDeleted).toHaveBeenCalledWith(orphanedRun.id);
  });

  it("deletes a reviewer model without touching the run it reviewed", async () => {
    const reviewRun = { id: "review", projectId: project.id, kind: "council-review", parentRunId: "parent", worktreePath: "missing-review-workspace" } as RunRecord;
    const targets = { runIds: [reviewRun.id], chatIds: [], projectInsightIds: [], projectLabThreadIds: [], projectLoopIds: [], orchestrationIds: [], automationIds: [] };
    const deleteRunRow = vi.fn();
    const deleteModelRow = vi.fn();
    const harness = createHarness({
      getModelDeletionTargets: vi.fn().mockReturnValueOnce(targets).mockReturnValueOnce(targets).mockReturnValueOnce({ ...targets, runIds: [] }),
      getRun: vi.fn(() => reviewRun),
      getChatsForRun: vi.fn(() => []),
      deleteProviderSessionRuntime: vi.fn(),
      deleteRun: deleteRunRow,
      deleteModel: deleteModelRow,
    });
    tempDirs.push(harness.logDir);

    await expect(harness.controller.getModelDeletionImpact(model.id)).resolves.toMatchObject({ runCount: 0, runIds: [] });
    await harness.controller.deleteModel(model.id);

    expect(deleteRunRow).toHaveBeenCalledExactlyOnceWith(reviewRun.id);
    expect(deleteModelRow).toHaveBeenCalledWith(model.id);
  });

  it("leaves validation runs alone when a run deletion is refused", async () => {
    const listCouncilChildRunIds = vi.fn(() => []);
    const harness = createHarness({
      getRun: vi.fn(() => ({ id: "child", projectId: project.id, kind: "orchestration-task" } as RunRecord)),
      getOrchestrationTaskByChildRunId: vi.fn(() => ({ orchestrationId: "orchestration" } as OrchestrationTaskRecord)),
      getOrchestration: vi.fn(() => ({ coordinatorRunId: "coordinator" } as OrchestrationRecord)),
      listCouncilChildRunIds,
    });
    tempDirs.push(harness.logDir);

    await expect(harness.controller.deleteRun("child")).rejects.toThrow("owned by an orchestration");
    expect(listCouncilChildRunIds).not.toHaveBeenCalled();
  });

  it("remembers the commit a worktree run started on", async () => {
    const run = { id: "run", projectId: project.id, workspaceType: "worktree", workspaceVcs: "git", worktreePath: "workspace" } as RunRecord;
    const recordRunReviewBaseline = vi.fn();
    const harness = createHarness({ getRun: vi.fn(() => run), recordRunReviewBaseline });
    tempDirs.push(harness.logDir);
    vi.spyOn(GitService.prototype, "createPromptRestorePatch").mockResolvedValue("patch");
    vi.spyOn(GitService.prototype, "getHeadCommitSha").mockResolvedValue("start-sha");

    await (internalsOf(harness.controller) as unknown as { capturePromptRestorePoint: (id: string, type: "initial") => Promise<void> }).capturePromptRestorePoint(run.id, "initial");

    expect(recordRunReviewBaseline).toHaveBeenCalledExactlyOnceWith(run.id, "start-sha");
  });

  it("remembers where a run started even when undo cannot be captured", async () => {
    const run = { id: "run", projectId: project.id, workspaceType: "local", workspaceVcs: "git", worktreePath: "workspace" } as RunRecord;
    const recordRunReviewBaseline = vi.fn();
    const harness = createHarness({ getRun: vi.fn(() => run), recordRunReviewBaseline });
    tempDirs.push(harness.logDir);
    vi.spyOn(GitService.prototype, "createPromptRestorePatch").mockRejectedValue(new Error("patch failed"));
    vi.spyOn(GitService.prototype, "getHeadCommitSha").mockResolvedValue("start-sha");

    await (internalsOf(harness.controller) as unknown as { capturePromptRestorePoint: (id: string, type: "initial") => Promise<void> }).capturePromptRestorePoint(run.id, "initial");

    expect(recordRunReviewBaseline).toHaveBeenCalledExactlyOnceWith(run.id, "start-sha");
  });

  it("does not mistake a later prompt's commit for where the run started", async () => {
    const run = { id: "run", projectId: project.id, workspaceType: "worktree", workspaceVcs: "git", worktreePath: "workspace" } as RunRecord;
    const recordRunReviewBaseline = vi.fn();
    const harness = createHarness({ getRun: vi.fn(() => run), recordRunReviewBaseline });
    tempDirs.push(harness.logDir);
    vi.spyOn(GitService.prototype, "createPromptRestorePatch").mockResolvedValue("patch");
    vi.spyOn(GitService.prototype, "getHeadCommitSha").mockResolvedValue("later-sha");

    await (internalsOf(harness.controller) as unknown as { capturePromptRestorePoint: (id: string, type: "follow-up") => Promise<void> }).capturePromptRestorePoint(run.id, "follow-up");

    expect(recordRunReviewBaseline).not.toHaveBeenCalled();
  });

  const captureCouncilSubject = (
    run: Partial<RunRecord>,
    worktreeDiff: { diff: string; worktreeUnavailable: boolean; diffUnavailableReason?: string | null },
    getCommittedDiffSince = vi.fn(async () => ""),
  ) => {
    const harness = createHarness({
      getRunSteps: vi.fn(() => [{ eventType: "output", content: "The answer", metadataJson: "{}" }]),
      getRunReviewBaseline: vi.fn(() => null),
    } as unknown as Parameters<typeof createHarness>[0]);
    tempDirs.push(harness.logDir);
    const internal = internalsOf(harness.controller) as unknown as {
      gitService: { getCommittedDiffSince: typeof getCommittedDiffSince; isWorktreeOnBranch: () => Promise<boolean> };
      readRunWorktreeDiff: () => Promise<typeof worktreeDiff>;
      captureCouncilSubject: (target: RunRecord) => Promise<{ kind: string }>;
    };
    internal.gitService = { getCommittedDiffSince, isWorktreeOnBranch: vi.fn(async () => false) };
    internal.readRunWorktreeDiff = vi.fn(async () => worktreeDiff);
    return internal.captureCouncilSubject({ id: "run", projectId: project.id, prompt: "Do it", branchName: "run-branch", worktreePath: "workspace", workspaceType: "worktree", workspaceVcs: "git", ...run } as RunRecord);
  };

  const councilWorkspaceFixture = (kind: "code" | "text", parent: Partial<RunRecord>, setup: (repoPath: string) => void = () => {}) => {
    const directory = mkdtempSync(join(tmpdir(), "buildwarden-council-workspace-"));
    tempDirs.push(directory);
    const repoPath = join(directory, "repo");
    mkdirSync(repoPath);
    writeFileSync(join(repoPath, "tracked.txt"), "base\n");
    setup(repoPath);
    const owningProject = { ...project, name: "Repo", repoPath, baseBranch: "main" };
    const harness = createHarness({ getProject: vi.fn(() => owningProject) });
    tempDirs.push(harness.logDir);
    const internal = internalsOf(harness.controller) as unknown as {
      wasRunPromotedToProject: (runId: string) => boolean;
      prepareCouncilWorkspace: (round: { kind: string }, run: RunRecord, target: ProjectRecord, root: string) => Promise<{ worktreePath: string; branchName: string }>;
    };
    internal.wasRunPromotedToProject = () => false;
    const run = { id: "run", projectId: project.id, worktreePath: join(directory, "deleted-workspace"), ...parent } as RunRecord;
    return { internal, repoPath, prepare: () => internal.prepareCouncilWorkspace({ kind }, run, owningProject, join(directory, "workspaces")) };
  };

  const initGitRepository = (repoPath: string) => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: repoPath, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("add", "tracked.txt");
    git("commit", "-q", "-m", "Base");
    return git;
  };

  it("starts a text reviewer from the project folder after the run's copy is deleted", async () => {
    const { prepare } = councilWorkspaceFixture("text", { workspaceVcs: "folder", workspaceType: "copy", branchName: "copy" });
    const workspace = await prepare();
    expect(readFileSync(join(workspace.worktreePath, "tracked.txt"), "utf8")).toBe("base\n");
  });

  it("starts a text reviewer from the base branch after the run's worktree and branch are deleted", async () => {
    const { prepare } = councilWorkspaceFixture("text", { workspaceVcs: "git", workspaceType: "worktree", branchName: "deleted-branch" }, (repoPath) => { initGitRepository(repoPath); });
    const workspace = await prepare();
    expect(readFileSync(join(workspace.worktreePath, "tracked.txt"), "utf8").trim()).toBe("base");
  });

  it("does not review code from anywhere but the run's own workspace", async () => {
    const { prepare } = councilWorkspaceFixture("code", { workspaceVcs: "folder", workspaceType: "copy", branchName: "copy" });
    await expect(prepare()).rejects.toThrow(/deleted-workspace/);
  });

  it("copies a promoted run's changes from the project, where its work now lives", async () => {
    const fixture = councilWorkspaceFixture("code", { workspaceVcs: "git", workspaceType: "worktree", branchName: "main" }, (repoPath) => { initGitRepository(repoPath); });
    fixture.internal.wasRunPromotedToProject = () => true;
    writeFileSync(join(fixture.repoPath, "promoted.txt"), "uncommitted\n");
    const workspace = await fixture.prepare();
    expect(existsSync(join(workspace.worktreePath, "promoted.txt"))).toBe(true);
  });

  const captureLocalRunWithoutStart = (commitsAfterStart: string[], branchName = "main", run: Partial<RunRecord> = {}, finish: (repoPath: string) => void = () => {}) => {
    const repoPath = mkdtempSync(join(tmpdir(), "buildwarden-council-local-"));
    tempDirs.push(repoPath);
    writeFileSync(join(repoPath, "tracked.txt"), "base\n");
    initGitRepository(repoPath);
    const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const commit = (args: string[], date: string) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
      cwd: repoPath,
      stdio: "pipe",
      env: { ...process.env, GIT_COMMITTER_DATE: date },
    });
    let latestPromptHead = "";
    commitsAfterStart.forEach((name, index) => {
      latestPromptHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoPath, encoding: "utf8" }).trim();
      writeFileSync(join(repoPath, name), "work\n");
      commit(["add", name], minutesFromNow(index + 2));
      commit(["commit", "-q", "-m", name], minutesFromNow(index + 2));
    });
    finish(repoPath);
    const harness = createHarness({
      getRunSteps: vi.fn(() => [{ eventType: "output", content: "The answer", metadataJson: "{}" }]),
      getRunReviewBaseline: vi.fn(() => null),
      getRunPromptRestorePoint: vi.fn(() => ({ commandType: "follow-up", headSha: latestPromptHead })),
    } as unknown as Parameters<typeof createHarness>[0]);
    tempDirs.push(harness.logDir);
    const internal = internalsOf(harness.controller) as unknown as {
      wasRunPromotedToProject: (runId: string) => boolean;
      readRunWorktreeDiff: () => Promise<{ diff: string; worktreeUnavailable: boolean }>;
      captureCouncilSubject: (target: RunRecord) => Promise<{ kind: string; diff: string | null }>;
    };
    internal.wasRunPromotedToProject = () => false;
    internal.readRunWorktreeDiff = vi.fn(async () => ({ diff: "", worktreeUnavailable: false }));
    return internal.captureCouncilSubject({
      id: "run", projectId: project.id, prompt: "Do it", branchName, worktreePath: repoPath, workspaceType: "local", workspaceVcs: "git", createdAt: minutesFromNow(1), ...run,
    } as RunRecord);
  };

  it("reviews every turn of a local run with no recorded start", async () => {
    const subject = await captureLocalRunWithoutStart(["first-turn.txt", "second-turn.txt"]);
    expect(subject.kind).toBe("code");
    expect(subject.diff).toContain("first-turn.txt");
    expect(subject.diff).toContain("second-turn.txt");
  });

  it("still reviews the answer of a local run that made no commits", async () => {
    await expect(captureLocalRunWithoutStart([])).resolves.toMatchObject({ kind: "text" });
  });

  it("refuses to review another branch in place of the run's", async () => {
    await expect(captureLocalRunWithoutStart(["other-work.txt"], "run-branch")).rejects.toThrow('Check out the run branch "run-branch"');
    await expect(captureLocalRunWithoutStart([], "run-branch")).rejects.toThrow('Check out the run branch "run-branch"');
  });

  it("does not need a branch to review a run with no recorded branch or no workspace left", async () => {
    await expect(captureLocalRunWithoutStart([], "")).resolves.toMatchObject({ kind: "text" });
    await expect(captureCouncilSubject({ branchName: "other" }, { diff: "", worktreeUnavailable: true })).resolves.toMatchObject({ kind: "text" });
  });

  it("starts a reviewer from a released worktree, with its uncommitted work", async () => {
    const fixture = councilWorkspaceFixture("code", { workspaceVcs: "git", workspaceType: "worktree", branchName: "run-branch" }, (repoPath) => {
      const worktree = join(repoPath, "..", "deleted-workspace");
      initGitRepository(repoPath)("worktree", "add", "-q", "-b", "run-branch", worktree);
      execFileSync("git", ["checkout", "-q", "--detach"], { cwd: worktree, stdio: "pipe" });
      writeFileSync(join(worktree, "uncommitted.txt"), "work\n");
    });
    fixture.internal.wasRunPromotedToProject = () => false;
    const workspace = await fixture.prepare();
    expect(existsSync(join(workspace.worktreePath, "uncommitted.txt"))).toBe(true);
  });

  it("refuses a subject when the branch moves while it is being read", async () => {
    vi.spyOn(GitService.prototype, "getCommittedDiffSince").mockImplementation(async (repoPath) => {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: repoPath, stdio: "pipe" });
      git("checkout", "-q", "-b", "elsewhere");
      git("commit", "-q", "--allow-empty", "-m", "Elsewhere");
      return "";
    });
    await expect(captureLocalRunWithoutStart([])).rejects.toThrow("changed while it was being read");
  });

  it("refuses a subject when a file changes while it is being read", async () => {
    vi.spyOn(GitService.prototype, "getCommittedDiffSince").mockImplementation(async (repoPath) => {
      writeFileSync(join(repoPath, "tracked.txt"), "edited\n");
      return "";
    });
    await expect(captureLocalRunWithoutStart([])).rejects.toThrow("changed while it was being read");
  });

  it("validates a released worktree, but not a detached project checkout", async () => {
    const detach = (repoPath: string) => { execFileSync("git", ["checkout", "-q", "--detach"], { cwd: repoPath, stdio: "pipe" }); };
    await expect(captureLocalRunWithoutStart([], "main", { workspaceType: "worktree" }, detach)).resolves.toMatchObject({ kind: "text" });
    await expect(captureLocalRunWithoutStart([], "main", {}, detach)).rejects.toThrow("not on a named branch");
  });

  it("refuses a review that would silently leave out the run's commits", async () => {
    const lookup = vi.fn(async (): Promise<string> => { throw new Error("fatal: Not a valid object name main"); });
    const onBranch = { branchName: "" };
    await expect(captureCouncilSubject(onBranch, { diff: "working change", worktreeUnavailable: false }, lookup)).rejects.toThrow("Could not read this run's commits");
    await expect(captureCouncilSubject(onBranch, { diff: "", worktreeUnavailable: false }, lookup)).rejects.toThrow("Could not read this run's commits");
  });

  it("refuses a folder run whose baseline is gone, but not one whose workspace is gone", async () => {
    await expect(captureCouncilSubject({ workspaceVcs: "folder" }, {
      diff: "",
      worktreeUnavailable: true,
      diffUnavailableReason: "No folder baseline snapshot is available for this run.",
    })).rejects.toThrow("folder baseline is missing");
    await expect(captureCouncilSubject({ workspaceVcs: "folder" }, {
      diff: "",
      worktreeUnavailable: true,
      diffUnavailableReason: "The folder workspace is no longer available.",
    })).resolves.toMatchObject({ kind: "text" });
  });

  it("reviews the answer when a run has no commits or changes", async () => {
    await expect(captureCouncilSubject({ branchName: "" }, { diff: "", worktreeUnavailable: false })).resolves.toMatchObject({ kind: "text" });
  });

  it("removes unusable orchestration roles and reassigns mixed-role preferences", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    harness.settings[APP_SETTING_KEYS.orchestrationTeam] = JSON.stringify({
      version: 1,
      maxConcurrentTasks: 3,
      maxTasksPerOrchestration: 12,
      models: [
        { modelId: model.id, enabled: true, maxConcurrent: 1 },
        { modelId: "surviving-model", enabled: true, maxConcurrent: 1 },
      ],
      roles: [
        {
          id: "deleted-only",
          name: "Deleted only",
          description: "Can only use the deleted model",
          eligibleModelIds: [model.id],
          preferredModelId: model.id,
          maxConcurrent: 1,
        },
        {
          id: "mixed",
          name: "Mixed",
          description: "Can use either model",
          eligibleModelIds: [model.id, "surviving-model"],
          preferredModelId: model.id,
          maxConcurrent: 1,
        },
      ],
    });

    await harness.controller.deleteModel(model.id);

    const persistedTeam = JSON.parse(harness.settings[APP_SETTING_KEYS.orchestrationTeam] ?? "{}") as {
      roles: Array<{ id: string; eligibleModelIds: string[]; preferredModelId: string }>;
    };
    expect(persistedTeam.roles).toEqual([expect.objectContaining({
      id: "mixed",
      eligibleModelIds: ["surviving-model"],
      preferredModelId: "surviving-model",
    })]);
  });

  it("clears deleted model references from Project Lab settings", async () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    harness.settings[APP_SETTING_KEYS.projectLabSettings] = JSON.stringify({
      [project.id]: {
        enabled: true,
        maxThreadsPerDay: 5,
        maxConcurrentThreads: 2,
        implementationModelId: model.id,
        reviewModelId: "surviving-review-model",
      },
      "project-2": {
        enabled: false,
        maxThreadsPerDay: 2,
        maxConcurrentThreads: 1,
        implementationModelId: "surviving-implementation-model",
        reviewModelId: model.id,
      },
    });

    await harness.controller.deleteModel(model.id);

    const persistedSettings = JSON.parse(harness.settings[APP_SETTING_KEYS.projectLabSettings] ?? "{}") as Record<
      string,
      { implementationModelId: string | null; reviewModelId: string | null }
    >;
    expect(persistedSettings[project.id]).toMatchObject({
      implementationModelId: null,
      reviewModelId: "surviving-review-model",
    });
    expect(persistedSettings["project-2"]).toMatchObject({
      implementationModelId: "surviving-implementation-model",
      reviewModelId: null,
    });
  });

  it("registers and removes chat listeners", () => {
    const harness = createHarness();
    tempDirs.push(harness.logDir);
    const listener = vi.fn();
    const remove = harness.controller.onChatEvent(listener);
    expect(() => remove()).not.toThrow();
    expect(() => remove()).not.toThrow();
  });
});

describe("usage cost reports", () => {
  it("uses only saved histories in account scope, excluding every provider's ledger usage", async () => {
    const now = new Date();
    const local = { bucket: localDayKey(now), projectId: null, projectName: null, modelId: "local", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
    const ledger = vi.fn(() => ["codex-cli", "claude-code", "ai-sdk"].map((providerType) => ({ ...local, providerType })));
    const earliest = vi.fn(() => "2000-01-01T00:00:00.000Z");
    const harness = createHarness({
      listProviderAccounts: () => [{ ...provider, providerType: "codex-cli", configJson: JSON.stringify({ codexHomePath: join(tmpdir(), "configured-codex") }) }],
      getEarliestTokenUsageAt: earliest,
      listTokenUsageCostRows: ledger,
      getTokenUsageRanks: () => ({ models: [], projectIds: [] }),
    });
    tempDirs.push(harness.logDir);
    harness.settings[APP_SETTING_KEYS.usageCostTrackingEnabled] = "true";
    vi.spyOn(ModelPriceList.prototype, "load").mockResolvedValue({ table: new Map(), pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 0 } });
    const history = vi.spyOn(SessionUsageWorkerClient.prototype, "load").mockResolvedValue({
      records: ["codex", "claude"].map((provider) => ({ provider: provider as "codex" | "claude", model: `imported-${provider}`, timestampMs: now.getTime() - 1000, sessionId: provider, speed: "standard", dedupeKey: provider, reportedCostUsd: null,
        totals: { uncachedInputTokens: 200, cachedInputTokens: 100, cacheCreationTokens: 50, outputTokens: 30, reasoningTokens: 0 } })),
      histories: [{ providerType: "codex-cli", status: "fresh", scannedFiles: 1 }, { providerType: "claude-code", status: "fresh", scannedFiles: 1 }],
    });
    const report = await harness.controller.getUsageCostReport({ rangeDays: null, scope: "account", refreshPricing: true });
    expect(report.models.map((model) => model.modelId)).toEqual(["imported-codex", "imported-claude"]);
    expect(report.rows.reduce((sum, row) => sum + row.tokens.inputTokens, 0)).toBe(700);
    expect(ledger).not.toHaveBeenCalled();
    expect(earliest).not.toHaveBeenCalled();
    expect(report.histories).toHaveLength(2);
    expect(history).toHaveBeenCalledWith(expect.arrayContaining([{ provider: "codex", path: join(tmpdir(), "configured-codex", "sessions") }]), null, true);
    expect(report.models.find((model) => model.modelId === "imported-codex")?.colorRank).not.toBeNull();
  });

  it("uses Cursor account history without ledger fallbacks when imported sources are unavailable", async () => {
    vi.spyOn(SessionUsageWorkerClient.prototype, "load").mockResolvedValue({ records: [], histories: [] });
    const now = new Date();
    const local = { bucket: localDayKey(now), projectId: null, projectName: null, modelId: "gpt-5", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
    const harness = createHarness({
      listProviderAccounts: () => [{ ...provider, providerType: "cursor-agent" }],
      getEarliestTokenUsageAt: () => null,
      listTokenUsageCostRows: () => [{ ...local, providerType: "cursor-agent" }, { ...local, providerType: "codex-cli" }],
      getTokenUsageRanks: () => ({ models: [], projectIds: [] }),
    });
    tempDirs.push(harness.logDir);
    harness.settings[APP_SETTING_KEYS.usageCostTrackingEnabled] = "true";
    const prices = vi.spyOn(ModelPriceList.prototype, "load").mockResolvedValue({ table: new Map([["gpt-5", { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.01 }]]), pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 } });
    const account = vi.spyOn(CursorAccountUsage.prototype, "load").mockResolvedValue({
      events: [{ timestampMs: now.getTime() - 1000, modelId: "composer-2.5", inputTokens: 400, outputTokens: 40, cacheReadTokens: 200, cacheWriteTokens: 50, reportedCostUsd: 0.75 }],
      status: { providerType: "cursor-agent", status: "fresh", fetchedAt: now.toISOString() },
    });
    try {
      const report = await harness.controller.getUsageCostReport({ rangeDays: null, scope: "account" });
      expect(report.models.map((model) => `${model.providerType}:${model.modelId}`)).toEqual(["cursor-agent:composer-2.5"]);
      expect(report.rows.reduce((sum, row) => sum + row.tokens.inputTokens, 0)).toBe(400);
      expect(report.rows[0]?.cost?.other).toBe(0.75);
      expect(report.accounts?.[0]?.status).toBe("fresh");
      expect(report.projects.some((project) => project.name === "Cursor account (all activity)")).toBe(true);
      expect(account).toHaveBeenCalledWith(0);

      account.mockResolvedValue({ events: [], status: { providerType: "cursor-agent", status: "unavailable", fetchedAt: null, message: "Sign in to Cursor again." } });
      const unavailable = await harness.controller.getUsageCostReport({ rangeDays: 7, scope: "account" });
      expect(unavailable.rows).toEqual([]);
      expect(unavailable.accounts?.[0]?.message).toContain("Sign in");
    } finally { prices.mockRestore(); account.mockRestore(); }
  });

  it.each([undefined, "buildwarden"] as const)("uses only the BuildWarden ledger for scope %s without reading imported history", async (scope) => {
    const now = new Date();
    const ledger = vi.fn(() => ["codex-cli", "claude-code", "cursor-agent", "ai-sdk"].map((providerType) => ({
      bucket: localDayKey(now), projectId: "project-1", projectName: "BuildWarden project", providerType, modelId: "gpt-5",
      inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    })));
    const harness = createHarness({
      listProviderAccounts: () => [{ ...provider, providerType: "cursor-agent" }],
      getEarliestTokenUsageAt: () => now.toISOString(),
      listTokenUsageCostRows: ledger,
      getTokenUsageRanks: () => ({ models: [], projectIds: [] }),
    });
    tempDirs.push(harness.logDir);
    harness.settings[APP_SETTING_KEYS.usageCostTrackingEnabled] = "true";
    const scan = vi.spyOn(SessionUsageWorkerClient.prototype, "load");
    const account = vi.spyOn(CursorAccountUsage.prototype, "load");
    vi.spyOn(ModelPriceList.prototype, "load").mockResolvedValue({ table: new Map(), pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 0 } });
    const report = await harness.controller.getUsageCostReport({ rangeDays: null, scope });
    expect(report.models.map((model) => model.providerType)).toEqual(["codex-cli", "claude-code", "cursor-agent", "ai-sdk"]);
    expect(report.rows.reduce((sum, row) => sum + row.tokens.inputTokens, 0)).toBe(400);
    expect(report.projects.map((project) => project.name)).toEqual(["BuildWarden project"]);
    expect(report.accounts).toBeUndefined();
    expect(report.histories).toBeUndefined();
    expect(ledger).toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
  });

  it("refuses to load prices or usage while cost tracking is off", async () => {
    const scan = vi.spyOn(SessionUsageWorkerClient.prototype, "load");
    const listTokenUsageCostRows = vi.fn(() => []);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const harness = createHarness({ listTokenUsageCostRows });
    tempDirs.push(harness.logDir);

    await expect(harness.controller.getUsageCostReport({ rangeDays: 7 })).rejects.toThrow("Usage cost tracking is turned off");
    expect(listTokenUsageCostRows).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("provider CLI update checks", () => {
  const reviewItem = {
    id: "run:run-1:completed:2026-10-19T00:00:00Z", kind: "review" as const, projectId: "project-1", projectName: "Project",
    runId: "run-1", title: "Done", detail: "Review it", createdAt: "2026-10-19T00:00:00Z", dismissible: true,
  };

  it("stays off by default and never contacts a release feed while off", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const harness = createHarness({ listProviderAccounts: vi.fn(() => []) });
    await expect(harness.controller.getProviderCliUpdates()).resolves.toMatchObject({ enabled: false, providers: [] });
    await expect(harness.controller.checkProviderCliUpdates()).rejects.toThrow("turned off");
    await expect(harness.controller.runProviderCliUpdate("claude-code")).rejects.toThrow("turned off");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("normalizes the saved toggle and publishes the new state", async () => {
    const harness = createHarness({ listProviderAccounts: vi.fn(() => []) });
    const published: unknown[] = [];
    harness.events.subscribe("providerCliUpdates", (snapshot) => published.push(snapshot));
    await harness.controller.setAppSetting(APP_SETTING_KEYS.providerCliUpdates, '{"enabled":true,"extra":1}');
    expect(harness.settings[APP_SETTING_KEYS.providerCliUpdates]).toBe('{"enabled":true,"notify":true}');
    expect(published.at(-1)).toMatchObject({ enabled: true });
    // With no CLI providers configured there is nothing to probe or request.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(harness.controller.checkProviderCliUpdates()).resolves.toMatchObject({ enabled: true, providers: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
    harness.controller.stopProviderCliUpdateChecks();
  });

  it("rejects updates for providers without a local CLI", async () => {
    const harness = createHarness();
    await expect(harness.controller.runProviderCliUpdate("ai-sdk")).rejects.toThrow("no local CLI");
  });

  it("refuses to start a run or chat with a CLI while it is being updated", async () => {
    const createChat = vi.fn();
    const harness = createHarness({
      createChat,
      getProviderAccount: vi.fn(() => ({ ...provider, providerType: "claude-code" })),
    });
    const internals = internalsOf(harness.controller) as unknown as { providerCliUpdateServiceInstance: unknown };
    internals.providerCliUpdateServiceInstance = { isUpdating: (type: string) => type === "claude-code", refreshUsage: vi.fn() };
    await expect(harness.controller.createChat({ providerAccountId: "provider-1", modelId: "model-1", prompt: "hi" } as never))
      .rejects.toThrow("Claude Code is being updated. Try again once the update finishes.");
    expect(createChat).not.toHaveBeenCalled();
  });

  it("counts a CLI as in use while a start is in progress and releases it when the start fails", async () => {
    let reservedDuringStart: number | undefined;
    const harness = createHarness({
      getProviderAccount: vi.fn(() => ({ ...provider, providerType: "claude-code" })),
      getModel: vi.fn(() => {
        reservedDuringStart = (internalsOf(harness.controller) as unknown as { providerCliStartReservations: Map<string, number> })
          .providerCliStartReservations.get("claude-code");
        throw new Error("Model was deleted.");
      }),
    });
    await expect(harness.controller.createChat({ providerAccountId: "provider-1", modelId: "model-1", prompt: "hi" } as never))
      .rejects.toThrow("Model was deleted.");
    expect(reservedDuringStart).toBe(1);
    expect((internalsOf(harness.controller) as unknown as { providerCliStartReservations: Map<string, number> })
      .providerCliStartReservations.has("claude-code")).toBe(false);
  });

  it("refreshes provider CLI usage only when a run or chat starts or stops", () => {
    const harness = createHarness();
    const refreshUsage = vi.fn();
    const internals = internalsOf(harness.controller) as unknown as {
      providerCliUpdateServiceInstance: unknown;
      runWorkers: Map<string, unknown>;
      chatWorkers: Map<string, unknown>;
    };
    internals.providerCliUpdateServiceInstance = { isUpdating: () => false, refreshUsage };
    const active = { worker: {}, cancelled: false, providerType: "codex-cli" };
    internals.runWorkers.set("run-1", active);
    internals.runWorkers.set("run-1", { ...active, cancelled: true });
    internals.chatWorkers.set("chat-1", active);
    internals.runWorkers.delete("missing");
    internals.runWorkers.delete("run-1");
    expect(refreshUsage).toHaveBeenCalledTimes(3);
  });

  it("compacts the database only while no run or chat worker is active", async () => {
    const result = { beforeBytes: 200, afterBytes: 100, reclaimedBytes: 100 };
    const compact = vi.fn(() => result);
    const harness = createHarness({ compact });
    const internals = internalsOf(harness.controller) as unknown as {
      providerCliUpdateServiceInstance: unknown;
      runWorkers: Map<string, unknown>;
      chatWorkers: Map<string, unknown>;
    };
    internals.providerCliUpdateServiceInstance = { isUpdating: () => false, refreshUsage: vi.fn() };
    const active = { worker: {}, cancelled: false, providerType: "codex-cli" };

    internals.chatWorkers.set("chat-1", active);
    await expect(harness.controller.compactDatabase()).rejects.toThrow("Wait for active runs and chats to finish");
    internals.chatWorkers.delete("chat-1");
    internals.runWorkers.set("run-1", active);
    await expect(harness.controller.compactDatabase()).rejects.toThrow("Wait for active runs and chats to finish");
    expect(compact).not.toHaveBeenCalled();

    internals.runWorkers.delete("run-1");
    await expect(harness.controller.compactDatabase()).resolves.toEqual(result);
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it("resets the database only while no run or chat worker is active", async () => {
    const resetAndReinit = vi.fn(async () => undefined);
    const harness = createHarness({ resetAndReinit });
    const internals = internalsOf(harness.controller) as unknown as {
      runWorkers: Map<string, unknown>;
      chatWorkers: Map<string, unknown>;
    };
    const active = { worker: {}, cancelled: false, providerType: "codex-cli" };

    internals.runWorkers.set("run-1", active);
    await expect(harness.controller.resetDatabase()).rejects.toThrow("Wait for active runs and chats to finish");
    internals.runWorkers.delete("run-1");
    internals.chatWorkers.set("chat-1", active);
    await expect(harness.controller.resetDatabase()).rejects.toThrow("Wait for active runs and chats to finish");
    expect(resetAndReinit).not.toHaveBeenCalled();

    internals.chatWorkers.delete("chat-1");
    await harness.controller.resetDatabase();
    expect(resetAndReinit).toHaveBeenCalledTimes(1);
  });

  it("waits for a deleted run's worker to stop before resetting the database", async () => {
    const resetAndReinit = vi.fn(async () => undefined);
    const harness = createHarness({ resetAndReinit });
    const internals = internalsOf(harness.controller) as unknown as {
      stopDetachedWorker: (worker: Worker, requestStop: () => void) => Promise<void>;
    };
    // A worker that is told to stop and exits only when the test says so.
    const worker = Object.assign(new EventEmitter(), { threadId: 1, terminate: vi.fn(async () => 0) }) as unknown as Worker;
    const stopped = internals.stopDetachedWorker(worker, () => undefined);

    await expect(harness.controller.resetDatabase()).rejects.toThrow("Wait for active runs and chats to finish");
    (worker as unknown as EventEmitter).emit("exit", 0);
    await stopped;
    await harness.controller.resetDatabase();
    expect(resetAndReinit).toHaveBeenCalledTimes(1);
  });

  it("routes provider notice dismissals away from run acknowledgements", async () => {
    const acknowledgeAttentionItems = vi.fn();
    const harness = createHarness({ acknowledgeAttentionItems, listAttentionInbox: vi.fn(() => [reviewItem]) });
    await harness.controller.acknowledgeAttentionItems(["provider-update:claude-code:2.1.303", reviewItem.id]);
    expect(acknowledgeAttentionItems).toHaveBeenCalledExactlyOnceWith([reviewItem.id]);
    expect(JSON.parse(harness.settings[APP_SETTING_KEYS.providerCliUpdateState])).toMatchObject({ dismissed: ["provider-update:claude-code:2.1.303"] });
    await harness.controller.acknowledgeAttentionItem("provider-update:codex-cli:0.164.0");
    expect(acknowledgeAttentionItems).toHaveBeenCalledTimes(1);
    await expect(harness.controller.getAttentionInbox()).resolves.toEqual([reviewItem]);
  });
});
