import type { RunWorkspaceLayoutPreference, RunWorkspacePanelId, RunWorkspaceTileSize } from "@buildwarden/shared";

type TilePanelId = RunWorkspacePanelId;

type TileLayoutState = Record<TilePanelId, RunWorkspaceTileSize>;

export interface RunWorkspacePanelCapabilities {
  embeddedTerminal: boolean;
  chatMutations: boolean;
  platform: "electron" | "web";
  /** Whether the client may list host processes; defaults to desktop-only. */
  processInspection?: boolean;
  /** Whether the client may drive the run's host browser; defaults to desktop-only. */
  browserControl?: boolean;
  /** Whether the client may change runs, which writing notes needs; defaults to desktop-only. */
  runMutations?: boolean;
}

export const DEFAULT_TILE_ORDER: TilePanelId[] = ["activity", "agents", "validation", "diff", "terminal", "browser", "processes", "notes", "chat", "pull-request"];

export const DEFAULT_TILE_LAYOUT: TileLayoutState = {
  activity: { colSpan: 7, rowSpan: 4 },
  agents: { colSpan: 5, rowSpan: 4 },
  validation: { colSpan: 5, rowSpan: 4 },
  diff: { colSpan: 5, rowSpan: 4 },
  terminal: { colSpan: 5, rowSpan: 3 },
  browser: { colSpan: 7, rowSpan: 3 },
  processes: { colSpan: 5, rowSpan: 3 },
  notes: { colSpan: 5, rowSpan: 3 },
  chat: { colSpan: 5, rowSpan: 3 },
  "pull-request": { colSpan: 5, rowSpan: 4 },
};

export const DEFAULT_RUN_WORKSPACE_LAYOUT_PREFERENCE: RunWorkspaceLayoutPreference = {
  visiblePanels: {
    activity: true,
    agents: false,
    validation: false,
    diff: false,
    terminal: false,
    browser: false,
    processes: false,
    notes: false,
    chat: false,
    "pull-request": false,
  },
  tileOrder: DEFAULT_TILE_ORDER,
  tileLayout: DEFAULT_TILE_LAYOUT,
  secondaryPanelPosition: "right",
};

export const isRunWorkspacePanelAvailable = (
  panelId: RunWorkspacePanelId,
  capabilities: RunWorkspacePanelCapabilities,
): boolean => {
  if (panelId === "terminal") return capabilities.embeddedTerminal;
  if (panelId === "processes") return capabilities.processInspection ?? capabilities.platform === "electron";
  if (panelId === "browser") return capabilities.browserControl ?? capabilities.platform === "electron";
  if (panelId === "notes") return capabilities.runMutations ?? capabilities.platform === "electron";
  if (panelId === "chat") return capabilities.chatMutations;
  return true;
};

/** Apply before {@link resolveRunWorkspacePanelVisibility}, which relies on this to keep one panel visible. */
export const gateRunValidationPanel = <Visibility extends { validation: boolean }>(visibility: Visibility, available: boolean): Visibility => ({
  ...visibility,
  validation: visibility.validation && available,
});

export const resolveRunWorkspacePanelVisibility = (
  visibility: Record<RunWorkspacePanelId, boolean>,
  capabilities: RunWorkspacePanelCapabilities,
): Record<RunWorkspacePanelId, boolean> => {
  const resolved = Object.fromEntries(
    DEFAULT_TILE_ORDER.map((panelId) => [panelId, visibility[panelId] && isRunWorkspacePanelAvailable(panelId, capabilities)]),
  ) as Record<RunWorkspacePanelId, boolean>;

  if (!Object.values(resolved).some(Boolean)) resolved.activity = true;
  return resolved;
};

export const shouldAutoOpenAgentsPanel = (
  previous: { runId: string; taskCount: number },
  current: { runId: string; taskCount: number; visible: boolean },
): boolean =>
  previous.runId === current.runId &&
  previous.taskCount === 0 &&
  current.taskCount > 0 &&
  !current.visible;
