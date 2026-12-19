import type { AppSnapshot, DesktopApi, ElectronPreloadApi } from "@buildwarden/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  BuildWardenClientProvider,
  useBuildWardenClient,
} from "./buildwarden-client";
import {
  createElectronBuildWardenClient,
  getActiveBuildWardenClient,
  setActiveBuildWardenClient,
  type BuildWardenClientCapabilities,
} from "./buildwarden-client-core";

describe("BuildWarden client boundary", () => {
  it("decodes both snapshot responses after crossing the isolated bridge", async () => {
    const snapshot = { projects: [], settings: { theme: "🌙" }, selectedRunId: null };
    const client = createElectronBuildWardenClient({
      getSnapshot: async () => JSON.stringify(snapshot),
      refreshSnapshot: async () => JSON.stringify({ ...snapshot, selectedRunId: "next" }),
    } as ElectronPreloadApi);
    expect(await client.getSnapshot()).toEqual(snapshot);
    expect(await client.refreshSnapshot()).toEqual({ ...snapshot, selectedRunId: "next" });
  });

  it("adapts the preload API without changing the Electron transport", async () => {
    const getSnapshot = vi.fn(async () => ({ projects: [] }) as unknown as AppSnapshot);
    const client = createElectronBuildWardenClient({ getSnapshot } as unknown as DesktopApi);

    await client.getSnapshot();

    expect(getSnapshot).toHaveBeenCalledOnce();
    const expectedCapabilities: BuildWardenClientCapabilities = {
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
    };
    expect(client.capabilities).toEqual(expectedCapabilities);
  });

  it("provides the same client to React and imperative error reporting", () => {
    const client = createElectronBuildWardenClient({} as DesktopApi);
    const Probe = () => <span>{useBuildWardenClient().capabilities.platform}</span>;

    setActiveBuildWardenClient(client);
    const markup = renderToStaticMarkup(
      <BuildWardenClientProvider client={client}>
        <Probe />
      </BuildWardenClientProvider>,
    );

    expect(markup).toContain("electron");
    expect(getActiveBuildWardenClient()).toBe(client);
  });
});
