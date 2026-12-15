import { lazy, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { BuildWardenClientProvider, Button, ErrorNotification, InstanceContextProvider, LazyPanelErrorBoundary, ModalDialog, setActiveBuildWardenClient, parseScopedId, scopedId, type BuildWardenClient, type InstanceContextValue } from "@buildwarden/renderer";
import { pairingDetailsFromFragment } from "../remote-pairing-code";
import { InstanceManager } from "./instance-manager";
import { FederatedWorkspace } from "./federated-client";
import { InstanceSettings } from "./InstanceSettings";
import { useConnectionError } from "./use-connection-error";
import "./integrated-instances.css";

/** Opened only to add a project on a host, so it loads on first use. */
const RemoteHostProjectDialog = lazy(() => import("@buildwarden/renderer/remote-host-project-dialog").then((m) => ({ default: m.RemoteHostProjectDialog })));

/** Connection infrastructure only: the existing app remains the only navigation shell. */
export const IntegratedRemoteApp = ({ children, standaloneNotifications = false }: { children: (client: BuildWardenClient, manage: () => void) => ReactNode; standaloneNotifications?: boolean }) => {
  const [manager] = useState(() => new InstanceManager({ cookieOrigin: import.meta.env.VITE_WEB_MODE === "hosted" ? undefined : window.location.origin }));
  const [workspace] = useState(() => new FederatedWorkspace(manager));
  const registry = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  useSyncExternalStore(workspace.subscribe, workspace.getVersion);
  const [hint] = useState(() => { const pairing = pairingDetailsFromFragment(); return { ...pairing, hostOrigin: pairing.hostOrigin || (import.meta.env.VITE_WEB_MODE === "hosted" ? "" : window.location.origin) }; });
  const [manage, setManage] = useState(Boolean(hint.code));
  const [addProject, setAddProject] = useState<string | null>(null);
  const activeId = workspace.activeInstanceId;
  const client = useMemo(() => workspace.client(activeId), [workspace, activeId]);
  const projectHost = registry.instances.find((entry) => entry.connection.id === addProject);
  const initialized = registry.instances.some((entry) => entry.snapshot);
  useEffect(() => { void manager.start(); return manager.stop; }, [manager]);
  useEffect(() => { setActiveBuildWardenClient(client); return () => setActiveBuildWardenClient(null); }, [client]);
  const historyWarning = workspace.historyWarning;
  const historyError = useMemo(() => historyWarning
    ? { message: historyWarning, onDismiss: workspace.dismissHistoryWarning }
    : undefined, [historyWarning, workspace]);
  const connectionError = useConnectionError(registry.instances) ?? historyError;
  const manageInstances = useCallback(() => setManage(true), []);
  // The registry publishes after every host refresh; a context that only changes when what it
  // shows changes keeps the whole app below it from re-rendering for each refresh.
  const instanceKey = registry.instances.map((entry) => [entry.connection.id, entry.connection.name, entry.connection.hostOrigin, entry.status, Boolean(entry.client?.capabilities.mutations)].join("\u0000")).join("\u0001");
  const instances = useMemo(() => registry.instances.map((entry) => ({ id: entry.connection.id, name: entry.connection.name,
    label: registry.instances.some((other) => other.connection.id !== entry.connection.id && other.connection.name.toLocaleLowerCase() === entry.connection.name.toLocaleLowerCase()) ? `${entry.connection.name} · ${new URL(entry.connection.hostOrigin).host}` : entry.connection.name,
    status: entry.status, readOnly: !entry.client?.capabilities.mutations,
  // eslint-disable-next-line react-hooks/exhaustive-deps -- instanceKey covers every field read here.
  })), [instanceKey]);
  const contextConnectionError = manage ? undefined : connectionError;
  const context = useMemo<InstanceContextValue>(() => ({
    connectionError: contextConnectionError,
    activeInstanceId: activeId,
    instances,
    selectInstance: workspace.selectInstance,
    manageInstances,
    addProject: () => setAddProject(activeId),
    clientForEntity: (id) => workspace.client(parseScopedId(id)?.instanceId ?? activeId),
    // Shared links carry host-local IDs; ask each connected host directly and scope what it knows.
    deepLinkLookups: () => manager.getSnapshot().instances.flatMap((entry) => entry.client
      ? [{ client: entry.client, scope: (id: string) => scopedId(entry.connection.id, id) }]
      : []),
  }), [activeId, contextConnectionError, instances, manageInstances, manager, workspace]);
  const settings = <InstanceSettings instances={registry.instances} manager={manager} hint={hint} showHeading={!initialized} onAddProject={(id) => { setAddProject(id); setManage(false); }} onPaired={() => setManage(false)} />;
  const notification = connectionError && !manage ? <ErrorNotification error={connectionError.message}
    onDismissError={connectionError.onDismiss}
    action={{ label: "Manage instances", onClick: () => { connectionError.onDismiss(); setManage(true); } }} /> : null;
  if (!registry.loaded) return <main className="bw-instance-gate" role="status">Connecting to BuildWarden instances…</main>;
  if (!initialized) return <main className="bw-instance-gate">{registry.error && <p role="alert">{registry.error}</p>}{settings}{notification}</main>;
  return <InstanceContextProvider value={context}><BuildWardenClientProvider client={client}>
    {children(client, context.manageInstances)}
    {standaloneNotifications && notification}
    {manage && <ModalDialog className="bw-instance-dialog" onClose={() => setManage(false)} title={
      <span className="flex items-center justify-between gap-3">
        <span>Connected instances</span>
        <Button variant="ghost" size="sm" onClick={() => setManage(false)}>Close</Button>
      </span>
    }>
      {settings}
    </ModalDialog>}
    {addProject && projectHost?.client && <LazyPanelErrorBoundary floating label="project dialog"><Suspense fallback={null}><RemoteHostProjectDialog client={projectHost.client} open onClose={() => setAddProject(null)} onProjectAdded={() => { void manager.refresh(projectHost.connection.id); setAddProject(null); }} /></Suspense></LazyPanelErrorBoundary>}
  </BuildWardenClientProvider></InstanceContextProvider>;
};
