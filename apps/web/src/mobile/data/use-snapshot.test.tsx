/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { BuildWardenClient } from "@buildwarden/renderer";
import type { AppSnapshot } from "@buildwarden/shared";
import { useSnapshot, type SnapshotStore } from "./use-snapshot";

let root: Root | undefined;
let container: HTMLDivElement;
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; container?.remove(); });

const snapshotNamed = (name: string) => ({
  projects: [], providerAccounts: [], models: [], settings: { name }, chats: [], bookmarks: [], chatBookmarks: [],
  selectedProjectId: null, selectedRunId: null, selectedChatId: null,
}) as unknown as AppSnapshot;

it("keeps a newer refresh when the slower first load answers after it", async () => {
  let answerFirstLoad!: (snapshot: AppSnapshot) => void;
  const client = {
    capabilities: { liveEvents: true },
    getSnapshot: vi.fn(() => new Promise<AppSnapshot>((resolve) => { answerFirstLoad = resolve; })),
    refreshSnapshot: vi.fn(async () => snapshotNamed("fresh")),
    onRunEvent: () => vi.fn(), onChatEvent: () => vi.fn(), onOrchestrationChanged: () => vi.fn(), onProjectLoopChanged: () => vi.fn(),
    onProjectTaskChanged: () => vi.fn(), onRunOrganizationChanged: () => vi.fn(), onAppSettingsChanged: () => vi.fn(),
  } as unknown as BuildWardenClient;
  let store!: SnapshotStore;
  const Probe = () => {
    store = useSnapshot(client);
    return <output>{store.snapshot.settings.name ?? "empty"}</output>;
  };
  container = document.createElement("div"); root = createRoot(container);
  await act(async () => root?.render(<Probe />));

  await act(async () => store.refresh());
  expect(container.textContent).toBe("fresh");
  await act(async () => answerFirstLoad(snapshotNamed("stale")));
  expect(container.textContent).toBe("fresh");
  expect(store.loaded).toBe(true);
});
