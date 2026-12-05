/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { APP_SETTING_KEYS, serializeWelcomeCompletedCheckIdsSetting, type AppSnapshot, type DesktopApi } from "@buildwarden/shared";
import { App } from "./App";
import { EMPTY_SNAPSHOT } from "./components/app/app-model";
import { WELCOME_CHECK_DEFINITIONS } from "./components/app/welcome-checks";
import { BuildWardenClientProvider } from "./lib/buildwarden-client";
import { createElectronBuildWardenClient, type BuildWardenClient } from "./lib/buildwarden-client-core";

vi.mock("./components/app/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("./components/app/LandingPage", () => ({ LandingPage: () => null }));

/** Starts the app on the given snapshot and returns the calls it made that only Settings or setup need. */
const launch = async (snapshot: AppSnapshot): Promise<string[]> => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const refreshSnapshot = vi.fn(async () => snapshot);
  const deferredCalls = {
    getDetectedCodexInstallation: vi.fn(async () => ({ binaryPath: null })),
    getDetectedClaudeInstallation: vi.fn(async () => ({ binaryPath: null })),
    getDetectedCursorInstallation: vi.fn(async () => ({ binaryPath: null, message: null })),
    getAppPaths: vi.fn(async () => ({ logDirPath: "", logDirectorySize: { fileCount: 0, totalBytes: 0, unreadableEntryCount: 0 } })),
  };
  const base = createElectronBuildWardenClient({} as DesktopApi).capabilities;
  const client = new Proxy({ capabilities: { ...base, platform: "web" }, refreshSnapshot, ...deferredCalls } as unknown as BuildWardenClient, {
    get(target, property) {
      if (property in target) return Reflect.get(target, property);
      if (typeof property === "string" && property.startsWith("on")) return () => () => undefined;
      if (property === "listIntegratedSkills" || property === "getAttentionInbox") return async () => [];
      return vi.fn(async () => undefined);
    },
  });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<BuildWardenClientProvider client={client}><App /></BuildWardenClientProvider>));
    await vi.waitFor(() => expect(refreshSnapshot).toHaveBeenCalled());
    await act(async () => undefined);
    return Object.entries(deferredCalls).filter(([, call]) => call.mock.calls.length > 0).map(([name]) => name);
  } finally {
    await act(async () => root.unmount());
  }
};

describe("App startup", () => {
  it("leaves provider CLI detection and the log folder scan to Settings", async () => {
    const setUp: AppSnapshot = {
      ...EMPTY_SNAPSHOT,
      settings: {
        ...EMPTY_SNAPSHOT.settings,
        [APP_SETTING_KEYS.welcomeCompletedCheckIds]: serializeWelcomeCompletedCheckIdsSetting(WELCOME_CHECK_DEFINITIONS.map((check) => check.id)),
      },
    };

    expect(await launch(setUp)).toEqual([]);
  });

  it("detects provider CLIs when the setup wizard opens, since its provider form shows them", async () => {
    expect(await launch(EMPTY_SNAPSHOT)).toEqual([
      "getDetectedCodexInstallation",
      "getDetectedClaudeInstallation",
      "getDetectedCursorInstallation",
    ]);
  });
});
