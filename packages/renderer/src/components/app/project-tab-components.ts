import { lazyWithPreload } from "../../lib/lazy-with-preload";

// Overview opens with the project; every other tab loads later: the desktop app does so while idle, even before a project
// is opened, because the sidebar leads straight to a tab. The web version loads a tab on first use.
export const ProjectForLaterTab = lazyWithPreload(() => import("./ProjectForLaterTab").then((m) => m.ProjectForLaterTab));
export const ProjectAiInsightsHistoryPage = lazyWithPreload(() => import("./ProjectAiInsightsHistoryPage").then((m) => m.ProjectAiInsightsHistoryPage));
export const ProjectLabTab = lazyWithPreload(() => import("./ProjectLabTab").then((m) => m.ProjectLabTab));
export const ProjectLoopsTab = lazyWithPreload(() => import("./ProjectLoopsTab").then((m) => m.ProjectLoopsTab));
export const ProjectBranchesPage = lazyWithPreload(() => import("./ProjectBranchesPage").then((m) => m.ProjectBranchesPage));
export const ProjectForgeTab = lazyWithPreload(() => import("./ProjectForgeTab").then((m) => m.ProjectForgeTab));
export const ProjectSettingsPage = lazyWithPreload(() => import("./ProjectSettingsPage").then((m) => m.ProjectSettingsPage));
export const ProjectTasksTab = lazyWithPreload(() => import("./ProjectTasksTab").then((m) => m.ProjectTasksTab));
export const ProjectAutomationsPage = lazyWithPreload(() => import("./ProjectAutomationsPage").then((m) => m.ProjectAutomationsPage));
export const PRELOADED_PROJECT_TABS = [
  ProjectTasksTab, ProjectForgeTab, ProjectBranchesPage, ProjectSettingsPage, ProjectAutomationsPage, ProjectLoopsTab, ProjectLabTab,
  ProjectForLaterTab, ProjectAiInsightsHistoryPage,
];
