import type { RemoteAccessScope, RemoteApiMethod } from "@buildwarden/shared";
import type { BuildWardenClientCapabilities } from "./buildwarden-client-core";

export const webCapabilities = (scopes: readonly RemoteAccessScope[]): Readonly<BuildWardenClientCapabilities> => {
  const has = (scope: RemoteAccessScope) => scopes.includes(scope);
  const runMutations = has("run:operate");
  const chatMutations = has("chat:operate");
  const approvalResponses = has("approval:respond");
  const gitMutations = has("git:write");
  const adminMutations = has("admin");
  const terminalOperations = has("terminal:operate");
  const browserOperations = has("browser:operate");
  return Object.freeze({
    platform: "web" as const,
    nativeTitleBar: false,
    nativeAppMenu: false,
    directoryPicker: false,
    ideIntegration: false,
    fileManager: false,
    systemTerminal: false,
    embeddedTerminal: terminalOperations,
    browserControl: browserOperations,
    processInspection: has("state:read"),
    settings: adminMutations,
    mutations: runMutations || chatMutations || approvalResponses || gitMutations || adminMutations || terminalOperations || browserOperations,
    runMutations,
    chatMutations,
    bookmarkMutations: runMutations || chatMutations,
    runListVisibilityMutations: runMutations,
    taskMutations: adminMutations,
    automationMutations: adminMutations,
    insightMutations: adminMutations,
    projectLabMutations: adminMutations,
    projectLoopMutations: adminMutations,
    prReview: gitMutations,
    projectSettingsMutations: adminMutations,
    approvalResponses,
    gitMutations,
    projectCreation: adminMutations,
    hostDirectoryBrowser: adminMutations,
    orchestrationRead: has("state:read"),
    orchestrationOperate: runMutations,
    orchestrationAdoption: runMutations && gitMutations,
    orchestrationSettings: runMutations && adminMutations,
    liveEvents: has("state:read"),
  });
};

export const REMOTE_READ_METHODS = new Set<RemoteApiMethod>([
  "getTerminalSettings",
  "getSubscriptionLimits",
  "getSubscriptionLimitsAvailability",
  "getSessionSkills",
  "getProjectLabThreadDetail", "getProjectInsights",
  "getAttentionInbox",
  "getRunRewindHistory", "getSnapshot", "refreshSnapshot", "refreshSnapshotIfChanged", "getNetworkProxySettings", "getUsageCostReport", "getProjectBranches", "getProjectCurrentBranch",
  "getRunVerification", "getCouncilRounds", "queryProjectActivity", "checkProjectFolderGitStatus", "getRunDetail", "getEarlierRunHistory", "searchRunUserInput", "getOrchestrationDetail",
  "getOrchestrationTaskDetail", "getOrchestrationAdoptionPreview", "getRunDeletionImpact", "getModelDeletionImpact",
  "getRunWorktreeDiff", "getRunWorktreeDiffSummary", "getRunWorkspaceFile", "getProjectLoopUiReviewImage",
  "getProjectLoopDetail", "getProjectLoopAvailability", "getProjectTask", "getProjectAutomation", "getRunChat",
  "getChatDetail", "getEarlierChatHistory", "getAttachmentBlob", "getVisualReplyFrame", "getStepContent", "countContextTokens", "listChatsWithSteps", "getBookmarksWithSteps", "getChatBookmarksWithSteps", "getRunPublishOptions",
  "listChats", "searchChats", "listBookmarkEntries", "getBookmarkWithSteps", "searchBookmarks",
  "getProjectBranchOverview", "getProjectBranchDeleteImpact", "getProjectForgeAuthStatus",
  "getProjectForgePrMonitorSettings", "listProjectForgeRequests", "getProjectForgeRequestDetails",
  "getProjectForgeRequestStatus", "getProjectCodeMap", "getRunForgeRequestDetails", "refreshRunForgeRequest", "getRunForgeRequestDiff",
  "getRunPrWatchCandidates", "getProjectPrWatchInstructions",
  "listProjectForgeIssues", "getProjectForgeIssueDetails", "getProjectForgeIssueMetadata", "getProjectForgeIssueImage",
  "checkProjectGitConversion", "listHostDirectories", "listAvailableProviderModels", "getAppPaths",
  "getDetectedCodexInstallation", "getDetectedClaudeInstallation", "getDetectedCursorInstallation",
  "listIntegratedSkills", "getIntegratedSkillContent", "getProviderCliUpdates", "getOwnedProcesses", "getOwnedProcessOutput",
]);

export const REMOTE_BROWSER_METHODS = new Set<RemoteApiMethod>([
  "getRunBrowserPreview",
  "ensureRunBrowser", "navigateRunBrowser", "runBrowserAction", "setRunBrowserViewport", "getRunBrowserElementCapture",
]);

export const REMOTE_MUTATION_METHODS = new Set<RemoteApiMethod>([
  "useSubscriptionReset",
  "importSkill", "removeImportedSkill", "setSessionSkills",
  "createRunSection", "setRunSectionColor", "renameRunSection", "deleteRunSection", "reorderRunSections", "updateRunOrganization",
  "acknowledgeAttentionItem",
  "acknowledgeAttentionItems",
  "renameRunTitle", "regenerateRunTitle", "renameChatTitle", "regenerateChatTitle",
  "createRun", "continueRun", "followUpRun", "queueRunFollowUp", "updateRunFollowUpQueue", "respondToShellApproval", "respondToRunUserInput", "cancelRunShell",
  "cancelRun", "resumeRunFromCheckpoint", "recoverInterruptedRun", "rewindRun", "forkRun", "undoRunToLastPrompt", "deleteRun",
  "pauseOrchestration", "resumeOrchestration", "cancelOrchestration", "finishOrchestration", "sendOrchestrationTaskMessage",
  "retryOrchestrationTask", "decideOrchestrationAdoption", "refreshOrchestrationTeam", "setRunListVisibility",
  "startCouncil", "cancelCouncil", "applyCouncilFindings",
  "addBookmark", "removeBookmark", "removeBookmarkById", "addRunNote", "updateRunNote", "deleteRunNote", "createChat",
  "createRunChat", "respondToChatUserInput", "followUpChat", "queueChatFollowUp", "updateChatFollowUpQueue", "cancelChat", "deleteChat",
  "addChatBookmark", "removeChatBookmark", "removeChatBookmarkById", "createProjectTask", "updateProjectTask", "deleteProjectTask", "generateProjectTaskRunPrompt",
  "createProjectAutomation", "updateProjectAutomation", "deleteProjectAutomation", "runProjectAutomationNow",
  "answerAutomationQuestion", "retryAutomationWorkflowRun", "cancelAutomationWorkflowRun",
  "generateProjectInsight", "runProjectLab", "deleteProjectLabThread", "createProjectLoop", "cancelProjectLoop",
  "resumeProjectLoop", "deleteProjectLoop", "respondToProjectLoopUiReview", "fetchProjectPrMrDiff",
  "analyzeProjectPrMrDiff", "postProjectPrMrReview", "submitProjectPrMrComments", "replyProjectPrMrReviewThread",
  "resolveProjectPrMrReviewThread", "updateProjectForgeRequest", "mergeProjectForgeRequest", "updateRunForgeRequest",
  "createProjectForgeIssue", "updateProjectForgeIssue", "commentProjectForgeIssue", "assistProjectForgeIssue",
  "mergeRunForgeRequest", "commitRun", "suggestCommitMessage", "createRunLocalBranch", "suggestRunBranchName",
  "publishRunBranch", "createRunPullRequest", "suggestRunPullRequestDraft", "suggestRunPullRequestDescription",
  "checkoutProjectBranch", "fetchProjectBranches", "createProjectBranch", "renameProjectBranch", "deleteProjectBranch",
  "pullProjectBranch", "pushProjectBranch", "mergeProjectBranch", "rebaseProjectBranch", "abortProjectGitOperation",
  "deleteProjectRemoteBranch", "convertProjectToGit", "updateProjectBaseBranch", "addProject",
  "reorderProjects", "addProviderAccount", "addModel", "deleteProject", "deleteProviderAccount", "recheckProviderCapabilities", "deleteModel",
  "setAppSetting", "setProjectRevisionVerificationPolicy", "saveNetworkProxySettings", "saveProjectForgeAuthToken", "deleteProjectForgeAuthToken",
  "verifyRunRevision", "cancelRunVerification",
  "saveProjectForgePrMonitorSettings", "runTerminalList", "runTerminalStart", "runTerminalWrite", "runTerminalResize", "runTerminalKill",
  "checkProviderCliUpdates", "runProviderCliUpdate", "manageRunOwnedProcesses", "manageChatOwnedProcesses",
  "setRunForgeLink", "startPrWatch", "stopPrWatch", "resumePrWatch", "saveProjectPrWatchInstructions",
  "listAcpRegistryAgents", "listAcpAgentSessions", "importAcpAgentSession",
]);

export const REMOTE_MUTATION_SCOPES = new Map<RemoteApiMethod, readonly RemoteAccessScope[]>([
  ...[
    "createRunSection", "setRunSectionColor", "renameRunSection", "deleteRunSection", "reorderRunSections", "updateRunOrganization",
    "acknowledgeAttentionItem", "acknowledgeAttentionItems", "createRun", "continueRun", "followUpRun", "queueRunFollowUp", "updateRunFollowUpQueue",
    "renameRunTitle", "regenerateRunTitle",
    "cancelRunShell", "cancelRun", "resumeRunFromCheckpoint",
    "recoverInterruptedRun", "undoRunToLastPrompt", "deleteRun", "setRunListVisibility", "addBookmark", "removeBookmark",
    "removeBookmarkById", "addRunNote", "updateRunNote", "deleteRunNote", "pauseOrchestration", "resumeOrchestration",
    "cancelOrchestration", "finishOrchestration", "sendOrchestrationTaskMessage", "retryOrchestrationTask",
    "startCouncil", "cancelCouncil", "applyCouncilFindings", "manageRunOwnedProcesses", "listAcpAgentSessions", "importAcpAgentSession",
  ].map((method) => [method as RemoteApiMethod, ["run:operate"] as const] as const),
  ...["respondToShellApproval", "respondToRunUserInput", "answerAutomationQuestion"]
    .map((method) => [method as RemoteApiMethod, ["approval:respond"] as const] as const),
  ...["renameChatTitle", "regenerateChatTitle", "createChat", "createRunChat", "respondToChatUserInput", "followUpChat", "queueChatFollowUp", "updateChatFollowUpQueue", "cancelChat", "deleteChat",
    "addChatBookmark", "removeChatBookmark", "removeChatBookmarkById", "manageChatOwnedProcesses"]
    .map((method) => [method as RemoteApiMethod, ["chat:operate"] as const] as const),
  ...[
    "commitRun", "suggestCommitMessage", "createRunLocalBranch", "suggestRunBranchName", "publishRunBranch",
    "createRunPullRequest", "suggestRunPullRequestDraft", "suggestRunPullRequestDescription", "checkoutProjectBranch",
    "fetchProjectBranches", "createProjectBranch", "renameProjectBranch", "deleteProjectBranch", "pullProjectBranch",
    "pushProjectBranch", "mergeProjectBranch", "rebaseProjectBranch", "abortProjectGitOperation", "deleteProjectRemoteBranch",
    "convertProjectToGit", "updateProjectBaseBranch", "analyzeProjectPrMrDiff",
    "postProjectPrMrReview", "submitProjectPrMrComments", "replyProjectPrMrReviewThread", "resolveProjectPrMrReviewThread",
    "fetchProjectPrMrDiff", "updateProjectForgeRequest", "mergeProjectForgeRequest", "updateRunForgeRequest",
    "mergeRunForgeRequest", "createProjectForgeIssue", "updateProjectForgeIssue", "commentProjectForgeIssue", "assistProjectForgeIssue",
  ].map((method) => [method as RemoteApiMethod, ["git:write"] as const] as const),
  ...[
    "addProject", "reorderProjects", "addProviderAccount", "addModel", "deleteProject", "deleteProviderAccount", "recheckProviderCapabilities",
    "deleteModel", "setAppSetting", "setProjectRevisionVerificationPolicy", "saveNetworkProxySettings", "saveProjectForgeAuthToken",
    "deleteProjectForgeAuthToken", "saveProjectForgePrMonitorSettings", "createProjectTask", "updateProjectTask",
    "deleteProjectTask", "generateProjectTaskRunPrompt", "createProjectAutomation", "updateProjectAutomation",
    "deleteProjectAutomation", "runProjectAutomationNow", "retryAutomationWorkflowRun", "cancelAutomationWorkflowRun",
    "generateProjectInsight", "runProjectLab",
    "deleteProjectLabThread", "createProjectLoop", "cancelProjectLoop", "resumeProjectLoop", "deleteProjectLoop",
    "respondToProjectLoopUiReview", "checkProviderCliUpdates", "runProviderCliUpdate", "useSubscriptionReset",
    "importSkill", "removeImportedSkill", "setSessionSkills", "listAcpRegistryAgents",
  ].map((method) => [method as RemoteApiMethod, ["admin"] as const] as const),
  ...["runTerminalList", "runTerminalStart", "runTerminalWrite", "runTerminalResize", "runTerminalKill"]
    .map((method) => [method as RemoteApiMethod, ["terminal:operate"] as const] as const),
  ["rewindRun", ["run:operate", "git:write"]],
  ["forkRun", ["run:operate", "git:write"]],
  ["verifyRunRevision", ["run:operate"]],
  ["cancelRunVerification", ["run:operate"]],
  ["decideOrchestrationAdoption", ["run:operate", "git:write"]],
  ["setRunForgeLink", ["git:write"]],
  ["startPrWatch", ["run:operate", "git:write"]],
  ["stopPrWatch", ["run:operate"]],
  ["resumePrWatch", ["run:operate", "git:write"]],
  ["saveProjectPrWatchInstructions", ["admin"]],
  ["refreshOrchestrationTeam", ["run:operate", "admin"]],
]);

export const listRemoteMutationMethodsMissingScopePolicy = (): RemoteApiMethod[] =>
  [...REMOTE_MUTATION_METHODS].filter((method) => !REMOTE_MUTATION_SCOPES.has(method));
