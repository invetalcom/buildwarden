import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { APP_SETTING_KEYS, parseDesignScheme, type DeepLinkTarget } from "@buildwarden/shared";
import { applyDesignSchemeToDocument, readCachedBrowserDesignScheme } from "@buildwarden/renderer/design-scheme";
import type { BuildWardenClient } from "@buildwarden/renderer";
import { DeepLinkNavigationContext, InstanceBadge, LazyPanelErrorBoundary, useInstanceContext, useResolveDeepLink, parseScopedId } from "@buildwarden/renderer";
import { FolderGit2, Plus, Settings } from "lucide-react";
import { MobileAppProvider, useMobileApp, type MobileAppValue } from "./data/mobile-app-context";
import { countRunsNeedingAttention, defaultProjectId, flattenRuns, isActiveRun } from "./data/selectors";
import { useApprovalQueue } from "./data/use-approval-queue";
import { useSnapshot } from "./data/use-snapshot";
import { useVisualViewportHeight } from "./lib/visual-viewport";
import { HOME_ROUTE, useMobileRouter } from "./nav/mobile-router";
import { pendingRouteLink, routeForDeepLinkTarget } from "./nav/deep-link-routes";
import { ApprovalSheet } from "./components/ApprovalSheet";
import { Drawer } from "./components/Drawer";
import { TabBar } from "./components/TabBar";
import { Badge, Button, CenteredSpinner, EmptyState, ListRow, SectionLabel } from "./components/primitives";
import { ChatsScreen } from "./screens/ChatsScreen";
import { HomeScreen } from "./screens/HomeScreen";
import { MoreScreen } from "./screens/MoreScreen";
import { RunsScreen } from "./screens/RunsScreen";

/**
 * The two transcript screens are the only ones that render Markdown or parse diffs, which together
 * are heavier than the whole rest of the mobile UI. Loading them on demand keeps the list screens
 * — the first thing a phone paints — small.
 */
const RunDetailScreen = lazy(() => import("./screens/RunDetailScreen").then((m) => ({ default: m.RunDetailScreen })));
const ChatDetailScreen = lazy(() => import("./screens/ChatDetailScreen").then((m) => ({ default: m.ChatDetailScreen })));
/** Opt-in and rarely opened, so it stays out of the initial bundle too. */
const UsageScreen = lazy(() => import("./screens/UsageScreen").then((m) => ({ default: m.UsageScreen })));
/**
 * Only the four tab screens load with the shell. The rest are opened from a tab, and two of them
 * bring large editors: New Run the composer and attachments, Settings the theme editor.
 */
const NewRunScreen = lazy(() => import("./screens/NewRunScreen").then((m) => ({ default: m.NewRunScreen })));
const SettingsScreen = lazy(() => import("./screens/SettingsScreen").then((m) => ({ default: m.SettingsScreen })));
const ProjectScreen = lazy(() => import("./screens/ProjectScreen").then((m) => ({ default: m.ProjectScreen })));
const ProjectsScreen = lazy(() => import("./screens/ProjectsScreen").then((m) => ({ default: m.ProjectsScreen })));
const BookmarksScreen = lazy(() => import("./screens/BookmarksScreen").then((m) => ({ default: m.BookmarksScreen })));
const SearchScreen = lazy(() => import("./screens/SearchScreen").then((m) => ({ default: m.SearchScreen })));

const ProjectDrawerContent = ({ onClose }: { onClose: () => void }) => {
  const instances = useInstanceContext();
  const { snapshot, activeProjectId, selectProject, router, client } = useMobileApp();

  return (
    <>
      <div className="m-scroll flex-1">
        <SectionLabel>Projects</SectionLabel>
        {snapshot.projects.map((entry) => {
          const active = flattenRuns([entry]).filter((item) => isActiveRun(item.run)).length;
          return (
            <ListRow
              key={entry.project.id}
              leading={<FolderGit2 className="size-5" />}
              title={entry.project.name}
                subtitle={<><InstanceBadge entityId={entry.project.id} /> {entry.project.baseBranch}</>}
              trailing={
                <>
                  {active > 0 ? <Badge tone="accent">{active}</Badge> : null}
                  {entry.project.id === activeProjectId ? <Badge tone="success">current</Badge> : null}
                </>
              }
              onClick={() => {
                selectProject(entry.project.id);
                onClose();
                router.push({ name: "project", projectId: entry.project.id, tab: "overview" });
              }}
            />
          );
        })}
      </div>
      <div className="shrink-0 border-t border-[var(--ec-border)]">
        {instances && <ListRow title="Manage instances" subtitle="Add, name, or reconnect hosts" onClick={() => { onClose(); instances.manageInstances(); }} />}
        {client.capabilities.runMutations ? (
          <ListRow
            leading={<Plus className="size-5" />}
            title="New run"
            onClick={() => {
              onClose();
              router.push({ name: "new-run", ...(activeProjectId ? { projectId: activeProjectId } : {}) });
            }}
          />
        ) : null}
        <ListRow
          leading={<Settings className="size-5" />}
          title="Settings"
          onClick={() => {
            onClose();
            router.push({ name: "settings" });
          }}
        />
      </div>
    </>
  );
};

const CurrentScreen = () => {
  const { router } = useMobileApp();
  const route = router.route;
  switch (route.name) {
    case "home":
      return <HomeScreen />;
    case "runs":
      return <RunsScreen />;
    case "chats":
      return <ChatsScreen />;
    case "more":
      return <MoreScreen />;
    case "run":
      return <RunDetailScreen runId={route.runId} segment={route.segment} />;
    case "chat":
      return <ChatDetailScreen chatId={route.chatId} />;
    case "projects":
      return <ProjectsScreen />;
    case "project":
      return <ProjectScreen projectId={route.projectId} tab={route.tab} />;
    case "bookmarks":
      return <BookmarksScreen />;
    case "usage":
      return <UsageScreen />;
    case "search":
      return <SearchScreen />;
    case "new-run":
      return <NewRunScreen projectId={route.projectId} taskId={route.taskId} />;
    case "settings":
      return <SettingsScreen section={route.section} />;
  }
};

export const MobileShell = ({
  client,
  disconnect,
}: {
  client: BuildWardenClient;
  disconnect: (changeHost?: boolean) => Promise<void>;
}) => {
  const snapshotStore = useSnapshot(client);
  const approvals = useApprovalQueue(client);
  useVisualViewportHeight();
  const router = useMobileRouter();
  const instances = useInstanceContext();
  // New Run's route only seeds the composer; its current project controls the instance afterwards.
  const routeOwner = router.route.name === "new-run" ? undefined : "runId" in router.route ? parseScopedId(router.route.runId)?.instanceId : "chatId" in router.route ? parseScopedId(router.route.chatId)?.instanceId : "projectId" in router.route ? parseScopedId(router.route.projectId)?.instanceId : undefined;
  useEffect(() => { if (routeOwner && routeOwner !== instances?.activeInstanceId) instances?.selectInstance(routeOwner); }, [routeOwner, instances]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  const snapshot = snapshotStore.snapshot;
  // Keyed on the three settings the scheme reads: other settings changes must not restyle the document.
  const rawScheme = snapshot.settings[APP_SETTING_KEYS.designScheme];
  const rawUiTheme = snapshot.settings[APP_SETTING_KEYS.uiTheme];
  const rawDarkMode = snapshot.settings[APP_SETTING_KEYS.darkMode];
  // Until the first snapshot arrives its settings are empty, so they would name the default theme.
  // Keep the cached one meanwhile, and never write the default over that cache (as desktop does).
  const snapshotReady = snapshotStore.loaded && !snapshotStore.error;
  const designScheme = useMemo(
    () => snapshotReady
      ? parseDesignScheme({ [APP_SETTING_KEYS.designScheme]: rawScheme, [APP_SETTING_KEYS.uiTheme]: rawUiTheme, [APP_SETTING_KEYS.darkMode]: rawDarkMode })
      : readCachedBrowserDesignScheme(),
    [snapshotReady, rawScheme, rawUiTheme, rawDarkMode],
  );
  const theme = designScheme.mode;

  useEffect(() => {
    if (!snapshotReady) return;
    applyDesignSchemeToDocument(designScheme);
  }, [designScheme, snapshotReady]);

  // Adopt the host's selected project until the user picks one here.
  useEffect(() => {
    setActiveProjectId((current) => (current && snapshot.projects.some((entry) => entry.project.id === current) ? current : defaultProjectId(snapshot)));
  }, [snapshot]);

  const value = useMemo<MobileAppValue>(
    () => ({
      client,
      snapshot: router.route.name === "settings" && instances ? {
        ...snapshot,
        projects: snapshot.projects.filter((entry) => parseScopedId(entry.project.id)?.instanceId === instances.activeInstanceId),
        models: snapshot.models.filter((entry) => parseScopedId(entry.id)?.instanceId === instances.activeInstanceId),
        providerAccounts: snapshot.providerAccounts.filter((entry) => parseScopedId(entry.id)?.instanceId === instances.activeInstanceId),
      } : snapshot,
      snapshotStore,
      approvals,
      router,
      theme,
      activeProjectId,
      selectProject: (projectId: string) => {
        setActiveProjectId(projectId);
        void client.selectProject(projectId).catch(() => undefined);
      },
      openProjectDrawer: () => setDrawerOpen(true),
      disconnect,
    }),
    [activeProjectId, approvals, client, disconnect, router, snapshot, snapshotStore, theme, instances],
  );

  const attentionCount = useMemo(() => countRunsNeedingAttention(snapshot.projects), [snapshot.projects]);

  // Shared links carry host-local IDs; resolve them to this UI's instance-scoped IDs before showing a screen.
  const resolveLink = useResolveDeepLink(snapshot);
  const hasInstances = Boolean(instances);
  const pendingLink = useMemo(
    () => (hasInstances ? pendingRouteLink(router.route, (id) => parseScopedId(id) !== null) : null),
    [hasInstances, router.route],
  );
  const [failedLinkKey, setFailedLinkKey] = useState<string | null>(null);
  const replaceRoute = router.replace;
  const pushRoute = router.push;
  // Project links resolve only against the snapshot, so judge them once a snapshot has arrived. A
  // failed first load leaves an empty snapshot and an error; a later successful refresh clears it.
  // Run and chat links ask the hosts directly and resolve (or fail visibly) without waiting.
  const awaitingSnapshot = pendingLink?.target.kind === "project" && !(snapshotStore.loaded && !snapshotStore.error);
  useEffect(() => {
    if (!pendingLink || awaitingSnapshot) return;
    let cancelled = false;
    void resolveLink(pendingLink.target).then((resolved) => {
      if (cancelled) return;
      const next = resolved ? pendingLink.toRoute(resolved) : null;
      if (next) replaceRoute(next);
      else setFailedLinkKey(pendingLink.key);
    });
    return () => { cancelled = true; };
  }, [awaitingSnapshot, pendingLink, replaceRoute, resolveLink]);
  const openDeepLink = useCallback((target: DeepLinkTarget) => pushRoute(routeForDeepLinkTarget(target)), [pushRoute]);

  return (
    <DeepLinkNavigationContext.Provider value={openDeepLink}>
    <MobileAppProvider value={value}>
      <div className="m-shell">
        <div className="relative flex min-h-0 flex-1 flex-col">
          {/* A screen whose code failed to load offers a reload; another route gets a fresh boundary. */}
          <LazyPanelErrorBoundary key={router.route.name} label="screen">
          <Suspense fallback={<CenteredSpinner />}>
            {pendingLink
              ? failedLinkKey === pendingLink.key
                ? (
                  <EmptyState
                    title="Link unavailable"
                    message={`This ${pendingLink.target.kind} was deleted, or it belongs to an instance that is not connected.`}
                    action={<Button onClick={() => router.replace(HOME_ROUTE)}>Go to home</Button>}
                  />
                )
                : <CenteredSpinner label="Opening link" />
              : <CurrentScreen />}
          </Suspense>
          </LazyPanelErrorBoundary>
        </div>
        <TabBar
          active={router.activeTab}
          onSelect={router.selectTab}
          badges={{ home: attentionCount + approvals.pending.length }}
        />
      </div>

      <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)}>
        <ProjectDrawerContent onClose={() => setDrawerOpen(false)} />
      </Drawer>

      <ApprovalSheet />
    </MobileAppProvider>
    </DeepLinkNavigationContext.Provider>
  );
};
