import {
  APP_SETTING_KEYS,
  isAttachmentBlobId,
  isAutomationScheduleKind,
  isSkillImportInput,
  isSkillSelection,
  PROJECT_INSIGHT_KINDS,
  isAnswerAutomationQuestionInput,
  isAttentionAcknowledgementBatch,
  isProviderCliUpdateProviderType,
  isRunSectionName,
  isRunSectionColor,
  isUpdateRunOrganizationInput,
  type RunWorkspaceFileInput,
  type UserAnchoredHistoryPageRequest,
} from "@buildwarden/shared";
import type { BuildWardenDatabase } from "@buildwarden/db";
import {
  RemoteAccessServer,
  RemoteAuthService,
  RemoteOperationRegistry,
  defineRemoteArgsValidator,
  validateNoRemoteArgs,
  type RemoteHostEventSource,
} from "@buildwarden/remote-server";
import { OutsideAgentMcp } from "./outside-agent-mcp";
import { registerUserInputRemoteOperations } from "./user-input-remote";
import { remoteSnapshotUpdate } from "./remote-snapshot";
import { isQueueFollowUpRemoteArgs, isUpdateFollowUpQueueRemoteArgs, omittedRemoteArg } from "./follow-up-queue-remote-args";
import { isManageOwnedProcessesRemoteArgs, isOwnedProcessesRemoteArgs, isOwnedProcessOutputRemoteArgs } from "./owned-processes/remote-args";
import type { AppController } from "./app-controller";
import type { HostEventBus } from "./host-events";
import { terminalRunId, type HostTerminalService } from "./host-terminal-service";
import type { HostBrowserService } from "./host-browser-service";
import type { HostDirectoryService } from "./host-directory-service";

export { RemoteAccessServer, RemoteAuthService, OutsideAgentMcp };

const isStepContentArgs = (args: unknown[]): args is ["run" | "chat", string] =>
  args.length === 2 && (args[0] === "run" || args[0] === "chat") && typeof args[1] === "string" && args[1].length > 0 &&
  args[1].length <= 200;

export interface RemoteOperationsDeps {
  db: BuildWardenDatabase;
  controller: AppController;
  hostEvents: HostEventBus;
  hostTerminal: HostTerminalService;
  hostBrowser: HostBrowserService;
  hostDirectory: HostDirectoryService;
  criticalStartupReconciliation: Promise<boolean>;
  waitForOrchestrationStartupReconciliation: () => Promise<void>;
  markFirstSnapshotServed: () => void;
  refreshAppMenuIfNeeded: (key: string) => void;
  refreshProjectForgePrMonitors: (controller: AppController) => Promise<void>;
  logError: (message: string, metadata?: Record<string, unknown>) => void;
}

export const createRemoteOperationsSupport = ({
  db,
  controller,
  hostEvents,
  hostTerminal,
  hostBrowser,
  hostDirectory,
  criticalStartupReconciliation,
  waitForOrchestrationStartupReconciliation,
  markFirstSnapshotServed,
  refreshAppMenuIfNeeded,
  refreshProjectForgePrMonitors,
  logError,
}: RemoteOperationsDeps): {
  remoteOperations: RemoteOperationRegistry;
  remoteEventSource: RemoteHostEventSource;
} => {
  const remoteOperations = new RemoteOperationRegistry(({ method, requestId, error }) => {
    if ([
      "ensureRunBrowser",
      "getRunBrowserPreview",
      "navigateRunBrowser",
      "runBrowserAction",
      "setRunBrowserViewport",
      "getRunBrowserElementCapture",
    ].includes(method)) {
      // Navigation errors can include sensitive target URLs. Browser artifacts
      // and input are deliberately excluded from persistent logs.
      logError("Remote browser operation failed.", { method, requestId });
      return;
    }
    logError("Remote operation failed.", { method, requestId, error });
  }, db);
  remoteOperations.register("getSnapshot", async () => {
    await criticalStartupReconciliation;
    const snapshot = await controller.getSnapshot();
    markFirstSnapshotServed();
    return snapshot;
  }, validateNoRemoteArgs);
  remoteOperations.register("refreshSnapshot", async () => {
    await criticalStartupReconciliation;
    const snapshot = await controller.refreshSnapshot();
    markFirstSnapshotServed();
    return snapshot;
  }, validateNoRemoteArgs);
  remoteOperations.register("refreshSnapshotIfChanged", async (knownRevision) => {
    await criticalStartupReconciliation;
    const update = remoteSnapshotUpdate(await controller.refreshSnapshot(), knownRevision);
    markFirstSnapshotServed();
    return update;
  }, (args): args is [string | null] => args.length === 1 && (args[0] === null || (typeof args[0] === "string" && args[0].length <= 128)));

  const validateSingleRemoteStringArg = (args: unknown[]): args is [string] =>
    args.length === 1 && typeof args[0] === "string";
  const validateHistoryPageArgs = (args: unknown[]): args is [string, UserAnchoredHistoryPageRequest] => {
    const request = args[1];
    return args.length === 2 && typeof args[0] === "string" && request != null && typeof request === "object" &&
      !Array.isArray(request) && typeof (request as Record<string, unknown>).beforeCursor === "string" &&
      typeof (request as Record<string, unknown>).snapshotRevision === "string";
  };
  const validateRunWorkspaceFileRemoteArgs = (args: unknown[]): args is [RunWorkspaceFileInput] => {
    const input = args[0];
    return args.length === 1 && input != null && typeof input === "object" && !Array.isArray(input) &&
      typeof (input as Record<string, unknown>).runId === "string" &&
      typeof (input as Record<string, unknown>).path === "string";
  };
  const validateRemoteStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");
  remoteOperations.register("getProjectBranches", (projectId) => controller.getProjectBranches(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectCurrentBranch", (projectId) => controller.getProjectCurrentBranch(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getRunVerification", (runId) => controller.getRunVerification(runId), validateSingleRemoteStringArg);
  remoteOperations.register("verifyRunRevision", (runId) => controller.verifyRunRevision(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("getCouncilRounds", (runId) => controller.getCouncilRounds(runId), validateSingleRemoteStringArg);
  remoteOperations.register("startCouncil", async (runId) => {
    await criticalStartupReconciliation;
    return controller.startCouncil(runId);
  }, validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("cancelCouncil", async (roundId) => {
    await criticalStartupReconciliation;
    return controller.cancelCouncil(roundId);
  }, validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register(
    "applyCouncilFindings",
    async (roundId, groupIds) => {
      await criticalStartupReconciliation;
      return controller.applyCouncilFindings(roundId, groupIds);
    },
    (args): args is [string, string[]] => args.length === 2 && typeof args[0] === "string" && validateRemoteStringArray(args[1]),
    "run:operate",
    true,
  );
  remoteOperations.register("cancelRunVerification", (runId) => controller.cancelRunVerification(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("getRunDetail", (runId) => controller.getRunDetail(runId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "getEarlierRunHistory",
    (runId, request) => controller.getEarlierRunHistory(runId, request),
    validateHistoryPageArgs,
  );
  remoteOperations.register("searchRunUserInput", (query) => controller.searchRunUserInput(query), validateSingleRemoteStringArg);
  remoteOperations.register(
    "getOrchestrationDetail",
    (coordinatorRunId) => controller.getOrchestrationDetail(coordinatorRunId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register(
    "getOrchestrationTaskDetail",
    (taskId) => controller.getOrchestrationTaskDetail(taskId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register(
    "getOrchestrationAdoptionPreview",
    (taskId) => controller.getOrchestrationAdoptionPreview(taskId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register(
    "getRunDeletionImpact",
    (runId) => controller.getRunDeletionImpact(runId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register(
    "getModelDeletionImpact",
    (modelId) => controller.getModelDeletionImpact(modelId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register("getRunWorktreeDiff", (runId) => controller.getRunWorktreeDiff(runId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "getRunWorktreeDiffSummary",
    (runId) => controller.getRunWorktreeDiffSummary(runId),
    validateSingleRemoteStringArg,
  );
  remoteOperations.register("getRunWorkspaceFile", (input) => controller.getRunWorkspaceFile(input), validateRunWorkspaceFileRemoteArgs);
  remoteOperations.register("getProjectLoopUiReviewImage", (reviewId) => controller.getProjectLoopUiReviewImage(reviewId), validateSingleRemoteStringArg);
  remoteOperations.register("getRunChat", (runId) => controller.getRunChat(runId), validateSingleRemoteStringArg);
  remoteOperations.register("getChatDetail", (chatId) => controller.getChatDetail(chatId), validateSingleRemoteStringArg);
  remoteOperations.register("getAttachmentBlob", (blobId) => controller.getAttachmentBlob(blobId),
    (args): args is [string] => args.length === 1 && isAttachmentBlobId(args[0]));
  remoteOperations.register("getStepContent", (kind, stepId) => controller.getStepContent(kind, stepId), isStepContentArgs);
  remoteOperations.register(
    "countContextTokens",
    (prompt, history) => controller.countContextTokens(prompt, history),
    (args): args is [string, string] => args.length === 2 && typeof args[0] === "string" && typeof args[1] === "string",
  );
  remoteOperations.register("getVisualReplyFrame", (runId, stepId) => controller.getVisualReplyFrameUrl(runId, stepId),
    defineRemoteArgsValidator<"getVisualReplyFrame">((args) => args.length === 2 && args.every((value) => typeof value === "string")));
  remoteOperations.register(
    "getEarlierChatHistory",
    (chatId, request) => controller.getEarlierChatHistory(chatId, request),
    validateHistoryPageArgs,
  );
  remoteOperations.register("listChats", () => controller.listChats(), validateNoRemoteArgs);
  remoteOperations.register("listBookmarkEntries", () => controller.listBookmarkEntries(), validateNoRemoteArgs);
  remoteOperations.register("getBookmarkWithSteps", (bookmarkId) => controller.getBookmarkWithSteps(bookmarkId), validateSingleRemoteStringArg);
  remoteOperations.register("searchBookmarks", (query) => controller.searchBookmarks(query), validateSingleRemoteStringArg);
  remoteOperations.register("searchChats", (query) => controller.searchChats(query), validateSingleRemoteStringArg);

  const isRemoteRecord = (value: unknown): value is Record<string, unknown> =>
    value != null && typeof value === "object" && !Array.isArray(value);
  const hasRemoteStringFields = (value: unknown, fields: string[]): boolean =>
    isRemoteRecord(value) && fields.every((field) => typeof value[field] === "string");
  const optionalRemoteRecord = (value: unknown): boolean => value === undefined || isRemoteRecord(value);
  const validateTwoRemoteStrings = defineRemoteArgsValidator<"commitRun">(
    (args) => args.length === 2 && args.every((value) => typeof value === "string"),
  );
  const validateRunInput = defineRemoteArgsValidator<"createRun">(
    (args) => args.length === 1 && hasRemoteStringFields(
      args[0],
      ["projectId", "providerAccountId", "modelId", "harnessType", "mode", "workspaceType", "prompt"],
    ),
  );
  const validateContinueRunInput = defineRemoteArgsValidator<"continueRun">(
    (args) => args.length === 1 && hasRemoteStringFields(
      args[0],
      ["sourceRunId", "providerAccountId", "modelId", "harnessType", "mode", "prompt"],
    ),
  );
  const validateFollowUpRun = defineRemoteArgsValidator<"followUpRun">(
    (args) => (args.length === 2 || args.length === 3) && typeof args[0] === "string" &&
      typeof args[1] === "string" && optionalRemoteRecord(args[2]),
  );
  const validateFollowUpChat = defineRemoteArgsValidator<"followUpChat">(
    (args) => (args.length === 2 || args.length === 3) && typeof args[0] === "string" &&
      typeof args[1] === "string" && optionalRemoteRecord(args[2]),
  );
  const validateQueueRunFollowUp = defineRemoteArgsValidator<"queueRunFollowUp">(isQueueFollowUpRemoteArgs);
  const validateQueueChatFollowUp = defineRemoteArgsValidator<"queueChatFollowUp">(isQueueFollowUpRemoteArgs);
  const validateUpdateRunFollowUpQueue = defineRemoteArgsValidator<"updateRunFollowUpQueue">(isUpdateFollowUpQueueRemoteArgs);
  const validateUpdateChatFollowUpQueue = defineRemoteArgsValidator<"updateChatFollowUpQueue">(isUpdateFollowUpQueueRemoteArgs);
  const validateShellApproval = defineRemoteArgsValidator<"respondToShellApproval">((args) => {
    // Persistent allowlist changes remain a trusted desktop-only operation.
    const decisions = new Set(["allow-once", "allow-for-run", "deny"]);
    return (args.length === 3 || args.length === 4) && typeof args[0] === "string" &&
      typeof args[1] === "string" && typeof args[2] === "string" && decisions.has(args[2]) && optionalRemoteRecord(args[3]);
  });
  const validateChatInput = defineRemoteArgsValidator<"createChat">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerAccountId", "modelId", "prompt"]),
  );
  const validateRunChatInput = defineRemoteArgsValidator<"createRunChat">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["modelId", "prompt"]),
  );
  const validateRunNoteCreate = defineRemoteArgsValidator<"addRunNote">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["content"]),
  );
  const validateRunNoteUpdate = defineRemoteArgsValidator<"updateRunNote">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !isRemoteRecord(args[1])) return false;
    const input = args[1];
    return Object.keys(input).length > 0 && Object.keys(input).every((field) => field === "content" || field === "status") &&
      (input.content === undefined || typeof input.content === "string") &&
      (input.status === undefined || input.status === "open" || input.status === "closed");
  });
  const validateSuggestPullRequestDescription = defineRemoteArgsValidator<"suggestRunPullRequestDescription">(
    (args) => args.length === 3 && args.every((value) => typeof value === "string"),
  );
  const validateSuggestPullRequestDraft = defineRemoteArgsValidator<"suggestRunPullRequestDraft">(
    (args) => args.length === 2 && args.every((value) => typeof value === "string"),
  );
  // Hosts before 0.7.4 accept the run id only; clients send the capture time once a host has returned one.
  const validateBrowserPreviewArgs = defineRemoteArgsValidator<"getRunBrowserPreview">(
    (args) => (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
      (args[1] == null || (typeof args[1] === "number" && Number.isFinite(args[1]))),
  );
  const validateOptionalSecondString = defineRemoteArgsValidator<"publishRunBranch">(
    (args) => (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
      (args[1] === undefined || typeof args[1] === "string"),
  );
  const validatePullRequest = defineRemoteArgsValidator<"createRunPullRequest">(
    (args) => args.length >= 3 && args.length <= 6 && args.slice(0, 3).every((value) => typeof value === "string") &&
      args.slice(3).every((value) => value == null || typeof value === "string"),
  );
  const validateProjectInput = defineRemoteArgsValidator<"addProject">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["repoPath"]) &&
      (!isRemoteRecord(args[0]) || args[0].name === undefined || typeof args[0].name === "string"),
  );
  const validateHostDirectoryInput = defineRemoteArgsValidator<"listHostDirectories">(
    (args) => args.length === 0 || (args.length === 1 && (args[0] === undefined ||
      (isRemoteRecord(args[0]) && (args[0].path === undefined || typeof args[0].path === "string")))),
  );
  const validateProjectAndBranchInput = <Method extends
    "createProjectBranch" | "renameProjectBranch" | "deleteProjectBranch" | "pushProjectBranch" | "getProjectBranchDeleteImpact" |
    "rebaseProjectBranch" | "deleteProjectRemoteBranch">(
    fields: string[],
  ) => defineRemoteArgsValidator<Method>(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], fields),
  );
  const validatePullProjectBranch = defineRemoteArgsValidator<"pullProjectBranch">(
    (args) => typeof args[0] === "string" && (args.length === 1 || (args.length === 2 && (args[1] === undefined ||
      (isRemoteRecord(args[1]) && (args[1].branchName === undefined || typeof args[1].branchName === "string"))))),
  );
  const validateMergeProjectBranch = defineRemoteArgsValidator<"mergeProjectBranch">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["branchName"]) &&
      isRemoteRecord(args[1]) && (args[1].mode === undefined || ["default", "no-ff", "ff-only"].includes(String(args[1].mode))),
  );
  const validateTerminalStart = defineRemoteArgsValidator<"runTerminalStart">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["sessionId", "cwd"]) && isRemoteRecord(args[0]) &&
      (args[0].runId === undefined || typeof args[0].runId === "string") &&
      (args[0].restart === undefined || typeof args[0].restart === "boolean") &&
      (args[0].shell === undefined || ["auto", "pwsh", "powershell", "cmd", "bash", "zsh", "sh"].includes(String(args[0].shell))),
  );
  const validateRunBrowserEnsure = defineRemoteArgsValidator<"ensureRunBrowser">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0]) || typeof args[0].runId !== "string" || !isRemoteRecord(args[0].viewport)) return false;
    const viewport = args[0].viewport;
    return typeof viewport.width === "number" && Number.isFinite(viewport.width) && viewport.width >= 1 && viewport.width <= 4_096 &&
      typeof viewport.height === "number" && Number.isFinite(viewport.height) && viewport.height >= 1 && viewport.height <= 4_096 &&
      (args[0].initialUrl === undefined || typeof args[0].initialUrl === "string");
  });
  const validateRunBrowserNavigate = defineRemoteArgsValidator<"navigateRunBrowser">((args) =>
    args.length === 1 && hasRemoteStringFields(args[0], ["runId", "url"]));
  const validateRunBrowserAction = defineRemoteArgsValidator<"runBrowserAction">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0]) || typeof args[0].runId !== "string") return false;
    const action = String(args[0].action);
    if (!["take-control", "release-control", "back", "forward", "reload", "stop", "start-inspect", "cancel-inspect", "remove-annotation", "clear-annotations"].includes(action)) {
      return false;
    }
    if (action === "remove-annotation") return typeof args[0].captureId === "string";
    if (action === "start-inspect" && args[0].annotationStartNumber !== undefined) {
      return Number.isInteger(args[0].annotationStartNumber) && Number(args[0].annotationStartNumber) >= 1 && Number(args[0].annotationStartNumber) <= 1_000;
    }
    return true;
  });
  const validateRunBrowserViewport = defineRemoteArgsValidator<"setRunBrowserViewport">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0]) || typeof args[0].runId !== "string" || !isRemoteRecord(args[0].viewport)) return false;
    const viewport = args[0].viewport;
    return typeof viewport.width === "number" && Number.isFinite(viewport.width) && viewport.width >= 1 && viewport.width <= 4_096 &&
      typeof viewport.height === "number" && Number.isFinite(viewport.height) && viewport.height >= 1 && viewport.height <= 4_096;
  });
  const validateRunBrowserCapture = defineRemoteArgsValidator<"getRunBrowserElementCapture">((args) =>
    args.length === 1 && hasRemoteStringFields(args[0], ["runId", "captureId"]));
  const validateTerminalWrite = defineRemoteArgsValidator<"runTerminalWrite">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["sessionId", "data"]) &&
      isRemoteRecord(args[0]) && String(args[0].data).length <= 65_536,
  );
  const validateTerminalResize = defineRemoteArgsValidator<"runTerminalResize">(
    (args) => args.length === 1 && isRemoteRecord(args[0]) && typeof args[0].sessionId === "string" &&
      Number.isInteger(args[0].cols) && Number.isInteger(args[0].rows) && Number(args[0].cols) >= 10 &&
      Number(args[0].cols) <= 500 && Number(args[0].rows) >= 2 && Number(args[0].rows) <= 300,
  );
  const validateProjectTaskCreate = defineRemoteArgsValidator<"createProjectTask">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["title", "prompt"]) &&
      isRemoteRecord(args[1]) && (args[1].attachments === undefined || Array.isArray(args[1].attachments)),
  );
  const validateProjectTaskUpdate = defineRemoteArgsValidator<"updateProjectTask">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !isRemoteRecord(args[1])) return false;
    const input = args[1];
    const statuses = new Set(["open", "in_progress", "in_review", "done"]);
    return (input.title === undefined || typeof input.title === "string") &&
      (input.prompt === undefined || typeof input.prompt === "string") &&
      (input.attachments === undefined || Array.isArray(input.attachments)) &&
      (input.status === undefined || (typeof input.status === "string" && statuses.has(input.status)));
  });
  const validateProjectTaskPrompt = defineRemoteArgsValidator<"generateProjectTaskRunPrompt">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["projectId", "title", "notes", "modelId"]),
  );
  const hasValidProjectAutomationFields = (input: Record<string, unknown>, partial: boolean): boolean => {
    const allowedFields = new Set([
      "name", "prompt", "attachments", "scheduleKind", "cronExpression", "runAtLocal", "timeZone", "modelId", "effort", "executionOptions",
      "workspaceType", "baseBranch", "onlyIfPreviousFinished", "enabled",
    ]);
    if (!Object.keys(input).every((field) => allowedFields.has(field))) return false;
    if (!partial && !["name", "prompt", "cronExpression", "modelId", "workspaceType"]
      .every((field) => typeof input[field] === "string")) return false;
    return ["name", "prompt", "cronExpression", "runAtLocal", "timeZone", "modelId", "effort"]
      .every((field) => input[field] === undefined || typeof input[field] === "string") &&
      (input.scheduleKind === undefined || isAutomationScheduleKind(input.scheduleKind)) &&
      (input.attachments === undefined || Array.isArray(input.attachments)) &&
      (input.executionOptions === undefined || isRemoteRecord(input.executionOptions)) &&
      (input.workspaceType === undefined || input.workspaceType === "worktree" || input.workspaceType === "copy") &&
      (input.baseBranch === undefined || input.baseBranch === null || typeof input.baseBranch === "string") &&
      ["onlyIfPreviousFinished", "enabled"].every((field) => input[field] === undefined || typeof input[field] === "boolean");
  };
  const validateProjectAutomationCreate = defineRemoteArgsValidator<"createProjectAutomation">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    hasValidProjectAutomationFields(args[1], false));
  const validateProjectAutomationUpdate = defineRemoteArgsValidator<"updateProjectAutomation">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    Object.keys(args[1]).length > 0 && hasValidProjectAutomationFields(args[1], true));
  const validateProjectInsight = defineRemoteArgsValidator<"generateProjectInsight">((args) => {
    if (args.length !== 1 || !hasRemoteStringFields(args[0], ["projectId", "kind"])) return false;
    const input = args[0] as Record<string, unknown>;
    const kinds = new Set<string>(PROJECT_INSIGHT_KINDS);
    return kinds.has(String(input.kind)) && (input.modelId === undefined || typeof input.modelId === "string");
  });
  const validateProjectActivityQuery = defineRemoteArgsValidator<"queryProjectActivity">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0])) return false;
    const input = args[0];
    const groupByValues = new Set(["day", "week", "month", "contributor", "module"]);
    return typeof input.projectId === "string" && typeof input.groupBy === "string" && groupByValues.has(input.groupBy) &&
      ["contributorKey", "modulePath", "dateFrom", "dateTo"].every((field) => input[field] === undefined || typeof input[field] === "string") &&
      (input.weekday === undefined || (Number.isInteger(input.weekday) && Number(input.weekday) >= 0 && Number(input.weekday) <= 6));
  });
  const validateProjectLabRun = defineRemoteArgsValidator<"runProjectLab">((args) => {
    if (args.length !== 1 || !hasRemoteStringFields(args[0], ["projectId"])) return false;
    const input = args[0] as Record<string, unknown>;
    return (input.mode === undefined || ["new-feature", "bugfix", "refactoring", "rfc-only"].includes(String(input.mode))) &&
      (input.origin === undefined || ["manual", "idle", "task"].includes(String(input.origin))) &&
      ["baseBranch", "topic", "implementationModelId", "reviewModelId"].every((field) =>
        input[field] === undefined || input[field] === null || typeof input[field] === "string");
  });
  const validateProjectLoopCreate = defineRemoteArgsValidator<"createProjectLoop">((args) => {
    if (args.length !== 1 || !hasRemoteStringFields(
      args[0], ["projectId", "name", "prompt", "runnerModelId", "mergePolicy", "uiChangePolicy"],
    )) return false;
    const input = args[0] as Record<string, unknown>;
    return ["auto-merge", "wait-for-approval"].includes(String(input.mergePolicy)) &&
      ["auto", "manual-approval", "ai-review"].includes(String(input.uiChangePolicy)) &&
      (input.prReviewPolicy === undefined || ["none", "ai-review"].includes(String(input.prReviewPolicy))) &&
      ["reviewModelId", "uiReviewInstructions", "baseBranch"].every((field) =>
        input[field] === undefined || input[field] === null || typeof input[field] === "string");
  });
  const validateLoopUiReview = defineRemoteArgsValidator<"respondToProjectLoopUiReview">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    (args[1].decision === "approve" || args[1].decision === "request-changes") &&
    (args[1].feedback === undefined || typeof args[1].feedback === "string"));
  const validateForgeRequestDetails = defineRemoteArgsValidator<"getProjectForgeRequestDetails">(
    (args) => args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl"]),
  );
  const validateRunForgeRequestDetails = defineRemoteArgsValidator<"getRunForgeRequestDetails">((args) =>
    (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
    (args[1] === undefined || (isRemoteRecord(args[1]) &&
      (args[1].refresh === undefined || typeof args[1].refresh === "boolean"))));
  const validateRunForgeRefresh = defineRemoteArgsValidator<"refreshRunForgeRequest">((args) =>
    (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
    (args[1] === undefined || (isRemoteRecord(args[1]) &&
      (args[1].automatic === undefined || typeof args[1].automatic === "boolean") &&
      (args[1].onOpen === undefined || typeof args[1].onOpen === "boolean"))));
  const validateUpdateRunForgeRequest = defineRemoteArgsValidator<"updateRunForgeRequest">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    ["mark-draft", "mark-ready", "close", "reopen"].includes(String(args[1].action)) &&
    (args[1].expectedHeadSha === undefined || typeof args[1].expectedHeadSha === "string"));
  const validateMergeRunForgeRequest = defineRemoteArgsValidator<"mergeRunForgeRequest">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["method", "expectedHeadSha"]) &&
    isRemoteRecord(args[1]) && String(args[1].expectedHeadSha).trim().length > 0 &&
    ["merge", "squash", "rebase"].includes(String(args[1].method)));
  const validateSetRunForgeLink = defineRemoteArgsValidator<"setRunForgeLink">((args) =>
    args.length === 2 && typeof args[0] === "string" && (args[1] === null || typeof args[1] === "string"));
  const validateStartPrWatch = defineRemoteArgsValidator<"startPrWatch">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !hasRemoteStringFields(args[1], ["prUrl"]) || !isRemoteRecord(args[1])) return false;
    const { options, takeOver } = args[1];
    return (takeOver === undefined || typeof takeOver === "boolean") && (options === undefined || (isRemoteRecord(options) &&
      ["checks", "feedback", "conflicts"].every((key) => options[key] === undefined || typeof options[key] === "boolean")));
  });
  const validateUpdateProjectForgeRequest =defineRemoteArgsValidator<"updateProjectForgeRequest">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "action"]) &&
    isRemoteRecord(args[1]) && ["mark-draft", "mark-ready", "close", "reopen"].includes(String(args[1].action)) &&
    (args[1].expectedHeadSha === undefined || typeof args[1].expectedHeadSha === "string"));
  const validateMergeProjectForgeRequest = defineRemoteArgsValidator<"mergeProjectForgeRequest">((args) =>
    args.length === 2 && typeof args[0] === "string" &&
    hasRemoteStringFields(args[1], ["prUrl", "method", "expectedHeadSha"]) && isRemoteRecord(args[1]) &&
    String(args[1].expectedHeadSha).trim().length > 0 && ["merge", "squash", "rebase"].includes(String(args[1].method)));
  const validateFetchForgeDiff = defineRemoteArgsValidator<"fetchProjectPrMrDiff">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !hasRemoteStringFields(args[1], ["prUrl"]) ||
      !isRemoteRecord(args[1])) return false;
    const input = args[1];
    return ["baseBranch", "commitSha"].every((field) => input[field] === undefined || typeof input[field] === "string");
  });
  const validateAnalyzeForgeDiff = defineRemoteArgsValidator<"analyzeProjectPrMrDiff">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "diff"]) &&
    isRemoteRecord(args[1]) && (args[1].modelId === undefined || typeof args[1].modelId === "string"));
  const validateListForgeRequests = defineRemoteArgsValidator<"listProjectForgeRequests">(
    (args) => (args.length === 1 || args.length === 2) && typeof args[0] === "string" &&
      (args[1] === undefined || (isRemoteRecord(args[1]) &&
        (args[1].state === undefined || ["open", "closed", "merged", "all"].includes(String(args[1].state))) &&
        (args[1].sourceBranch === undefined || typeof args[1].sourceBranch === "string") &&
        (args[1].sourceRepository === undefined || typeof args[1].sourceRepository === "string"))),
  );
  const validatePostForgeReview = defineRemoteArgsValidator<"postProjectPrMrReview">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "body", "event"]) &&
    isRemoteRecord(args[1]) && (args[1].event === "comment" || args[1].event === "approve"));
  const validateSubmitForgeComments = defineRemoteArgsValidator<"submitProjectPrMrComments">((args) => {
    if (args.length !== 2 || typeof args[0] !== "string" || !hasRemoteStringFields(args[1], ["prUrl"]) ||
      !isRemoteRecord(args[1]) || !Array.isArray(args[1].comments)) return false;
    const input = args[1];
    const comments = input.comments;
    const validLineNumber = (value: unknown) => value === null || Number.isInteger(value);
    return (input.body === undefined || typeof input.body === "string") &&
      (input.mode === undefined || input.mode === "review" || input.mode === "single") &&
      Array.isArray(comments) && comments.length <= 500 && comments.every((comment: unknown) =>
        hasRemoteStringFields(comment, ["oldPath", "newPath", "side", "changeType", "body"]) && isRemoteRecord(comment) &&
        (comment.side === "old" || comment.side === "new") &&
        ["insert", "delete", "normal"].includes(String(comment.changeType)) &&
        validLineNumber(comment.oldLineNumber) && validLineNumber(comment.newLineNumber));
  });
  const validateResolveForgeThread = defineRemoteArgsValidator<"resolveProjectPrMrReviewThread">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "threadId"]) &&
    isRemoteRecord(args[1]) && typeof args[1].resolved === "boolean");
  const validateReplyForgeThread = defineRemoteArgsValidator<"replyProjectPrMrReviewThread">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["prUrl", "threadId", "body"]) &&
    isRemoteRecord(args[1]) && (args[1].replyToCommentId === undefined || args[1].replyToCommentId === null ||
      typeof args[1].replyToCommentId === "string"));
  const isRemoteIssueNumber = (value: unknown): boolean => Number.isInteger(value) && Number(value) > 0;
  const isRemoteStringList = (value: unknown, limit: number): boolean =>
    Array.isArray(value) && value.length <= limit && value.every((entry) => typeof entry === "string" && entry.length <= 200);
  const optionalRemoteString = (value: unknown, limit: number): boolean =>
    value === undefined || (typeof value === "string" && value.length <= limit);
  const validateListForgeIssues = defineRemoteArgsValidator<"listProjectForgeIssues">((args) => {
    if ((args.length !== 1 && args.length !== 2) || typeof args[0] !== "string") return false;
    if (args[1] === undefined) return true;
    if (!isRemoteRecord(args[1])) return false;
    const input = args[1];
    return (input.state === undefined || ["open", "closed", "all"].includes(String(input.state))) &&
      (input.sort === undefined || ["updated", "created", "comments"].includes(String(input.sort))) &&
      (input.labels === undefined || isRemoteStringList(input.labels, 20)) &&
      ["assignee", "author", "milestone"].every((field) => optionalRemoteString(input[field], 200)) &&
      (input.page === undefined || (Number.isInteger(input.page) && Number(input.page) >= 1 && Number(input.page) <= 1_000)) &&
      (input.refresh === undefined || typeof input.refresh === "boolean");
  });
  const validateForgeIssueDetails = defineRemoteArgsValidator<"getProjectForgeIssueDetails">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) && isRemoteIssueNumber(args[1].issueNumber) &&
    (args[1].refresh === undefined || typeof args[1].refresh === "boolean"));
  const validateForgeIssueImage = defineRemoteArgsValidator<"getProjectForgeIssueImage">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["url"]) && isRemoteRecord(args[1]) &&
    String(args[1].url).length <= 2_000 && (args[1].issueNumber === undefined || isRemoteIssueNumber(args[1].issueNumber)) &&
    (args[1].includeReviews === undefined || typeof args[1].includeReviews === "boolean"));
  const hasValidForgeIssueFields = (input: Record<string, unknown>): boolean =>
    optionalRemoteString(input.title, 1_000) && optionalRemoteString(input.body, 200_000) &&
    (input.labels === undefined || isRemoteStringList(input.labels, 50)) &&
    (input.assignees === undefined || isRemoteStringList(input.assignees, 20)) &&
    (input.milestone === undefined || input.milestone === null || Number.isInteger(input.milestone));
  const validateCreateForgeIssue = defineRemoteArgsValidator<"createProjectForgeIssue">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["title", "body"]) &&
    isRemoteRecord(args[1]) && hasValidForgeIssueFields(args[1]) &&
    (args[1].confidential === undefined || typeof args[1].confidential === "boolean"));
  const validateUpdateForgeIssue = defineRemoteArgsValidator<"updateProjectForgeIssue">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) && isRemoteIssueNumber(args[1].issueNumber) &&
    hasValidForgeIssueFields(args[1]) &&
    (args[1].state === undefined || args[1].state === "open" || args[1].state === "closed") &&
    (args[1].closeReason === undefined || args[1].closeReason === "completed" || args[1].closeReason === "not_planned"));
  const validateCommentForgeIssue = defineRemoteArgsValidator<"commentProjectForgeIssue">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["body"]) &&
    isRemoteRecord(args[1]) && isRemoteIssueNumber(args[1].issueNumber) && String(args[1].body).length <= 200_000);
  const validateAssistForgeIssue = defineRemoteArgsValidator<"assistProjectForgeIssue">((args) =>
    args.length === 2 && typeof args[0] === "string" && hasRemoteStringFields(args[1], ["kind", "modelId"]) &&
    isRemoteRecord(args[1]) && isRemoteIssueNumber(args[1].issueNumber) &&
    ["summary", "triage", "reply"].includes(String(args[1].kind)) &&
    optionalRemoteString(args[1].instructions, 4_000) && optionalRemoteString(args[1].runId, 200));
  const validateStringArrayArg = defineRemoteArgsValidator<"reorderProjects">(
    (args) => args.length === 1 && validateRemoteStringArray(args[0]),
  );
  const validateProviderAccount = defineRemoteArgsValidator<"addProviderAccount">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerType", "label", "apiKey"]) &&
      isRemoteRecord(args[0]) && ["ai-sdk", "openrouter", "azure-legacy", "codex-cli", "claude-code", "cursor-agent", "acp"].includes(String(args[0].providerType)) &&
      (args[0].apiBaseUrl === undefined || args[0].apiBaseUrl === null || typeof args[0].apiBaseUrl === "string") &&
      (args[0].config === undefined || isRemoteRecord(args[0].config)),
  );
  const validateModel = defineRemoteArgsValidator<"addModel">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerAccountId", "modelId", "displayName"]) &&
      isRemoteRecord(args[0]) &&
      (args[0].baseUrlOverride === undefined || args[0].baseUrlOverride === null || typeof args[0].baseUrlOverride === "string") &&
      (args[0].config === undefined || isRemoteRecord(args[0].config)) &&
      (args[0].capabilities === undefined || isRemoteRecord(args[0].capabilities)) &&
      (args[0].enabled === undefined || typeof args[0].enabled === "boolean"),
  );
  const validateAvailableProviderModels = defineRemoteArgsValidator<"listAvailableProviderModels">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerAccountId"]),
  );
  const remoteAppSettingKeys = new Set<string>(Object.values(APP_SETTING_KEYS).filter((key) =>
    !key.startsWith("remoteAccess.")));
  const validateAppSetting = defineRemoteArgsValidator<"setAppSetting">(
    (args) => args.length === 2 && typeof args[0] === "string" && remoteAppSettingKeys.has(args[0]) &&
      typeof args[1] === "string" && args[1].length <= 1_000_000,
  );
  const validateProviderCliUpdateArgs = defineRemoteArgsValidator<"runProviderCliUpdate">(
    (args) => args.length === 1 && isProviderCliUpdateProviderType(args[0]),
  );
  const validateNetworkProxySettings = defineRemoteArgsValidator<"saveNetworkProxySettings">((args) => {
    if (args.length !== 1 || !isRemoteRecord(args[0])) return false;
    const input = args[0];
    return typeof input.enabled === "boolean" && (input.protocol === "http" || input.protocol === "https") &&
      ["host", "port", "username"].every((field) => typeof input[field] === "string") &&
      (input.password === undefined || typeof input.password === "string") &&
      (input.clearSavedPassword === undefined || typeof input.clearSavedPassword === "boolean");
  });
  const validateForgeMonitorSettings = defineRemoteArgsValidator<"saveProjectForgePrMonitorSettings">((args) =>
    args.length === 2 && typeof args[0] === "string" && isRemoteRecord(args[1]) &&
    Number.isFinite(args[1].intervalMinutes) && Number(args[1].intervalMinutes) >= 0);
  const validateOrchestrationTaskMessage = defineRemoteArgsValidator<"sendOrchestrationTaskMessage">((args) =>
    args.length === 1 && hasRemoteStringFields(args[0], ["taskId", "content"]));
  const validateOrchestrationAdoption = defineRemoteArgsValidator<"decideOrchestrationAdoption">((args) =>
    args.length === 1 && hasRemoteStringFields(args[0], ["taskId", "decision"]) &&
    isRemoteRecord(args[0]) && ["approve", "reject", "undo"].includes(String(args[0].decision)) &&
    (args[0].resultId === undefined || typeof args[0].resultId === "string"));

  remoteOperations.register("getRunPublishOptions", (runId) => controller.getRunPublishOptions(runId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectBranchOverview", (projectId) => controller.getProjectBranchOverview(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectForgeAuthStatus", (projectId) => controller.getProjectForgeAuthStatus(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getNetworkProxySettings", () => controller.getNetworkProxySettings(), validateNoRemoteArgs, "admin");
  const validateUsageCostReportInput = defineRemoteArgsValidator<"getUsageCostReport">((args) =>
    args.length === 1 && isRemoteRecord(args[0]) &&
    (args[0].rangeDays === null || (typeof args[0].rangeDays === "number" && Number.isFinite(args[0].rangeDays))) &&
    (args[0].scope === undefined || args[0].scope === "buildwarden" || args[0].scope === "account") &&
    (args[0].refreshPricing === undefined || typeof args[0].refreshPricing === "boolean"));
  // A read: it only reports recorded usage. Turning tracking on and editing prices stay admin-only settings.
  remoteOperations.register("getUsageCostReport", (input) => controller.getUsageCostReport(input), validateUsageCostReportInput);
  remoteOperations.register("getSubscriptionLimits", (input) => controller.getSubscriptionLimits(input), defineRemoteArgsValidator<"getSubscriptionLimits">((args) =>
    args.length === 1 && isRemoteRecord(args[0]) && (args[0].refresh === undefined || typeof args[0].refresh === "boolean")));
  remoteOperations.register("getSubscriptionLimitsAvailability", () => controller.getSubscriptionLimitsAvailability(), validateNoRemoteArgs);
  remoteOperations.register("useSubscriptionReset", (input) => controller.useSubscriptionReset(input), defineRemoteArgsValidator<"useSubscriptionReset">((args) =>
    args.length === 1 && isRemoteRecord(args[0]) && typeof args[0].accountId === "string" && args[0].accountId.length > 0 && typeof args[0].actionToken === "string" && /^[\da-f-]{36}$/i.test(args[0].actionToken)), "admin", true);
  // Updating a CLI runs an installer on the host; admin sessions can already change settings and use the terminal.
  remoteOperations.register("getProviderCliUpdates", () => controller.getProviderCliUpdates(), validateNoRemoteArgs, "admin");
  remoteOperations.register("checkProviderCliUpdates", () => controller.checkProviderCliUpdates(), validateNoRemoteArgs, "admin", true);
  remoteOperations.register("runProviderCliUpdate", (providerType) => controller.runProviderCliUpdate(providerType), validateProviderCliUpdateArgs, "admin", true);
  // Processes are read with the session's state scope; acting on them needs the owner's operate scope.
  remoteOperations.register("getOwnedProcesses", (owner) => controller.getOwnedProcesses(owner),
    defineRemoteArgsValidator<"getOwnedProcesses">(isOwnedProcessesRemoteArgs));
  remoteOperations.register("getOwnedProcessOutput", (owner, processId, cursor) => controller.getOwnedProcessOutput(owner, processId, cursor),
    defineRemoteArgsValidator<"getOwnedProcessOutput">(isOwnedProcessOutputRemoteArgs));
  remoteOperations.register("manageRunOwnedProcesses", (input) => controller.manageOwnedProcesses(input),
    defineRemoteArgsValidator<"manageRunOwnedProcesses">(isManageOwnedProcessesRemoteArgs("run")), "run:operate", true);
  remoteOperations.register("manageChatOwnedProcesses", (input) => controller.manageOwnedProcesses(input),
    defineRemoteArgsValidator<"manageChatOwnedProcesses">(isManageOwnedProcessesRemoteArgs("chat")), "chat:operate", true);
  remoteOperations.register("checkProjectFolderGitStatus", (repoPath) => controller.checkProjectFolderGitStatus(repoPath), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("getProjectLoopDetail", (loopId) => controller.getProjectLoopDetail(loopId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("getProjectLabThreadDetail", (threadId) => controller.getProjectLabThreadDetail(threadId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectInsights", (projectId) => controller.getProjectInsights(projectId), validateSingleRemoteStringArg);
  remoteOperations.register("getProjectLoopAvailability", (projectId) => controller.getProjectLoopAvailability(projectId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("getProjectForgePrMonitorSettings", (projectId) => controller.getProjectForgePrMonitorSettings(projectId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("listProjectForgeRequests", (projectId, input) => controller.listProjectForgeRequests(projectId, input), validateListForgeRequests, "git:write");
  remoteOperations.register(
    "getProjectForgeRequestDetails",
    (projectId, input) => controller.getProjectForgeRequestDetails(projectId, input),
    validateForgeRequestDetails,
    "git:write",
  );
  remoteOperations.register(
    "getProjectForgeRequestStatus",
    (projectId, input) => controller.getProjectForgeRequestStatus(projectId, input),
    validateForgeRequestDetails,
    "git:write",
  );
  remoteOperations.register("getProjectCodeMap", (projectId) => controller.getProjectCodeMap(projectId), validateSingleRemoteStringArg, "git:write");
  remoteOperations.register("listProjectForgeIssues", (projectId, input) => controller.listProjectForgeIssues(projectId, input), validateListForgeIssues, "git:write");
  remoteOperations.register("getProjectForgeIssueDetails", (projectId, input) => controller.getProjectForgeIssueDetails(projectId, input), validateForgeIssueDetails, "git:write");
  remoteOperations.register("getProjectForgeIssueImage", (projectId, input) => controller.getProjectForgeIssueImage(projectId, input), validateForgeIssueImage, "git:write");
  remoteOperations.register("getProjectForgeIssueMetadata", (projectId) => controller.getProjectForgeIssueMetadata(projectId), validateSingleRemoteStringArg, "git:write");
  remoteOperations.register("createProjectForgeIssue", (projectId, input) => controller.createProjectForgeIssue(projectId, input), validateCreateForgeIssue, "git:write", true);
  remoteOperations.register("updateProjectForgeIssue", (projectId, input) => controller.updateProjectForgeIssue(projectId, input), validateUpdateForgeIssue, "git:write", true);
  remoteOperations.register("commentProjectForgeIssue", (projectId, input) => controller.commentProjectForgeIssue(projectId, input), validateCommentForgeIssue, "git:write", true);
  remoteOperations.register("assistProjectForgeIssue", (projectId, input) => controller.assistProjectForgeIssue(projectId, input), validateAssistForgeIssue, "git:write", true);
  remoteOperations.register("getRunForgeRequestDetails", (runId, options) => controller.getRunForgeRequestDetails(runId, options), validateRunForgeRequestDetails);
  remoteOperations.register("refreshRunForgeRequest", (runId, options) => controller.refreshRunForgeRequest(runId, options), validateRunForgeRefresh);
  remoteOperations.register("getRunForgeRequestDiff", (runId) => controller.getRunForgeRequestDiff(runId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "fetchProjectPrMrDiff",
    (projectId, input) => controller.fetchProjectPrMrDiff(projectId, input),
    validateFetchForgeDiff,
    "git:write",
    true,
  );
  remoteOperations.register("listAvailableProviderModels", (input) => controller.listAvailableProviderModels(input), validateAvailableProviderModels, "admin");
  remoteOperations.register("getAppPaths", () => controller.getAppPaths(), validateNoRemoteArgs, "admin");
  remoteOperations.register("getDetectedCodexInstallation", () => controller.getDetectedCodexInstallation(), validateNoRemoteArgs, "admin");
  remoteOperations.register("getDetectedClaudeInstallation", () => controller.getDetectedClaudeInstallation(), validateNoRemoteArgs, "admin");
  remoteOperations.register("getDetectedCursorInstallation", () => controller.getDetectedCursorInstallation(), validateNoRemoteArgs, "admin");
  remoteOperations.register("importSkill", (input) => controller.importSkill(input), defineRemoteArgsValidator<"importSkill">((args) => args.length === 1 && isSkillImportInput(args[0])), "admin", true);
  remoteOperations.register("removeImportedSkill", (id) => controller.removeImportedSkill(id), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("getSessionSkills", (kind, id) => controller.getSessionSkills(kind, id), defineRemoteArgsValidator<"getSessionSkills">((args) => args.length === 2 && (args[0] === "run" || args[0] === "chat") && typeof args[1] === "string"));
  remoteOperations.register("setSessionSkills", (kind, id, ids) => controller.setSessionSkills(kind, id, ids), defineRemoteArgsValidator<"setSessionSkills">((args) => args.length === 3 && (args[0] === "run" || args[0] === "chat") && typeof args[1] === "string" && isSkillSelection(args[2])), "admin", true);
  remoteOperations.register("listIntegratedSkills", () => controller.listIntegratedSkills(), validateNoRemoteArgs, "admin");
  remoteOperations.register("getIntegratedSkillContent", (skillId) => controller.getIntegratedSkillContent(skillId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("checkProjectGitConversion", (projectId) => controller.checkProjectGitConversion(projectId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "getProjectBranchDeleteImpact",
    (projectId, input) => controller.getProjectBranchDeleteImpact(projectId, input),
    validateProjectAndBranchInput<"getProjectBranchDeleteImpact">(["branchName"]),
  );
  remoteOperations.register("listHostDirectories", (input) => hostDirectory.list(input), validateHostDirectoryInput, "admin");

  remoteOperations.register("createRun", (input) => controller.createRun(input), validateRunInput, "run:operate", true);
  remoteOperations.register("continueRun", (input) => controller.continueRun(input), validateContinueRunInput, "run:operate", true);
  remoteOperations.register("followUpRun", (runId, prompt, options) => controller.followUpRun(runId, prompt, options), validateFollowUpRun, "run:operate", true);
  remoteOperations.register("queueRunFollowUp", (runId, prompt, options, delivery) =>
    controller.queueRunFollowUp(runId, prompt, omittedRemoteArg(options), omittedRemoteArg(delivery)), validateQueueRunFollowUp, "run:operate", true);
  remoteOperations.register("updateRunFollowUpQueue", (runId, action) => controller.updateRunFollowUpQueue(runId, action), validateUpdateRunFollowUpQueue, "run:operate", true);
  remoteOperations.register("cancelRun", (runId) => controller.cancelRun(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("cancelRunShell", (runId, toolCallId) => controller.cancelRunShell(runId, toolCallId), validateTwoRemoteStrings, "run:operate", true);
  remoteOperations.register("resumeRunFromCheckpoint", (runId) => controller.resumeRunFromCheckpoint(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("recoverInterruptedRun", (runId) => controller.recoverInterruptedRun(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("getRunRewindHistory", (runId) => controller.getRunRewindHistory(runId), validateSingleRemoteStringArg);
  remoteOperations.register("rewindRun", (input) => controller.rewindRun(input), defineRemoteArgsValidator<"rewindRun">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["runId", "restorePointId"]) && isRemoteRecord(args[0]) &&
      ["conversation", "conversation-and-files"].includes(String(args[0].mode))), ["run:operate", "git:write"], true);
  remoteOperations.register("forkRun", (input) => controller.forkRun(input), defineRemoteArgsValidator<"forkRun">(
    (args) => args.length === 1 && hasRemoteStringFields(args[0], ["runId", "stepId"])), ["run:operate", "git:write"], true);
  remoteOperations.register("undoRunToLastPrompt", (runId) => controller.undoRunToLastPrompt(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("deleteRun", (runId) => controller.deleteRun(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register(
    "pauseOrchestration",
    (coordinatorRunId) => controller.pauseOrchestration(coordinatorRunId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "resumeOrchestration",
    (coordinatorRunId) => controller.resumeOrchestration(coordinatorRunId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "cancelOrchestration",
    (coordinatorRunId) => controller.cancelOrchestration(coordinatorRunId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "finishOrchestration",
    (coordinatorRunId) => controller.finishOrchestration(coordinatorRunId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "sendOrchestrationTaskMessage",
    (input) => controller.sendOrchestrationTaskMessage(input),
    validateOrchestrationTaskMessage,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "retryOrchestrationTask",
    (taskId) => controller.retryOrchestrationTask(taskId),
    validateSingleRemoteStringArg,
    "run:operate",
    true,
  );
  remoteOperations.register(
    "decideOrchestrationAdoption",
    async (input) => {
      await waitForOrchestrationStartupReconciliation();
      return controller.decideOrchestrationAdoption(input);
    },
    validateOrchestrationAdoption,
    ["run:operate", "git:write"],
    true,
  );
  remoteOperations.register(
    "refreshOrchestrationTeam",
    (coordinatorRunId) => controller.refreshOrchestrationTeam(coordinatorRunId),
    validateSingleRemoteStringArg,
    ["run:operate", "admin"],
    true,
  );
  remoteOperations.register(
    "setRunListVisibility",
    (runId, visibility) => controller.setRunListVisibility(runId, visibility),
    defineRemoteArgsValidator<"setRunListVisibility">((args) =>
      args.length === 2 && typeof args[0] === "string" && (args[1] === "default" || args[1] === "for-later")),
    "run:operate",
    true,
  );
  remoteOperations.register("createRunSection", (name, color) => controller.createRunSection(name, color),
    defineRemoteArgsValidator<"createRunSection">((args) => (args.length === 1 || args.length === 2 && isRunSectionColor(args[1])) && isRunSectionName(args[0])), "run:operate", true);
  remoteOperations.register("setRunSectionColor", (id, color) => controller.setRunSectionColor(id, color),
    defineRemoteArgsValidator<"setRunSectionColor">((args) => args.length === 2 && typeof args[0] === "string" && isRunSectionColor(args[1])), "run:operate", true);
  remoteOperations.register("renameRunSection", (id, name) => controller.renameRunSection(id, name),
    defineRemoteArgsValidator<"renameRunSection">((args) => args.length === 2 && typeof args[0] === "string" && isRunSectionName(args[1])), "run:operate", true);
  remoteOperations.register("deleteRunSection", (id) => controller.deleteRunSection(id), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("reorderRunSections", (ids) => controller.reorderRunSections(ids),
    defineRemoteArgsValidator<"reorderRunSections">((args) => args.length === 1 && Array.isArray(args[0]) &&
      args[0].length <= 100 && args[0].every((id) => typeof id === "string")), "run:operate", true);
  remoteOperations.register("updateRunOrganization", (id, input) => controller.updateRunOrganization(id, input),
    defineRemoteArgsValidator<"updateRunOrganization">((args) => args.length === 2 && typeof args[0] === "string" &&
      isUpdateRunOrganizationInput(args[1])), "run:operate", true);
  for (const method of ["addBookmark", "removeBookmark", "removeBookmarkById"] as const) {
    remoteOperations.register(method, (id) => controller[method](id), validateSingleRemoteStringArg, "run:operate", true);
  }
  remoteOperations.register("addRunNote", (runId, input) => controller.addRunNote(runId, input), validateRunNoteCreate, "run:operate", true);
  remoteOperations.register("updateRunNote", (noteId, input) => controller.updateRunNote(noteId, input), validateRunNoteUpdate, "run:operate", true);
  remoteOperations.register("deleteRunNote", (noteId) => controller.deleteRunNote(noteId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register(
    "respondToShellApproval",
    (runId, requestId, decision, options) => controller.respondToShellApproval(runId, requestId, decision, options),
    validateShellApproval,
    "approval:respond",
    true,
  );
  registerUserInputRemoteOperations(remoteOperations, controller);
  remoteOperations.register("createChat", (input) => controller.createChat(input), validateChatInput, "chat:operate", true);
  remoteOperations.register("createRunChat", (runId, input) => controller.createRunChat(runId, input), validateRunChatInput, "chat:operate", true);
  remoteOperations.register("followUpChat", (chatId, prompt, options) => controller.followUpChat(chatId, prompt, options), validateFollowUpChat, "chat:operate", true);
  remoteOperations.register("queueChatFollowUp", (chatId, prompt, options, delivery) =>
    controller.queueChatFollowUp(chatId, prompt, omittedRemoteArg(options), omittedRemoteArg(delivery)), validateQueueChatFollowUp, "chat:operate", true);
  remoteOperations.register("updateChatFollowUpQueue", (chatId, action) => controller.updateChatFollowUpQueue(chatId, action), validateUpdateChatFollowUpQueue, "chat:operate", true);
  remoteOperations.register("cancelChat", (chatId) => controller.cancelChat(chatId), validateSingleRemoteStringArg, "chat:operate", true);
  remoteOperations.register("deleteChat", (chatId) => controller.deleteChat(chatId), validateSingleRemoteStringArg, "chat:operate", true);
  for (const method of ["addChatBookmark", "removeChatBookmark", "removeChatBookmarkById"] as const) {
    remoteOperations.register(method, (id) => controller[method](id), validateSingleRemoteStringArg, "chat:operate", true);
  }

  remoteOperations.register("createProjectTask", (projectId, input) => controller.createProjectTask(projectId, input), validateProjectTaskCreate, "admin", true);
  remoteOperations.register("getProjectTask", (taskId) => controller.getProjectTask(taskId), validateSingleRemoteStringArg);
  remoteOperations.register("updateProjectTask", (taskId, input) => controller.updateProjectTask(taskId, input), validateProjectTaskUpdate, "admin", true);
  remoteOperations.register("deleteProjectTask", (taskId) => controller.deleteProjectTask(taskId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("generateProjectTaskRunPrompt", (input) => controller.generateProjectTaskRunPrompt(input), validateProjectTaskPrompt, "admin", true);
  remoteOperations.register("getProjectAutomation", (automationId) => controller.getProjectAutomation(automationId), validateSingleRemoteStringArg);
  remoteOperations.register(
    "createProjectAutomation",
    (projectId, input) => controller.createProjectAutomation(projectId, input),
    validateProjectAutomationCreate,
    "admin",
    true,
  );
  remoteOperations.register(
    "updateProjectAutomation",
    (automationId, input) => controller.updateProjectAutomation(automationId, input),
    validateProjectAutomationUpdate,
    "admin",
    true,
  );
  remoteOperations.register("deleteProjectAutomation", (automationId) => controller.deleteProjectAutomation(automationId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("runProjectAutomationNow", (automationId) => controller.runProjectAutomationNow(automationId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register(
    "answerAutomationQuestion",
    (input) => controller.answerAutomationQuestion(input),
    defineRemoteArgsValidator<"answerAutomationQuestion">((args) => args.length === 1 && isAnswerAutomationQuestionInput(args[0])),
    "approval:respond",
    true,
  );
  remoteOperations.register("retryAutomationWorkflowRun", (workflowRunId) => controller.retryAutomationWorkflowRun(workflowRunId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("cancelAutomationWorkflowRun", (workflowRunId) => controller.cancelAutomationWorkflowRun(workflowRunId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("generateProjectInsight", (input) => controller.generateProjectInsight(input), validateProjectInsight, "admin", true);
  remoteOperations.register("queryProjectActivity", (input) => controller.queryProjectActivity(input), validateProjectActivityQuery);
  remoteOperations.register("runProjectLab", (input) => controller.runProjectLab(input), validateProjectLabRun, "admin", true);
  remoteOperations.register("deleteProjectLabThread", (threadId) => controller.deleteProjectLabThread(threadId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("createProjectLoop", (input) => controller.createProjectLoop(input), validateProjectLoopCreate, "admin", true);
  remoteOperations.register("cancelProjectLoop", (loopId) => controller.cancelProjectLoop(loopId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("resumeProjectLoop", (loopId) => controller.resumeProjectLoop(loopId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("deleteProjectLoop", (loopId) => controller.deleteProjectLoop(loopId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register(
    "respondToProjectLoopUiReview",
    (reviewId, input) => controller.respondToProjectLoopUiReview(reviewId, input),
    validateLoopUiReview,
    "admin",
    true,
  );
  remoteOperations.register(
    "analyzeProjectPrMrDiff",
    (projectId, input) => controller.analyzeProjectPrMrDiff(projectId, input),
    validateAnalyzeForgeDiff,
    "git:write",
    true,
  );
  remoteOperations.register(
    "postProjectPrMrReview",
    (projectId, input) => controller.postProjectPrMrReview(projectId, input),
    validatePostForgeReview,
    "git:write",
    true,
  );
  remoteOperations.register(
    "submitProjectPrMrComments",
    (projectId, input) => controller.submitProjectPrMrComments(projectId, input),
    validateSubmitForgeComments,
    "git:write",
    true,
  );
  remoteOperations.register(
    "replyProjectPrMrReviewThread",
    (projectId, input) => controller.replyProjectPrMrReviewThread(projectId, input),
    validateReplyForgeThread,
    "git:write",
    true,
  );
  remoteOperations.register(
    "resolveProjectPrMrReviewThread",
    (projectId, input) => controller.resolveProjectPrMrReviewThread(projectId, input),
    validateResolveForgeThread,
    "git:write",
    true,
  );
  remoteOperations.register("updateRunForgeRequest", (runId, input) => controller.updateRunForgeRequest(runId, input), validateUpdateRunForgeRequest, "git:write", true);
  remoteOperations.register("mergeRunForgeRequest", (runId, input) => controller.mergeRunForgeRequest(runId, input), validateMergeRunForgeRequest, "git:write", true);
  remoteOperations.register("getRunPrWatchCandidates", (runId) => controller.getRunPrWatchCandidates(runId), validateSingleRemoteStringArg);
  remoteOperations.register("setRunForgeLink", (runId, prUrl) => controller.setRunForgeLink(runId, prUrl), validateSetRunForgeLink, "git:write", true);
  remoteOperations.register("startPrWatch", (runId, input) => controller.startPrWatch(runId, input), validateStartPrWatch, ["run:operate", "git:write"], true);
  remoteOperations.register("stopPrWatch", (runId) => controller.stopPrWatch(runId), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("resumePrWatch", (runId) => controller.resumePrWatch(runId), validateSingleRemoteStringArg, ["run:operate", "git:write"], true);
  remoteOperations.register("getProjectPrWatchInstructions", (projectId) => controller.getProjectPrWatchInstructions(projectId), validateSingleRemoteStringArg, "admin");
  remoteOperations.register("saveProjectPrWatchInstructions", (projectId, instructions) => controller.saveProjectPrWatchInstructions(projectId, instructions), validateTwoRemoteStrings, "admin", true);
  remoteOperations.register("updateProjectForgeRequest", (projectId, input) => controller.updateProjectForgeRequest(projectId, input), validateUpdateProjectForgeRequest, "git:write", true);
  remoteOperations.register("mergeProjectForgeRequest", (projectId, input) => controller.mergeProjectForgeRequest(projectId, input), validateMergeProjectForgeRequest, "git:write", true);

  remoteOperations.register("commitRun", (runId, message) => controller.commitRun(runId, message), validateTwoRemoteStrings, "git:write", true);
  remoteOperations.register("suggestCommitMessage", (runId) => controller.suggestCommitMessage(runId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register("createRunLocalBranch", (runId, branchName) => controller.createRunLocalBranch(runId, branchName), validateTwoRemoteStrings, "git:write", true);
  remoteOperations.register("renameRunTitle", (id, title) => controller.renameRunTitle(id, title), validateTwoRemoteStrings, "run:operate", true);
  remoteOperations.register("regenerateRunTitle", (id) => controller.regenerateRunTitle(id), validateSingleRemoteStringArg, "run:operate", true);
  remoteOperations.register("renameChatTitle", (id, title) => controller.renameChatTitle(id, title), validateTwoRemoteStrings, "chat:operate", true);
  remoteOperations.register("regenerateChatTitle", (id) => controller.regenerateChatTitle(id), validateSingleRemoteStringArg, "chat:operate", true);
  remoteOperations.register("suggestRunBranchName", (runId) => controller.suggestRunBranchName(runId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register("publishRunBranch", (runId, branchName) => controller.publishRunBranch(runId, branchName), validateOptionalSecondString, "git:write", true);
  remoteOperations.register(
    "createRunPullRequest",
    (runId, targetBranch, title, sourceBranchName, description, commitMessage) =>
      controller.createRunPullRequest(runId, targetBranch, title, sourceBranchName, description, commitMessage),
    validatePullRequest,
    "git:write",
    true,
  );
  remoteOperations.register(
    "suggestRunPullRequestDraft",
    (runId, targetBranch) => controller.suggestRunPullRequestDraft(runId, targetBranch),
    validateSuggestPullRequestDraft,
    "git:write",
    true,
  );
  remoteOperations.register(
    "suggestRunPullRequestDescription",
    (runId, targetBranch, title) => controller.suggestRunPullRequestDescription(runId, targetBranch, title),
    validateSuggestPullRequestDescription,
    "git:write",
    true,
  );
  remoteOperations.register("checkoutProjectBranch", (projectId, branchName) => controller.checkoutProjectBranch(projectId, branchName), validateTwoRemoteStrings, "git:write", true);
  remoteOperations.register("fetchProjectBranches", (projectId) => controller.fetchProjectBranches(projectId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register(
    "createProjectBranch",
    (projectId, input) => controller.createProjectBranch(projectId, input),
    validateProjectAndBranchInput<"createProjectBranch">(["branchName", "startPoint"]),
    "git:write",
    true,
  );
  remoteOperations.register(
    "renameProjectBranch",
    (projectId, input) => controller.renameProjectBranch(projectId, input),
    validateProjectAndBranchInput<"renameProjectBranch">(["oldName", "newName"]),
    "git:write",
    true,
  );
  remoteOperations.register(
    "deleteProjectBranch",
    (projectId, input) => controller.deleteProjectBranch(projectId, input),
    validateProjectAndBranchInput<"deleteProjectBranch">(["branchName"]),
    "git:write",
    true,
  );
  remoteOperations.register("pullProjectBranch", (projectId, input) => controller.pullProjectBranch(projectId, input), validatePullProjectBranch, "git:write", true);
  remoteOperations.register(
    "pushProjectBranch",
    (projectId, input) => controller.pushProjectBranch(projectId, input),
    validateProjectAndBranchInput<"pushProjectBranch">(["branchName"]),
    "git:write",
    true,
  );
  remoteOperations.register("mergeProjectBranch", (projectId, input) => controller.mergeProjectBranch(projectId, input), validateMergeProjectBranch, "git:write", true);
  remoteOperations.register(
    "rebaseProjectBranch",
    (projectId, input) => controller.rebaseProjectBranch(projectId, input),
    validateProjectAndBranchInput<"rebaseProjectBranch">(["onto"]),
    "git:write",
    true,
  );
  remoteOperations.register("abortProjectGitOperation", (projectId) => controller.abortProjectGitOperation(projectId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register(
    "deleteProjectRemoteBranch",
    (projectId, input) => controller.deleteProjectRemoteBranch(projectId, input),
    validateProjectAndBranchInput<"deleteProjectRemoteBranch">(["branchName"]),
    "git:write",
    true,
  );
  remoteOperations.register("convertProjectToGit", (projectId) => controller.convertProjectToGit(projectId), validateSingleRemoteStringArg, "git:write", true);
  remoteOperations.register(
    "updateProjectBaseBranch",
    (projectId, branchName) => controller.updateProjectBaseBranch(projectId, branchName),
    validateTwoRemoteStrings,
    "git:write",
    true,
  );
  remoteOperations.register("addProject", (input) => controller.addProject(input), validateProjectInput, "admin", true);
  remoteOperations.register("reorderProjects", (projectIds) => controller.reorderProjects(projectIds), validateStringArrayArg, "admin", true);
  remoteOperations.register("addProviderAccount", (input) => controller.addProviderAccount(input), validateProviderAccount, "admin", true);
  remoteOperations.register("addModel", (input) => controller.addModel(input), validateModel, "admin", true);
  remoteOperations.register("deleteProject", async (projectId) => {
    await controller.deleteProject(projectId);
    await refreshProjectForgePrMonitors(controller);
  }, validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("deleteProviderAccount", (providerAccountId) => controller.deleteProviderAccount(providerAccountId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("recheckProviderCapabilities", (providerAccountId) => controller.recheckProviderCapabilities(providerAccountId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("listAcpRegistryAgents", () => controller.listAcpRegistryAgents(), validateNoRemoteArgs, "admin");
  remoteOperations.register("listAcpAgentSessions", (providerAccountId, projectId) => controller.listAcpAgentSessions(providerAccountId, projectId),
    defineRemoteArgsValidator<"listAcpAgentSessions">((args) => args.length === 2 && args.every((value) => typeof value === "string")), "run:operate", true);
  remoteOperations.register("importAcpAgentSession", (input) => controller.importAcpAgentSession(input),
    defineRemoteArgsValidator<"importAcpAgentSession">((args) => args.length === 1 && hasRemoteStringFields(args[0], ["providerAccountId", "projectId", "sessionId"])), "run:operate", true);
  remoteOperations.register("deleteModel", (modelId) => controller.deleteModel(modelId), validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("getAttentionInbox", () => controller.getAttentionInbox(), validateNoRemoteArgs);
  remoteOperations.register("acknowledgeAttentionItem", (itemId) => controller.acknowledgeAttentionItem(itemId), validateSingleRemoteStringArg, "run:operate", true);
  const validateAttentionIdsArg = defineRemoteArgsValidator<"acknowledgeAttentionItems">(
    (args) => args.length === 1 && isAttentionAcknowledgementBatch(args[0]),
  );
  remoteOperations.register("acknowledgeAttentionItems", (itemIds) => controller.acknowledgeAttentionItems(itemIds), validateAttentionIdsArg, "run:operate", true);
  remoteOperations.register("setProjectRevisionVerificationPolicy", (projectId, enabled) => controller.setProjectRevisionVerificationPolicy(projectId, enabled),
    defineRemoteArgsValidator<"setProjectRevisionVerificationPolicy">((args) => args.length === 2 && typeof args[0] === "string" && typeof args[1] === "boolean"), "admin", true);
  remoteOperations.register("setAppSetting", async (key, value) => {
    await controller.setAppSetting(key, value);
    refreshAppMenuIfNeeded(key);
  }, validateAppSetting, "admin", true);
  remoteOperations.register("saveNetworkProxySettings", (input) => controller.saveNetworkProxySettings(input), validateNetworkProxySettings, "admin", true);
  remoteOperations.register("saveProjectForgeAuthToken", async (projectId, token) => {
    const result = await controller.saveProjectForgeAuthToken(projectId, token);
    await refreshProjectForgePrMonitors(controller);
    return result;
  }, validateTwoRemoteStrings, "admin", true);
  remoteOperations.register("deleteProjectForgeAuthToken", async (projectId) => {
    const result = await controller.deleteProjectForgeAuthToken(projectId);
    await refreshProjectForgePrMonitors(controller);
    return result;
  }, validateSingleRemoteStringArg, "admin", true);
  remoteOperations.register("saveProjectForgePrMonitorSettings", async (projectId, input) => {
    const result = await controller.saveProjectForgePrMonitorSettings(projectId, input);
    await refreshProjectForgePrMonitors(controller);
    return result;
  }, validateForgeMonitorSettings, "admin", true);

  remoteOperations.register("getTerminalSettings", () => controller.getTerminalSettings(), validateNoRemoteArgs);
  remoteOperations.register("runTerminalList", async (runId) => {
    db.getRun(runId);
    return hostTerminal.list(runId);
  }, validateSingleRemoteStringArg, "terminal:operate");
  remoteOperations.register("runTerminalStart", async (input) => {
    let runId: string;
    try { runId = terminalRunId(input); } catch (error) { return { ok: false, error: String(error) }; }
    if (!runId) return { ok: false, error: "Invalid remote terminal session." };
    const detail = await controller.getRunDetail(runId);
    return hostTerminal.start({ ...input, cwd: detail.workspacePath ?? "" });
  }, validateTerminalStart, "terminal:operate", true);
  remoteOperations.register("runTerminalWrite", async (input) => hostTerminal.write(input), validateTerminalWrite, "terminal:operate", true);
  remoteOperations.register("runTerminalResize", async (input) => hostTerminal.resize(input), validateTerminalResize, "terminal:operate", true);
  remoteOperations.register("runTerminalKill", async (sessionId) => hostTerminal.kill(sessionId), validateSingleRemoteStringArg, "terminal:operate", true);
  remoteOperations.register("ensureRunBrowser", (input) => hostBrowser.ensure(input), validateRunBrowserEnsure, "browser:operate");
  remoteOperations.register("getRunBrowserPreview", (runId, knownCapturedAt) => hostBrowser.getPreview(runId, knownCapturedAt ?? undefined), validateBrowserPreviewArgs, "browser:operate");
  remoteOperations.register("navigateRunBrowser", (input) => hostBrowser.navigate(input), validateRunBrowserNavigate, "browser:operate");
  remoteOperations.register("runBrowserAction", (input) => hostBrowser.action(input), validateRunBrowserAction, "browser:operate");
  remoteOperations.register("setRunBrowserViewport", async (input) => hostBrowser.setViewport(input), validateRunBrowserViewport, "browser:operate");
  remoteOperations.register("getRunBrowserElementCapture", async (input) => hostBrowser.getElementCapture(input), validateRunBrowserCapture, "browser:operate");

  const remoteEventSource: RemoteHostEventSource = {
    subscribe(listener) {
      const disposers = [
        hostEvents.subscribe("run", (payload) => listener({ event: "run", payload })),
        hostEvents.subscribe("chat", (payload) => listener({ event: "chat", payload })),
        hostEvents.subscribe("warning", (payload) => listener({ event: "warning", payload })),
        hostEvents.subscribe("loop", (payload) => listener({ event: "loop", payload })),
        hostEvents.subscribe("automation", (payload) => listener({ event: "automation", payload })),
        hostEvents.subscribe("task", (payload) => listener({ event: "task", payload })),
        hostEvents.subscribe("runOrganization", (payload) => listener({ event: "run-organization", payload })),
        hostEvents.subscribe("orchestration", (payload) => listener({ event: "orchestration", payload })),
        hostEvents.subscribe("forge", (payload) => listener({ event: "forge", payload })),
        hostEvents.subscribe("providerCliUpdates", (payload) => listener({ event: "provider-cli-updates", payload })),
        hostEvents.subscribe("ownedProcesses", (payload) => listener({ event: "owned-processes", payload })),
        hostTerminal.onData((payload) => listener({ event: "terminal-data", payload })),
        hostTerminal.onExit((payload) => listener({ event: "terminal-exit", payload })),
        hostBrowser.onEvent((payload) => listener({ event: "browser", payload })),
      ];
      return () => disposers.forEach((dispose) => dispose());
    },
  };

  return { remoteOperations, remoteEventSource };
};
