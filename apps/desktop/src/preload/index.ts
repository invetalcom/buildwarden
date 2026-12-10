import { contextBridge, ipcRenderer } from "electron";
import {
  IPC_CHANNELS,
  type AcpAgentSessionImportInput,
  type AnswerAutomationQuestionInput,
  type AppWarning,
  type AutomationStartedNotificationPayload,
  type AutomationWorkflowChangedPayload,
  type AppMenuCommand,
  type AppMenuSection,
  type ChatInput,
  type ChatEvent,
  type ContinueRunInput,
  type DataBackupExportInput,
  type DataBackupImportInput,
  type DesktopApi,
  type FollowUpChatOptions,
  type FollowUpDelivery,
  type FollowUpQueueAction,
  type ListAvailableProviderModelsInput,
  type ModelInput,
  type NetworkProxySettingsInput,
  type OrchestrationChangedPayload,
  type ProjectForgePrMonitorSettingsInput,
  type ProjectForgeRequestNotificationPayload,
  type OwnedProcessesSnapshot,
  type ProviderCliUpdateSnapshot,
  type ProjectForgeRequestOpenPayload,
  type ProjectInput,
  type ProjectLoopChangedPayload,
  type ProjectLoopUiReviewDecisionInput,
  type ProjectTaskChangedPayload,
  type ProviderAccountInput,
  type RunChatInput,
  type RunBrowserEvent,
  type RunEvent,
  type RunForgeRequestChangedPayload,
  type RunFollowUpOptions,
  type RunInput,
  type RunUserInputAnswers,
  type RunTerminalDataPayload,
  type RunTerminalExitPayload,
  type ShellApprovalDecision,
  type ShellApprovalRespondOptions,
  type SupportedIdeKind,
  stripRemoteMethodError,
} from "@buildwarden/shared";
import { createStreamedStepEventChannel } from "./streamed-step-events";

const subscribeRunEvents = createStreamedStepEventChannel<RunEvent>(ipcRenderer, IPC_CHANNELS.runEvent, "run");
const subscribeChatEvents = createStreamedStepEventChannel<ChatEvent>(ipcRenderer, IPC_CHANNELS.chatEvent, "chat");

/** The renderer shows messages as they are, so they leave the bridge without Electron's wrapper. */
const unwrapError = (error: unknown): unknown => {
  if (error instanceof Error) error.message = stripRemoteMethodError(error.message);
  return error;
};

const isMissingHandler = (error: unknown): boolean =>
  (error instanceof Error ? error.message : String(error)).includes("No handler registered");

let handlersReady: Promise<boolean> | null = null;
/**
 * Resolves once the main process has registered every handler (true), or false when it cannot say,
 * for example when the main process is older than this preload.
 */
const waitForHandlers = (): Promise<boolean> =>
  (handlersReady ??= ipcRenderer.invoke(IPC_CHANNELS.handlersReady).then(
    () => true,
    () => {
      handlersReady = null;
      return false;
    },
  ));

/**
 * The main window is created before the controller finishes initializing, so a
 * very early renderer call can race IPC handler registration. When the handler
 * for a channel does not exist yet, wait until main reports that all handlers
 * are registered (or briefly, if it cannot), then retry; all other errors rethrow.
 */
// Matches the Promise<any> contract of ipcRenderer.invoke.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const invoke = async (channel: string, ...args: unknown[]): Promise<any> => {
  const deadline = Date.now() + 8_000;
  let retriedAfterReady = false;
  for (;;) {
    try {
      return await ipcRenderer.invoke(channel, ...args);
    } catch (error) {
      // Once every handler is registered, a missing one stays missing.
      if (!isMissingHandler(error) || retriedAfterReady || Date.now() > deadline) {
        throw unwrapError(error);
      }
      if (await waitForHandlers()) {
        retriedAfterReady = true;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }
  }
};

const api: DesktopApi = {
  getAttentionInbox: () => invoke(IPC_CHANNELS.getAttentionInbox),
  acknowledgeAttentionItem: (itemId) => invoke(IPC_CHANNELS.acknowledgeAttentionItem, itemId),
  acknowledgeAttentionItems: (itemIds) => invoke(IPC_CHANNELS.acknowledgeAttentionItems, itemIds),
  activateRun: (runId: string) => invoke(IPC_CHANNELS.activateRun, runId),
  addModel: (input: ModelInput) => invoke(IPC_CHANNELS.addModel, input),
  listAvailableProviderModels: (input: ListAvailableProviderModelsInput) =>
    invoke(IPC_CHANNELS.listAvailableProviderModels, input),
  createProjectTask: (projectId: string, input) => invoke(IPC_CHANNELS.createProjectTask, projectId, input),
  getProjectTask: (taskId: string) => invoke(IPC_CHANNELS.getProjectTask, taskId),
  updateProjectTask: (taskId: string, input) => invoke(IPC_CHANNELS.updateProjectTask, taskId, input),
  deleteProjectTask: (taskId: string) => invoke(IPC_CHANNELS.deleteProjectTask, taskId),
  createProjectAutomation: (projectId: string, input) => invoke(IPC_CHANNELS.createProjectAutomation, projectId, input),
  getProjectAutomation: (automationId: string) => invoke(IPC_CHANNELS.getProjectAutomation, automationId),
  updateProjectAutomation: (automationId: string, input) => invoke(IPC_CHANNELS.updateProjectAutomation, automationId, input),
  deleteProjectAutomation: (automationId: string) => invoke(IPC_CHANNELS.deleteProjectAutomation, automationId),
  runProjectAutomationNow: (automationId: string) => invoke(IPC_CHANNELS.runProjectAutomationNow, automationId),
  answerAutomationQuestion: (input: AnswerAutomationQuestionInput) => invoke(IPC_CHANNELS.answerAutomationQuestion, input),
  retryAutomationWorkflowRun: (workflowRunId: string) => invoke(IPC_CHANNELS.retryAutomationWorkflowRun, workflowRunId),
  cancelAutomationWorkflowRun: (workflowRunId: string) => invoke(IPC_CHANNELS.cancelAutomationWorkflowRun, workflowRunId),
  onAutomationWorkflowChanged: (listener: (payload: AutomationWorkflowChangedPayload) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: AutomationWorkflowChangedPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.automationWorkflowChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.automationWorkflowChanged, wrapped);
  },
  getStartupAutomationCatchUp: () => invoke(IPC_CHANNELS.getStartupAutomationCatchUp),
  resolveStartupAutomationCatchUp: (automationIds: string[]) => invoke(IPC_CHANNELS.resolveStartupAutomationCatchUp, automationIds),
  onAutomationStarted: (listener: (payload: AutomationStartedNotificationPayload) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: AutomationStartedNotificationPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.automationStarted, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.automationStarted, wrapped);
  },
  onRunOrganizationChanged: (listener) => {
    const wrapped = () => listener();
    ipcRenderer.on(IPC_CHANNELS.runOrganizationChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.runOrganizationChanged, wrapped);
  },
  onProjectTaskChanged: (listener: (payload: ProjectTaskChangedPayload) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: ProjectTaskChangedPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.projectTaskChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.projectTaskChanged, wrapped);
  },
  runProjectLab: (input) => invoke(IPC_CHANNELS.runProjectLab, input),
  getProjectLabThreadDetail: (threadId: string) => invoke(IPC_CHANNELS.getProjectLabThreadDetail, threadId),
  getProjectInsights: (projectId: string) => invoke(IPC_CHANNELS.getProjectInsights, projectId),
  deleteProjectLabThread: (threadId: string) => invoke(IPC_CHANNELS.deleteProjectLabThread, threadId),
  createProjectLoop: (input) => invoke(IPC_CHANNELS.createProjectLoop, input),
  getProjectLoopDetail: (loopId: string) => invoke(IPC_CHANNELS.getProjectLoopDetail, loopId),
  cancelProjectLoop: (loopId: string) => invoke(IPC_CHANNELS.cancelProjectLoop, loopId),
  resumeProjectLoop: (loopId: string) => invoke(IPC_CHANNELS.resumeProjectLoop, loopId),
  deleteProjectLoop: (loopId: string) => invoke(IPC_CHANNELS.deleteProjectLoop, loopId),
  respondToProjectLoopUiReview: (reviewId: string, input: ProjectLoopUiReviewDecisionInput) =>
    invoke(IPC_CHANNELS.respondToProjectLoopUiReview, reviewId, input),
  getProjectLoopUiReviewImage: (reviewId: string) => invoke(IPC_CHANNELS.getProjectLoopUiReviewImage, reviewId),
  getProjectLoopAvailability: (projectId: string) => invoke(IPC_CHANNELS.getProjectLoopAvailability, projectId),
  onProjectLoopChanged: (listener: (payload: ProjectLoopChangedPayload) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: ProjectLoopChangedPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.projectLoopChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.projectLoopChanged, wrapped);
  },
  generateProjectTaskRunPrompt: (input) => invoke(IPC_CHANNELS.generateProjectTaskRunPrompt, input),
  generateProjectInsight: (input) => invoke(IPC_CHANNELS.generateProjectInsight, input),
  queryProjectActivity: (input) => invoke(IPC_CHANNELS.queryProjectActivity, input),
  addProject: (input: ProjectInput) => invoke(IPC_CHANNELS.addProject, input),
  addProviderAccount: (input: ProviderAccountInput) => invoke(IPC_CHANNELS.addProviderAccount, input),
  listComposerCommands: (input) => invoke(IPC_CHANNELS.listComposerCommands, input),
  cancelRunShell: (runId: string, toolCallId: string) => invoke(IPC_CHANNELS.cancelRunShell, runId, toolCallId),
  cancelRun: (runId: string) => invoke(IPC_CHANNELS.cancelRun, runId),
  commitRun: (runId: string, message: string) => invoke(IPC_CHANNELS.commitRun, runId, message),
  suggestCommitMessage: (runId: string) => invoke(IPC_CHANNELS.suggestCommitMessage, runId),
  analyzeRunDiff: (runId: string, options) => invoke(IPC_CHANNELS.analyzeRunDiff, runId, options),
  startCouncil: (runId: string) => invoke(IPC_CHANNELS.startCouncil, runId),
  getCouncilRounds: (runId: string) => invoke(IPC_CHANNELS.getCouncilRounds, runId),
  cancelCouncil: (roundId: string) => invoke(IPC_CHANNELS.cancelCouncil, roundId),
  applyCouncilFindings: (roundId: string, groupIds: string[]) => invoke(IPC_CHANNELS.applyCouncilFindings, roundId, groupIds),
  fetchProjectPrMrDiff: (projectId: string, input) => invoke(IPC_CHANNELS.fetchProjectPrMrDiff, projectId, input),
  analyzeProjectPrMrDiff: (projectId: string, input) =>
    invoke(IPC_CHANNELS.analyzeProjectPrMrDiff, projectId, input),
  getProjectForgeAuthStatus: (projectId: string) => invoke(IPC_CHANNELS.getProjectForgeAuthStatus, projectId),
  saveProjectForgeAuthToken: (projectId: string, token: string) =>
    invoke(IPC_CHANNELS.saveProjectForgeAuthToken, projectId, token),
  deleteProjectForgeAuthToken: (projectId: string) => invoke(IPC_CHANNELS.deleteProjectForgeAuthToken, projectId),
  getProjectForgePrMonitorSettings: (projectId: string) => invoke(IPC_CHANNELS.getProjectForgePrMonitorSettings, projectId),
  saveProjectForgePrMonitorSettings: (projectId: string, input: ProjectForgePrMonitorSettingsInput) =>
    invoke(IPC_CHANNELS.saveProjectForgePrMonitorSettings, projectId, input),
  listProjectForgeRequests: (projectId: string, input) =>
    invoke(IPC_CHANNELS.listProjectForgeRequests, projectId, input),
  getProjectForgeRequestDetails: (projectId: string, input) =>
    invoke(IPC_CHANNELS.getProjectForgeRequestDetails, projectId, input),
  getProjectCodeMap: (projectId: string) => invoke(IPC_CHANNELS.getProjectCodeMap, projectId),
  getProjectForgeRequestStatus: (projectId: string, input) =>
    invoke(IPC_CHANNELS.getProjectForgeRequestStatus, projectId, input),
  updateProjectForgeRequest: (projectId: string, input) =>
    invoke(IPC_CHANNELS.updateProjectForgeRequest, projectId, input),
  mergeProjectForgeRequest: (projectId: string, input) =>
    invoke(IPC_CHANNELS.mergeProjectForgeRequest, projectId, input),
  listProjectForgeIssues: (projectId: string, input) => invoke(IPC_CHANNELS.listProjectForgeIssues, projectId, input),
  getProjectForgeIssueDetails: (projectId: string, input) => invoke(IPC_CHANNELS.getProjectForgeIssueDetails, projectId, input),
  getProjectForgeIssueMetadata: (projectId: string) => invoke(IPC_CHANNELS.getProjectForgeIssueMetadata, projectId),
  createProjectForgeIssue: (projectId: string, input) => invoke(IPC_CHANNELS.createProjectForgeIssue, projectId, input),
  updateProjectForgeIssue: (projectId: string, input) => invoke(IPC_CHANNELS.updateProjectForgeIssue, projectId, input),
  getProjectForgeIssueImage: (projectId: string, input) => invoke(IPC_CHANNELS.getProjectForgeIssueImage, projectId, input),
  getAttachmentBlob: (blobId: string) => invoke(IPC_CHANNELS.getAttachmentBlob, blobId),
  getVisualReplyFrame: (runId: string, stepId: string) => invoke(IPC_CHANNELS.getVisualReplyFrame, runId, stepId),
  getStepContent: (kind, stepId) => invoke(IPC_CHANNELS.getStepContent, kind, stepId),
  countContextTokens: (prompt, history) => invoke(IPC_CHANNELS.countContextTokens, prompt, history),
  commentProjectForgeIssue: (projectId: string, input) => invoke(IPC_CHANNELS.commentProjectForgeIssue, projectId, input),
  assistProjectForgeIssue: (projectId: string, input) => invoke(IPC_CHANNELS.assistProjectForgeIssue, projectId, input),
  getRunForgeRequestDetails: (runId: string, options) => invoke(IPC_CHANNELS.getRunForgeRequestDetails, runId, options),
  refreshRunForgeRequest: (runId: string, options) => invoke(IPC_CHANNELS.refreshRunForgeRequest, runId, options),
  getRunForgeRequestDiff: (runId: string) => invoke(IPC_CHANNELS.getRunForgeRequestDiff, runId),
  updateRunForgeRequest: (runId: string, input) => invoke(IPC_CHANNELS.updateRunForgeRequest, runId, input),
  mergeRunForgeRequest: (runId: string, input) => invoke(IPC_CHANNELS.mergeRunForgeRequest, runId, input),
  getRunPrWatchCandidates: (runId: string) => invoke(IPC_CHANNELS.getRunPrWatchCandidates, runId),
  setRunForgeLink: (runId: string, prUrl: string | null) => invoke(IPC_CHANNELS.setRunForgeLink, runId, prUrl),
  startPrWatch: (runId: string, input) => invoke(IPC_CHANNELS.startPrWatch, runId, input),
  stopPrWatch: (runId: string) => invoke(IPC_CHANNELS.stopPrWatch, runId),
  resumePrWatch: (runId: string) => invoke(IPC_CHANNELS.resumePrWatch, runId),
  getProjectPrWatchInstructions: (projectId: string) => invoke(IPC_CHANNELS.getProjectPrWatchInstructions, projectId),
  saveProjectPrWatchInstructions: (projectId: string, instructions: string) =>
    invoke(IPC_CHANNELS.saveProjectPrWatchInstructions, projectId, instructions),
  postProjectPrMrReview: (projectId: string, input) => invoke(IPC_CHANNELS.postProjectPrMrReview, projectId, input),
  submitProjectPrMrComments: (projectId: string, input) => invoke(IPC_CHANNELS.submitProjectPrMrComments, projectId, input),
  replyProjectPrMrReviewThread: (projectId: string, input) =>
    invoke(IPC_CHANNELS.replyProjectPrMrReviewThread, projectId, input),
  resolveProjectPrMrReviewThread: (projectId: string, input) =>
    invoke(IPC_CHANNELS.resolveProjectPrMrReviewThread, projectId, input),
  createRun: (input: RunInput) => invoke(IPC_CHANNELS.createRun, input),
  continueRun: (input: ContinueRunInput) => invoke(IPC_CHANNELS.continueRun, input),
  createRunPullRequest: (
    runId: string,
    targetBranch: string,
    title: string,
    sourceBranchName?: string,
    description?: string,
    commitMessage?: string,
  ) => invoke(IPC_CHANNELS.createRunPullRequest, runId, targetBranch, title, sourceBranchName, description, commitMessage),
  suggestRunPullRequestDraft: (runId: string, targetBranch: string) =>
    invoke(IPC_CHANNELS.suggestRunPullRequestDraft, runId, targetBranch),
  suggestRunPullRequestDescription: (runId: string, targetBranch: string, title: string) =>
    invoke(IPC_CHANNELS.suggestRunPullRequestDescription, runId, targetBranch, title),
  createRunLocalBranch: (runId: string, branchName: string) => invoke(IPC_CHANNELS.createRunLocalBranch, runId, branchName),
  renameRunTitle: (id: string, title: string) => invoke(IPC_CHANNELS.renameRunTitle, id, title),
  regenerateRunTitle: (id: string) => invoke(IPC_CHANNELS.regenerateRunTitle, id),
  renameChatTitle: (id: string, title: string) => invoke(IPC_CHANNELS.renameChatTitle, id, title),
  regenerateChatTitle: (id: string) => invoke(IPC_CHANNELS.regenerateChatTitle, id),
  suggestRunBranchName: (runId: string) => invoke(IPC_CHANNELS.suggestRunBranchName, runId),
  getProjectBranches: (projectId: string) => invoke(IPC_CHANNELS.getProjectBranches, projectId),
  getProjectCurrentBranch: (projectId: string) => invoke(IPC_CHANNELS.getProjectCurrentBranch, projectId),
  getProjectBranchOverview: (projectId: string) => invoke(IPC_CHANNELS.getProjectBranchOverview, projectId),
  checkProjectGitConversion: (projectId: string) => invoke(IPC_CHANNELS.checkProjectGitConversion, projectId),
  convertProjectToGit: (projectId: string) => invoke(IPC_CHANNELS.convertProjectToGit, projectId),
  updateProjectBaseBranch: (projectId: string, branchName: string) =>
    invoke(IPC_CHANNELS.updateProjectBaseBranch, projectId, branchName),
  checkProjectFolderGitStatus: (repoPath: string) => invoke(IPC_CHANNELS.checkProjectFolderGitStatus, repoPath),
  checkoutProjectBranch: (projectId: string, branchName: string) =>
    invoke(IPC_CHANNELS.checkoutProjectBranch, projectId, branchName),
  fetchProjectBranches: (projectId: string) => invoke(IPC_CHANNELS.fetchProjectBranches, projectId),
  createProjectBranch: (projectId: string, input) => invoke(IPC_CHANNELS.createProjectBranch, projectId, input),
  renameProjectBranch: (projectId: string, input) => invoke(IPC_CHANNELS.renameProjectBranch, projectId, input),
  getProjectBranchDeleteImpact: (projectId: string, input) =>
    invoke(IPC_CHANNELS.getProjectBranchDeleteImpact, projectId, input),
  deleteProjectBranch: (projectId: string, input) => invoke(IPC_CHANNELS.deleteProjectBranch, projectId, input),
  pullProjectBranch: (projectId: string, input) => invoke(IPC_CHANNELS.pullProjectBranch, projectId, input),
  pushProjectBranch: (projectId: string, input) => invoke(IPC_CHANNELS.pushProjectBranch, projectId, input),
  mergeProjectBranch: (projectId: string, input) => invoke(IPC_CHANNELS.mergeProjectBranch, projectId, input),
  rebaseProjectBranch: (projectId: string, input) => invoke(IPC_CHANNELS.rebaseProjectBranch, projectId, input),
  abortProjectGitOperation: (projectId: string) => invoke(IPC_CHANNELS.abortProjectGitOperation, projectId),
  deleteProjectRemoteBranch: (projectId: string, input) => invoke(IPC_CHANNELS.deleteProjectRemoteBranch, projectId, input),
  followUpRun: (runId: string, prompt: string, options?: RunFollowUpOptions) =>
    invoke(IPC_CHANNELS.followUpRun, runId, prompt, options),
  queueRunFollowUp: (runId: string, prompt: string, options?: RunFollowUpOptions, delivery?: FollowUpDelivery) =>
    invoke(IPC_CHANNELS.queueRunFollowUp, runId, prompt, options, delivery),
  updateRunFollowUpQueue: (runId: string, action: FollowUpQueueAction) =>
    invoke(IPC_CHANNELS.updateRunFollowUpQueue, runId, action),
  publishRunBranch: (runId: string, branchName?: string) => invoke(IPC_CHANNELS.publishRunBranch, runId, branchName),
  deleteProject: (projectId: string) => invoke(IPC_CHANNELS.deleteProject, projectId),
  deleteProviderAccount: (providerAccountId: string) =>
    invoke(IPC_CHANNELS.deleteProviderAccount, providerAccountId),
  recheckProviderCapabilities: (providerAccountId: string) =>
    invoke(IPC_CHANNELS.recheckProviderCapabilities, providerAccountId),
  listAcpRegistryAgents: () => invoke(IPC_CHANNELS.listAcpRegistryAgents),
  listAcpAgentSessions: (providerAccountId: string, projectId: string) =>
    invoke(IPC_CHANNELS.listAcpAgentSessions, providerAccountId, projectId),
  importAcpAgentSession: (input: AcpAgentSessionImportInput) => invoke(IPC_CHANNELS.importAcpAgentSession, input),
  deleteRun: (runId: string) => invoke(IPC_CHANNELS.deleteRun, runId),
  getModelDeletionImpact: (modelId: string) => invoke(IPC_CHANNELS.getModelDeletionImpact, modelId),
  deleteModel: (modelId: string) => invoke(IPC_CHANNELS.deleteModel, modelId),
  getRunVerification: (runId: string) => invoke(IPC_CHANNELS.getRunVerification, runId),
  getDesignBackgroundImage: () => invoke(IPC_CHANNELS.getDesignBackgroundImage),
  setDesignBackgroundImage: (image) => invoke(IPC_CHANNELS.setDesignBackgroundImage, image),
  listRunWorkspaceLayouts: () => invoke(IPC_CHANNELS.listRunWorkspaceLayouts),
  setRunWorkspaceLayout: (runId, layout) => invoke(IPC_CHANNELS.setRunWorkspaceLayout, runId, layout),
  verifyRunRevision: (runId: string) => invoke(IPC_CHANNELS.verifyRunRevision, runId),
  cancelRunVerification: (runId: string) => invoke(IPC_CHANNELS.cancelRunVerification, runId),
  getRunDetail: (runId: string) => invoke(IPC_CHANNELS.getRunDetail, runId),
  getEarlierRunHistory: (runId, request) => invoke(IPC_CHANNELS.getEarlierRunHistory, runId, request),
  searchRunUserInput: (query: string) => invoke(IPC_CHANNELS.searchRunUserInput, query),
  getOrchestrationDetail: (coordinatorRunId: string) =>
    invoke(IPC_CHANNELS.getOrchestrationDetail, coordinatorRunId),
  getOrchestrationTaskDetail: (taskId: string) =>
    invoke(IPC_CHANNELS.getOrchestrationTaskDetail, taskId),
  getOrchestrationAdoptionPreview: (taskId: string) =>
    invoke(IPC_CHANNELS.getOrchestrationAdoptionPreview, taskId),
  getRunDeletionImpact: (runId: string) => invoke(IPC_CHANNELS.getRunDeletionImpact, runId),
  getDataRetentionCleanupImpact: (dayCount: number) => invoke(IPC_CHANNELS.getDataRetentionCleanupImpact, dayCount),
  deleteDataRetentionCandidates: (dayCount: number, cutoffAt: string) =>
    invoke(IPC_CHANNELS.deleteDataRetentionCandidates, dayCount, cutoffAt),
  pauseOrchestration: (coordinatorRunId: string) =>
    invoke(IPC_CHANNELS.pauseOrchestration, coordinatorRunId),
  resumeOrchestration: (coordinatorRunId: string) =>
    invoke(IPC_CHANNELS.resumeOrchestration, coordinatorRunId),
  cancelOrchestration: (coordinatorRunId: string) =>
    invoke(IPC_CHANNELS.cancelOrchestration, coordinatorRunId),
  finishOrchestration: (coordinatorRunId: string) =>
    invoke(IPC_CHANNELS.finishOrchestration, coordinatorRunId),
  sendOrchestrationTaskMessage: (input) =>
    invoke(IPC_CHANNELS.sendOrchestrationTaskMessage, input),
  retryOrchestrationTask: (taskId: string) =>
    invoke(IPC_CHANNELS.retryOrchestrationTask, taskId),
  decideOrchestrationAdoption: (input) =>
    // Forward the preview's resultId so the host can reject stale approvals.
    invoke(IPC_CHANNELS.decideOrchestrationAdoption, input),
  refreshOrchestrationTeam: (coordinatorRunId: string) =>
    invoke(IPC_CHANNELS.refreshOrchestrationTeam, coordinatorRunId),
  onOrchestrationChanged: (listener: (payload: OrchestrationChangedPayload) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: OrchestrationChangedPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.orchestrationChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.orchestrationChanged, wrapped);
  },
  addRunNote: (runId: string, input) => invoke(IPC_CHANNELS.addRunNote, runId, input),
  updateRunNote: (noteId: string, input) => invoke(IPC_CHANNELS.updateRunNote, noteId, input),
  deleteRunNote: (noteId: string) => invoke(IPC_CHANNELS.deleteRunNote, noteId),
  setRunListVisibility: (runId: string, visibility) => invoke(IPC_CHANNELS.setRunListVisibility, runId, visibility),
  createRunSection: (name, color) => invoke(IPC_CHANNELS.createRunSection, name, color),
  setRunSectionColor: (sectionId, color) => invoke(IPC_CHANNELS.setRunSectionColor, sectionId, color),
  renameRunSection: (sectionId, name) => invoke(IPC_CHANNELS.renameRunSection, sectionId, name),
  deleteRunSection: (sectionId) => invoke(IPC_CHANNELS.deleteRunSection, sectionId),
  reorderRunSections: (sectionIds) => invoke(IPC_CHANNELS.reorderRunSections, sectionIds),
  updateRunOrganization: (runId, input) => invoke(IPC_CHANNELS.updateRunOrganization, runId, input),
  getRunWorkspaceFile: (input) => invoke(IPC_CHANNELS.getRunWorkspaceFile, input),
  getRunWorktreeDiff: (runId: string) => invoke(IPC_CHANNELS.getRunWorktreeDiff, runId),
  getRunWorktreeDiffSummary: (runId: string) => invoke(IPC_CHANNELS.getRunWorktreeDiffSummary, runId),
  resumeRunFromCheckpoint: (runId: string) => invoke(IPC_CHANNELS.resumeRunFromCheckpoint, runId),
  recoverInterruptedRun: (runId: string) => invoke(IPC_CHANNELS.recoverInterruptedRun, runId),
  rewindRun: (input) => invoke(IPC_CHANNELS.rewindRun, input),
  forkRun: (input) => invoke(IPC_CHANNELS.forkRun, input),
  getRunRewindHistory: (runId) => invoke(IPC_CHANNELS.getRunRewindHistory, runId),
  undoRunToLastPrompt: (runId: string) => invoke(IPC_CHANNELS.undoRunToLastPrompt, runId),
  getRunPublishOptions: (runId: string) => invoke(IPC_CHANNELS.getRunPublishOptions, runId),
  getSnapshot: () => invoke(IPC_CHANNELS.getSnapshot),
  getRemoteAccessStatus: () => invoke(IPC_CHANNELS.getRemoteAccessStatus),
  listHostDirectories: (input) => invoke(IPC_CHANNELS.listHostDirectories, input),
  createRemoteAccessPairing: (input) => invoke(IPC_CHANNELS.createRemoteAccessPairing, input),
  createRemoteAccessAgentToken: (input) => invoke(IPC_CHANNELS.createRemoteAccessAgentToken, input),
  listLinkedHosts: () => invoke(IPC_CHANNELS.listLinkedHosts),
  saveLinkedHost: (input) => invoke(IPC_CHANNELS.saveLinkedHost, input),
  removeLinkedHost: (hostId) => invoke(IPC_CHANNELS.removeLinkedHost, hostId),
  checkLinkedHost: (hostId) => invoke(IPC_CHANNELS.checkLinkedHost, hostId),
  listRemoteAccessSessions: () => invoke(IPC_CHANNELS.listRemoteAccessSessions),
  revokeRemoteAccessSession: (sessionId: string) => invoke(IPC_CHANNELS.revokeRemoteAccessSession, sessionId),
  getNetworkProxySettings: () => invoke(IPC_CHANNELS.getNetworkProxySettings),
  getUsageCostReport: (input) => invoke(IPC_CHANNELS.getUsageCostReport, input),
  getSubscriptionLimits: (input) => invoke(IPC_CHANNELS.getSubscriptionLimits, input),
  getSubscriptionLimitsAvailability: () => invoke(IPC_CHANNELS.getSubscriptionLimitsAvailability),
  useSubscriptionReset: (input) => invoke(IPC_CHANNELS.useSubscriptionReset, input),
  getProviderCliUpdates: () => invoke(IPC_CHANNELS.getProviderCliUpdates),
  checkProviderCliUpdates: () => invoke(IPC_CHANNELS.checkProviderCliUpdates),
  runProviderCliUpdate: (providerType) => invoke(IPC_CHANNELS.runProviderCliUpdate, providerType),
  onProviderCliUpdatesChanged: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, snapshot: ProviderCliUpdateSnapshot) => listener(snapshot);
    ipcRenderer.on(IPC_CHANNELS.providerCliUpdatesChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.providerCliUpdatesChanged, wrapped);
  },
  getOwnedProcesses: (owner) => invoke(IPC_CHANNELS.getOwnedProcesses, owner),
  manageOwnedProcesses: (input) => invoke(IPC_CHANNELS.manageOwnedProcesses, input),
  getOwnedProcessOutput: (owner, processId, cursor) => invoke(IPC_CHANNELS.getOwnedProcessOutput, owner, processId, cursor),
  onOwnedProcessesChanged: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, snapshot: OwnedProcessesSnapshot) => listener(snapshot);
    ipcRenderer.on(IPC_CHANNELS.ownedProcessesChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.ownedProcessesChanged, wrapped);
  },
  selectProject: (projectId: string) => invoke(IPC_CHANNELS.selectProject, projectId),
  reorderProjects: (projectIds: string[]) => invoke(IPC_CHANNELS.reorderProjects, projectIds),
  getAppPaths: () => invoke(IPC_CHANNELS.getAppPaths),
  getDetectedCodexInstallation: () => invoke(IPC_CHANNELS.getDetectedCodexInstallation),
  getDetectedClaudeInstallation: () => invoke(IPC_CHANNELS.getDetectedClaudeInstallation),
  getDetectedCursorInstallation: () => invoke(IPC_CHANNELS.getDetectedCursorInstallation),
  listIntegratedSkills: () => invoke(IPC_CHANNELS.listIntegratedSkills),
  importSkill: (input) => invoke(IPC_CHANNELS.importSkill, input),
  removeImportedSkill: (skillId) => invoke(IPC_CHANNELS.removeImportedSkill, skillId),
  getSessionSkills: (kind, id) => invoke(IPC_CHANNELS.getSessionSkills, kind, id),
  setSessionSkills: (kind, id, skillIds) => invoke(IPC_CHANNELS.setSessionSkills, kind, id, skillIds),
  getIntegratedSkillContent: (skillId: string) => invoke(IPC_CHANNELS.getIntegratedSkillContent, skillId),
  pickProjectDirectory: () => invoke(IPC_CHANNELS.pickProjectDirectory),
  openPathInFileManager: (path: string) => invoke(IPC_CHANNELS.openPathInFileManager, path),
  openExternalUrl: (url: string) => invoke(IPC_CHANNELS.openExternalUrl, url),
  reportRendererLog: (payload) => invoke(IPC_CHANNELS.reportRendererLog, payload),
  pickIdeExecutable: () => invoke(IPC_CHANNELS.pickIdeExecutable),
  getDetectedIdePaths: () => invoke(IPC_CHANNELS.getDetectedIdePaths),
  openRunWorktreeInIde: (runId: string, ideKind: SupportedIdeKind) =>
    invoke(IPC_CHANNELS.openRunWorktreeInIde, runId, ideKind),
  openFolderInIde: (folderPath: string, ideKind: SupportedIdeKind) =>
    invoke(IPC_CHANNELS.openFolderInIde, folderPath, ideKind),
  ensureRunBrowser: (input) => invoke(IPC_CHANNELS.ensureRunBrowser, input),
  getRunBrowserPreview: (runId, knownThumbnailCapturedAt) => invoke(IPC_CHANNELS.getRunBrowserPreview, runId, knownThumbnailCapturedAt),
  navigateRunBrowser: (input) => invoke(IPC_CHANNELS.navigateRunBrowser, input),
  runBrowserAction: (input) => invoke(IPC_CHANNELS.runBrowserAction, input),
  setRunBrowserViewport: (input) => invoke(IPC_CHANNELS.setRunBrowserViewport, input),
  setRunBrowserDesktopSurface: (input) => invoke(IPC_CHANNELS.setRunBrowserDesktopSurface, input),
  getRunBrowserElementCapture: (input) => invoke(IPC_CHANNELS.getRunBrowserElementCapture, input),
  sendRunBrowserInput: (input) => invoke(IPC_CHANNELS.sendRunBrowserInput, input),
  onRunBrowserEvent: (listener: (event: RunBrowserEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: RunBrowserEvent) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.runBrowserEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.runBrowserEvent, wrapped);
  },
  addBookmark: (runId: string) => invoke(IPC_CHANNELS.addBookmark, runId),
  removeBookmark: (runId: string) => invoke(IPC_CHANNELS.removeBookmark, runId),
  removeBookmarkById: (bookmarkId: string) => invoke(IPC_CHANNELS.removeBookmarkById, bookmarkId),
  isBookmarked: (runId: string) => invoke(IPC_CHANNELS.isBookmarked, runId),
  getBookmarksWithSteps: () => invoke(IPC_CHANNELS.getBookmarksWithSteps),
  addChatBookmark: (chatId: string) => invoke(IPC_CHANNELS.addChatBookmark, chatId),
  removeChatBookmark: (chatId: string) => invoke(IPC_CHANNELS.removeChatBookmark, chatId),
  removeChatBookmarkById: (bookmarkId: string) => invoke(IPC_CHANNELS.removeChatBookmarkById, bookmarkId),
  isChatBookmarked: (chatId: string) => invoke(IPC_CHANNELS.isChatBookmarked, chatId),
  getChatBookmarksWithSteps: () => invoke(IPC_CHANNELS.getChatBookmarksWithSteps),
  listBookmarkEntries: () => invoke(IPC_CHANNELS.listBookmarkEntries),
  getBookmarkWithSteps: (bookmarkId: string) => invoke(IPC_CHANNELS.getBookmarkWithSteps, bookmarkId),
  searchBookmarks: (query: string) => invoke(IPC_CHANNELS.searchBookmarks, query),
  exportDataBackup: (input: DataBackupExportInput) => invoke(IPC_CHANNELS.exportDataBackup, input),
  selectDataBackupForImport: () => invoke(IPC_CHANNELS.selectDataBackupForImport),
  importDataBackup: (input: DataBackupImportInput) => invoke(IPC_CHANNELS.importDataBackup, input),
  resetDatabase: () => invoke(IPC_CHANNELS.resetDatabase),
  getDatabaseStorageInfo: () => invoke(IPC_CHANNELS.getDatabaseStorageInfo),
  compactDatabase: () => invoke(IPC_CHANNELS.compactDatabase),
  createChat: (input: ChatInput) => invoke(IPC_CHANNELS.createChat, input),
  createRunChat: (runId: string, input: RunChatInput) => invoke(IPC_CHANNELS.createRunChat, runId, input),
  getRunChat: (runId: string) => invoke(IPC_CHANNELS.getRunChat, runId),
  getChatDetail: (chatId: string) => invoke(IPC_CHANNELS.getChatDetail, chatId),
  getEarlierChatHistory: (chatId, request) => invoke(IPC_CHANNELS.getEarlierChatHistory, chatId, request),
  followUpChat: (chatId: string, prompt: string, options?: FollowUpChatOptions) =>
    invoke(IPC_CHANNELS.followUpChat, chatId, prompt, options),
  queueChatFollowUp: (chatId: string, prompt: string, options?: FollowUpChatOptions, delivery?: FollowUpDelivery) =>
    invoke(IPC_CHANNELS.queueChatFollowUp, chatId, prompt, options, delivery),
  updateChatFollowUpQueue: (chatId: string, action: FollowUpQueueAction) =>
    invoke(IPC_CHANNELS.updateChatFollowUpQueue, chatId, action),
  listChats: () => invoke(IPC_CHANNELS.listChats),
  listChatsWithSteps: () => invoke(IPC_CHANNELS.listChatsWithSteps),
  searchChats: (query: string) => invoke(IPC_CHANNELS.searchChats, query),
  deleteChat: (chatId: string) => invoke(IPC_CHANNELS.deleteChat, chatId),
  cancelChat: (chatId: string) => invoke(IPC_CHANNELS.cancelChat, chatId),
  onChatEvent: (listener: (event: ChatEvent) => void) => subscribeChatEvents(listener),
  runTerminalList: (runId) => invoke(IPC_CHANNELS.runTerminalList, runId),
  getTerminalSettings: () => invoke(IPC_CHANNELS.getTerminalSettings),
  runTerminalStart: (input) => invoke(IPC_CHANNELS.runTerminalStart, input),
  runTerminalWrite: (input) => invoke(IPC_CHANNELS.runTerminalWrite, input),
  runTerminalResize: (input) => invoke(IPC_CHANNELS.runTerminalResize, input),
  runTerminalKill: (sessionId: string) => invoke(IPC_CHANNELS.runTerminalKill, sessionId),
  onRunTerminalData: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: RunTerminalDataPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.runTerminalData, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.runTerminalData, wrapped);
  },
  onRunTerminalExit: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: RunTerminalExitPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.runTerminalExit, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.runTerminalExit, wrapped);
  },
  openSystemTerminalAtPath: (dirPath: string) => invoke(IPC_CHANNELS.openSystemTerminalAtPath, dirPath),
  onAppMenuCommand: (listener: (command: AppMenuCommand) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: AppMenuCommand) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.appMenuCommand, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.appMenuCommand, wrapped);
  },
  onAppWarning: (listener: (warning: AppWarning) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: AppWarning) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.appWarning, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.appWarning, wrapped);
  },
  consumePendingDeepLink: () => invoke(IPC_CHANNELS.consumePendingDeepLink),
  onDeepLinkReceived: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on(IPC_CHANNELS.deepLinkReceived, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.deepLinkReceived, wrapped);
  },
  onAppSettingsChanged: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on(IPC_CHANNELS.appSettingsChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.appSettingsChanged, wrapped);
  },
  onProjectForgeRequestOpen: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: ProjectForgeRequestOpenPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.projectForgeRequestOpen, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.projectForgeRequestOpen, wrapped);
  },
  onProjectForgeRequestNotification: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: ProjectForgeRequestNotificationPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.projectForgeRequestNotification, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.projectForgeRequestNotification, wrapped);
  },
  onRunForgeRequestChanged: (listener: (payload: RunForgeRequestChangedPayload) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: RunForgeRequestChangedPayload) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.runForgeRequestChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.runForgeRequestChanged, wrapped);
  },
  showAppMenu: (section: AppMenuSection, x: number, y: number) => invoke(IPC_CHANNELS.showAppMenu, section, x, y),
  releaseRun: (runId: string) => invoke(IPC_CHANNELS.releaseRun, runId),
  respondToShellApproval: (runId: string, requestId: string, decision: ShellApprovalDecision, options?: ShellApprovalRespondOptions) =>
    invoke(IPC_CHANNELS.respondToShellApproval, runId, requestId, decision, options),
  respondToRunUserInput: (runId: string, requestId: string, answers: RunUserInputAnswers) =>
    invoke(IPC_CHANNELS.respondToRunUserInput, runId, requestId, answers),
  respondToChatUserInput: (chatId: string, requestId: string, answers: RunUserInputAnswers) =>
    invoke(IPC_CHANNELS.respondToChatUserInput, chatId, requestId, answers),
  refreshSnapshot: () => invoke(IPC_CHANNELS.refreshSnapshot),
  getAppSettings: (keys: string[]) => invoke(IPC_CHANNELS.getAppSettings, keys),
  setAppSetting: (key: string, value: string) => invoke(IPC_CHANNELS.setAppSetting, key, value),
  setProjectRevisionVerificationPolicy: (projectId: string, enabled: boolean) => invoke(IPC_CHANNELS.setProjectRevisionVerificationPolicy, projectId, enabled),
  saveNetworkProxySettings: (input: NetworkProxySettingsInput) => invoke(IPC_CHANNELS.saveNetworkProxySettings, input),
  onRunEvent: (listener: (event: RunEvent) => void) => subscribeRunEvents(listener),
};

contextBridge.exposeInMainWorld("buildwarden", api);
