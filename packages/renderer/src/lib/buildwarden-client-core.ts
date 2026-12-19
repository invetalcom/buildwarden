import { withComposerDraftCleanup } from "./composer-draft-cleanup";
import type { AppSnapshot, DesktopApi, ElectronPreloadApi } from "@buildwarden/shared";

export interface BuildWardenClientCapabilities {
  platform: "electron" | "web";
  nativeTitleBar: boolean;
  nativeAppMenu: boolean;
  directoryPicker: boolean;
  ideIntegration: boolean;
  fileManager: boolean;
  systemTerminal: boolean;
  embeddedTerminal: boolean;
  browserControl: boolean;
  /** Lists the processes runs and chats started on the host; acting on them also needs run or chat mutations. */
  processInspection: boolean;
  settings: boolean;
  mutations: boolean;
  runMutations: boolean;
  chatMutations: boolean;
  bookmarkMutations: boolean;
  runListVisibilityMutations: boolean;
  taskMutations: boolean;
  automationMutations: boolean;
  insightMutations: boolean;
  projectLabMutations: boolean;
  projectLoopMutations: boolean;
  prReview: boolean;
  projectSettingsMutations: boolean;
  approvalResponses: boolean;
  gitMutations: boolean;
  projectCreation: boolean;
  hostDirectoryBrowser: boolean;
  orchestrationRead: boolean;
  orchestrationOperate: boolean;
  orchestrationAdoption: boolean;
  orchestrationSettings: boolean;
  liveEvents: boolean;
}

export interface BuildWardenClient extends DesktopApi {
  /** Stable device/host scope for browser-owned drafts; never a session token. */
  readonly draftScopeId?: string;
  readonly capabilities: Readonly<BuildWardenClientCapabilities>;
  /** Fires when a remote WebSocket stream reconnects after a drop so open views can reload missed events. */
  onLiveStreamReconnected?: (listener: () => void) => () => void;
}

const ELECTRON_CAPABILITIES: Readonly<BuildWardenClientCapabilities> = Object.freeze({
  platform: "electron",
  nativeTitleBar: true,
  nativeAppMenu: true,
  directoryPicker: true,
  ideIntegration: true,
  fileManager: true,
  systemTerminal: true,
  embeddedTerminal: true,
  browserControl: true,
  processInspection: true,
  settings: true,
  mutations: true,
  runMutations: true,
  chatMutations: true,
  bookmarkMutations: true,
  runListVisibilityMutations: true,
  taskMutations: true,
  automationMutations: true,
  insightMutations: true,
  projectLabMutations: true,
  projectLoopMutations: true,
  prReview: true,
  projectSettingsMutations: true,
  approvalResponses: true,
  gitMutations: true,
  projectCreation: true,
  hostDirectoryBrowser: false,
  orchestrationRead: true,
  orchestrationOperate: true,
  orchestrationAdoption: true,
  orchestrationSettings: true,
  liveEvents: true,
});

const decodeSnapshot = (value: string | AppSnapshot): AppSnapshot =>
  typeof value === "string" ? JSON.parse(value) as AppSnapshot : value;

export const createElectronBuildWardenClient = (api: ElectronPreloadApi | DesktopApi): BuildWardenClient =>
  withComposerDraftCleanup(Object.freeze({
    ...api,
    getSnapshot: async () => decodeSnapshot(await api.getSnapshot()),
    refreshSnapshot: async () => decodeSnapshot(await api.refreshSnapshot()),
    draftScopeId: "desktop",
    capabilities: ELECTRON_CAPABILITIES,
  }), "desktop");

let activeBuildWardenClient: BuildWardenClient | null = null;

export const setActiveBuildWardenClient = (client: BuildWardenClient | null): void => {
  activeBuildWardenClient = client;
};

export const getActiveBuildWardenClient = (): BuildWardenClient | null => activeBuildWardenClient;
