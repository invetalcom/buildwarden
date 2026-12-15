/** @vitest-environment happy-dom */

import type { DesktopApi } from "@buildwarden/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EMPTY_SNAPSHOT } from "./components/app/app-model";
import { App } from "./App";
import { BuildWardenClientProvider } from "./lib/buildwarden-client";
import { createElectronBuildWardenClient, type BuildWardenClient } from "./lib/buildwarden-client-core";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("App startup failure", () => {
  const mount = async (overrides: Partial<DesktopApi> = {}) => {
    const capabilities = createElectronBuildWardenClient({} as DesktopApi).capabilities;
    const refreshSnapshot = vi.fn(async () => {
      throw new Error("Snapshot unavailable");
    });
    const client = new Proxy({ capabilities, refreshSnapshot, ...overrides } as unknown as BuildWardenClient, {
      get: (target, property) => {
        if (property in target) return Reflect.get(target, property);
        if (typeof property === "string" && property.startsWith("on")) return () => () => undefined;
        if (property === "listIntegratedSkills" || property === "getAttentionInbox") return async () => [];
        if (property === "getDetectedCodexInstallation") return async () => ({ binaryPath: null });
        if (property === "getDetectedClaudeInstallation") return async () => ({ binaryPath: null });
        if (property === "getDetectedCursorInstallation") return async () => ({ binaryPath: null, message: null });
        if (property === "getAppPaths") {
          return async () => ({ logDirPath: "", logDirectorySize: { fileCount: 0, totalBytes: 0 } });
        }
        return vi.fn(async () => undefined);
      },
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <BuildWardenClientProvider client={client}>
          <App />
        </BuildWardenClientProvider>,
      );
    });
    return refreshSnapshot;
  };

  it("marks the page ready only after a successful snapshot", async () => {
    let resolve!: (snapshot: typeof EMPTY_SNAPSHOT) => void;
    const pending = new Promise<typeof EMPTY_SNAPSHOT>((done) => { resolve = done; });
    await mount({ refreshSnapshot: () => pending });
    expect(container?.querySelector('[data-ui="content"]')).not.toBeNull();
    expect(container?.querySelector("[data-startup-ready]")).toBeNull();
    await act(async () => resolve(EMPTY_SNAPSHOT));
    expect(container?.querySelector("[data-startup-ready]")).not.toBeNull();
  });

  it("releases scheduled work when a failed startup check is skipped", async () => {
    const release = vi.fn(async () => []);
    const refreshSnapshot = vi.fn(async () => EMPTY_SNAPSHOT);
    await mount({
      refreshSnapshot,
      getStartupAutomationCatchUp: async () => { throw new Error("Unavailable"); },
      resolveStartupAutomationCatchUp: release,
    });
    const skip = [...container!.querySelectorAll("button")].find((button) => button.textContent === "Continue without starting");
    refreshSnapshot.mockClear();
    await act(async () => skip!.click());
    expect(release).toHaveBeenCalledWith([]);
    expect(refreshSnapshot).toHaveBeenCalledOnce();
    expect(refreshSnapshot.mock.invocationCallOrder[0]).toBeGreaterThan(release.mock.invocationCallOrder[0]!);
    expect(container?.textContent).not.toContain("Continue without starting");
  });

  it("opens the app with a nonblocking error when Continue cannot reread missed work", async () => {
    const release = vi.fn(async () => { throw new Error("Scheduler unavailable"); });
    await mount({
      refreshSnapshot: async () => EMPTY_SNAPSHOT,
      getStartupAutomationCatchUp: async () => { throw new Error("Unavailable"); },
      resolveStartupAutomationCatchUp: release,
    });
    const skip = [...container!.querySelectorAll("button")].find((button) => button.textContent === "Continue without starting");
    await act(async () => skip!.click());
    expect(release).toHaveBeenCalledWith([]);
    expect(container?.textContent).not.toContain("Continue without starting");
    expect(container?.textContent).toContain("Select project");
    expect(container?.textContent).toContain("Scheduler unavailable");
  });

  it("releases the retention gate when the initial snapshot cannot load", async () => {
    const refreshSnapshot = await mount();
    await vi.waitFor(() => expect(container?.textContent).not.toContain("Checking saved data"));

    expect(container?.querySelector("[data-startup-ready]")).toBeNull();
    expect(refreshSnapshot).toHaveBeenCalledOnce();
    expect(container?.textContent).toContain("Select project");
  });
});
