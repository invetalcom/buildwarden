import { APP_SETTING_KEYS, type AppSnapshot, type DesktopApi, type RunOrganizationSnapshot, type TokenUsageTotals } from "@buildwarden/shared";
import { IncompleteHostSearchError, RemoteHistoryUpdateRequiredError, mapEntityIds, parseScopedId, scopedId, isRemoteBrowserSetting, readRemoteUiSettings, type BuildWardenClient } from "@buildwarden/renderer";
import { EMPTY_SNAPSHOT } from "@buildwarden/renderer/logic";
import type { InstanceManager, ConnectedInstance } from "./instance-manager";

type Method = keyof DesktopApi;
type Callable = (...args: unknown[]) => unknown;
const AGGREGATE_READS = new Set<Method>(["getAttentionInbox", "listBookmarkEntries", "listChats", "searchBookmarks", "searchChats", "searchRunUserInput"]);
// These return bare ids, which carry no field name to recognize them by.
const ID_LIST_READS = new Set<Method>(["searchBookmarks", "searchChats", "searchRunUserInput"]);
// Each of these searches the unloaded steps of one list. A host that cannot answer leaves the search incomplete.
const SEARCHED_LISTS = new Map<Method, Method>([["searchBookmarks", "listBookmarkEntries"], ["searchChats", "listChats"]]);
const HOST_METHODS = new Set<Method>([
  "getSubscriptionLimits", "getSubscriptionLimitsAvailability", "useSubscriptionReset", "getTerminalSettings",
  "importSkill", "removeImportedSkill",
  "getNetworkProxySettings", "saveNetworkProxySettings", "getUsageCostReport", "countContextTokens", "getProviderCliUpdates", "checkProviderCliUpdates", "runProviderCliUpdate",
  "getAppPaths", "getDetectedCodexInstallation", "getDetectedClaudeInstallation", "getDetectedCursorInstallation", "getDetectedIdePaths", "listIntegratedSkills", "getIntegratedSkillContent",
  "listHostDirectories", "checkProjectFolderGitStatus", "addProject", "addProviderAccount", "addModel", "listAvailableProviderModels", "listComposerCommands", "listAcpRegistryAgents",
  "createChat", "createRunSection", "setAppSetting", "pickProjectDirectory", "pickIdeExecutable", "openExternalUrl", "reportRendererLog",
  "getRemoteAccessStatus", "createRemoteAccessPairing", "listRemoteAccessSessions", "revokeRemoteAccessSession", "getDataRetentionCleanupImpact",
  "deleteDataRetentionCandidates", "getStartupAutomationCatchUp", "resolveStartupAutomationCatchUp",
  "openPathInFileManager", "openFolderInIde", "openSystemTerminalAtPath", "exportDataBackup", "selectDataBackupForImport", "importDataBackup", "resetDatabase", "getDatabaseStorageInfo", "compactDatabase", "showAppMenu",
]);
const HOST_ENTITY_ARGUMENTS = new Set<Method>(["getIntegratedSkillContent", "revokeRemoteAccessSession"]);
// Methods whose second argument names the item they act on (a run, chat or step); it carries the owner.
const SECOND_ARGUMENT_ENTITIES = new Set<Method>(["getSessionSkills", "setSessionSkills", "getVisualReplyFrame", "getStepContent", "listAcpAgentSessions"]);
// Provider catalogs and external forge IDs are not BuildWarden entity IDs.
const RAW_RESULTS = new Set<Method>(["importSkill", "getSessionSkills", "countContextTokens", "listIntegratedSkills", "listAvailableProviderModels", "listComposerCommands", "listAcpRegistryAgents", "listProjectForgeRequests", "getProjectForgeRequestDetails", "getProjectForgeRequestStatus", "getProjectCodeMap", "getRunForgeRequestDetails", "refreshRunForgeRequest", "updateProjectForgeRequest", "mergeProjectForgeRequest", "updateRunForgeRequest", "mergeRunForgeRequest", "getProviderCliUpdates", "checkProviderCliUpdates", "runProviderCliUpdate"]);
const ORGANIZATION_METHODS = new Set<Method>(["createRunSection", "setRunSectionColor", "renameRunSection", "deleteRunSection", "reorderRunSections", "updateRunOrganization"]);
// Input streams do not change snapshot state; refreshing for each event floods the host.
const INPUT_METHODS = new Set<Method>(["runTerminalWrite", "runTerminalResize", "sendRunBrowserInput"]);
const PROJECT_SETTINGS = new Set<string>([APP_SETTING_KEYS.projectRunDefaults, APP_SETTING_KEYS.projectActiveSkills, APP_SETTING_KEYS.projectLabSettings, APP_SETTING_KEYS.projectForgePrMonitorSettings, APP_SETTING_KEYS.projectForgeIssuePreferences, APP_SETTING_KEYS.projectForgeIssueLinks, APP_SETTING_KEYS.projectForgeIssueAutomationHandled, APP_SETTING_KEYS.revisionVerificationPolicy]);

const rawClientCall = (client: BuildWardenClient, method: string, args: unknown[]) => (client[method as Method] as Callable)(...args);
const encode = <T>(instanceId: string, value: T): T => mapEntityIds(value, (id) => id ? scopedId(instanceId, id) : id);
/** Development builds freeze shared event payloads, so a listener that changes one fails loudly. */
const freezeShared = <T>(value: T): T => {
  if (!import.meta.env.DEV || !value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const item of Object.values(value)) freezeShared(item);
  return value;
};
type EventListener = (...args: unknown[]) => void;
/** One host subscription that every renderer listener of the same event and run filter shares. */
type SharedEventSubscription = { listeners: Set<EventListener>; dispose: () => void };
const decode = <T>(value: T, owners: Set<string>): T => mapEntityIds(value, (id) => {
  const ref = parseScopedId(id);
  if (!ref) return id;
  owners.add(ref.instanceId); return ref.id;
});
const mapSettingReferences = (value: unknown, map: (id: string) => string): unknown => {
  if (Array.isArray(value)) return value.map((item) => mapSettingReferences(item, map));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    ["modelId", "providerAccountId", "preferredModelId"].includes(key) && typeof item === "string" && item ? map(item)
      : key === "worktreeModelIds" && Array.isArray(item) ? item.map((id: string) => map(id))
      : key === "modelConfigurations" && item && typeof item === "object" ? Object.fromEntries(Object.entries(item).map(([id, config]) => [map(id), config]))
      : mapSettingReferences(item, map),
  ]));
};
// Issue links point at runs, chats, and tasks, whose ids are scoped per instance like everywhere else in the snapshot.
const ISSUE_LINK_TARGET_FIELDS = new Set(["runId", "chatId", "taskId"]);
const mapIssueLinks = (links: unknown, map: (id: string) => string): unknown => Array.isArray(links)
  ? links.map((link: unknown) => link && typeof link === "object" && !Array.isArray(link)
    ? Object.fromEntries(Object.entries(link).map(([field, item]) => [field, ISSUE_LINK_TARGET_FIELDS.has(field) && typeof item === "string" && item ? map(item) : item]))
    : link)
  : links;
const mapSetting = (key: string, value: unknown, map: (id: string) => string): unknown => {
  const references = mapSettingReferences(value, map);
  const mapped = key === APP_SETTING_KEYS.projectForgeIssueLinks && references && typeof references === "object" && !Array.isArray(references)
    ? Object.fromEntries(Object.entries(references).map(([projectId, links]) => [projectId, mapIssueLinks(links, map)])) : references;
  return PROJECT_SETTINGS.has(key) && mapped && typeof mapped === "object" && !Array.isArray(mapped)
    ? Object.fromEntries(Object.entries(mapped).map(([id, config]) => [map(id), config])) : mapped;
};

const sumTokenTotals = (totals: ReadonlyArray<TokenUsageTotals>): TokenUsageTotals => ({
  inputTokens: totals.reduce((sum, entry) => sum + entry.inputTokens, 0),
  outputTokens: totals.reduce((sum, entry) => sum + entry.outputTokens, 0),
});
/** Runs of every instance are listed together, so the token figures beside them cover every instance too. */
const mergeTokenUsage = (snapshots: ReadonlyArray<AppSnapshot>, costTrackingEnabled: boolean | undefined): AppSnapshot["tokenUsage"] => {
  const usages = snapshots.flatMap((snapshot) => snapshot.tokenUsage ? [snapshot.tokenUsage] : []);
  if (usages.length === 0) return undefined;
  // Daily totals count as complete wherever they are shown, so one older host without them leaves them out.
  const complete = usages.length === snapshots.length && usages.every((usage) => usage.days);
  const days = new Map<string, number>();
  for (const { day, tokens } of usages.flatMap((usage) => usage.days ?? [])) days.set(day, (days.get(day) ?? 0) + tokens);
  return {
    standaloneChats: sumTokenTotals(usages.map((usage) => usage.standaloneChats)),
    today: sumTokenTotals(usages.map((usage) => usage.today)),
    ...(complete ? { days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, tokens]) => ({ day, tokens })) } : {}),
    ...(costTrackingEnabled === undefined ? {} : { costTrackingEnabled }),
  };
};

export class FederatedWorkspace {
  private selectedProjectId: string | null = null;
  private selectedRunId: string | null = null;
  private activeId: string | null = null;
  private version = 0;
  private listeners = new Set<() => void>();
  private projectOrder: string[] = [];
  private browserSettings: Record<string, string> = {};
  private lastRefresh = 0;
  private encodedSnapshots = new WeakMap<AppSnapshot, Map<string, AppSnapshot>>();
  private cache = new Map<string, unknown[]>();
  private historyWarnings = new WeakMap<BuildWardenClient, Map<Method, string>>();
  private clients = new Map<string | null, BuildWardenClient>();
  private sharedEvents = new WeakMap<BuildWardenClient, Map<string, SharedEventSubscription>>();
  constructor(readonly manager: Pick<InstanceManager, "getSnapshot" | "subscribe" | "refresh">) {
    try { this.activeId = localStorage.getItem("buildwarden.instances.active"); this.selectedProjectId = localStorage.getItem("buildwarden.instances.project"); const order: unknown = JSON.parse(localStorage.getItem("buildwarden.instances.project-order") ?? "[]"); if (Array.isArray(order)) this.projectOrder = order.filter((id): id is string => typeof id === "string"); } catch { /* Private browsing. */ }
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getVersion = () => this.version;
  private notify() { this.version++; this.listeners.forEach((listener) => listener()); }
  get activeInstanceId() {
    const instances = this.manager.getSnapshot().instances;
    return instances.some((entry) => entry.connection.id === this.activeId) ? this.activeId : instances[0]?.connection.id ?? null;
  }
  selectInstance = (id: string) => {
    if (!this.manager.getSnapshot().instances.some((entry) => entry.connection.id === id)) return;
    if (this.activeId === id) return;
    this.activeId = id;
    try { localStorage.setItem("buildwarden.instances.active", id); } catch { /* Keep in memory. */ }
    this.notify();
  };
  private entry(id: string | null): ConnectedInstance {
    const entry = this.manager.getSnapshot().instances.find((item) => item.connection.id === id);
    if (!entry?.client || entry.status !== "online") throw new Error(`${entry?.connection.name ?? "This instance"} is not connected. Reconnect it in Manage instances.`);
    return entry;
  }
  private encodeSnapshot(id: string, snapshot: AppSnapshot): AppSnapshot {
    let hosts = this.encodedSnapshots.get(snapshot);
    if (!hosts) { hosts = new Map(); this.encodedSnapshots.set(snapshot, hosts); }
    let encoded = hosts.get(id);
    if (!encoded) { encoded = encode(id, snapshot); hosts.set(id, encoded); }
    return encoded;
  }
  snapshot(defaultId: string | null): AppSnapshot {
    const entries = this.manager.getSnapshot().instances;
    const snapshots = entries.flatMap((entry) => entry.snapshot ? [{ id: entry.connection.id, snapshot: this.encodeSnapshot(entry.connection.id, entry.snapshot) }] : []);
    const active = snapshots.find((entry) => entry.id === defaultId)?.snapshot;
    const rawSettings = entries.find((entry) => entry.connection.id === defaultId)?.snapshot?.settings ?? {};
    const settings = { ...rawSettings, ...readRemoteUiSettings(), ...this.browserSettings };
    if (defaultId) {
      for (const [key, value] of Object.entries(settings)) {
        if ((key === APP_SETTING_KEYS.lastUsedRunModelId || key === APP_SETTING_KEYS.sessionTitleModelId) && value) settings[key] = scopedId(defaultId, value);
        else if (value.startsWith("{")) {
          try { settings[key] = JSON.stringify(mapSetting(key, JSON.parse(value) as unknown, (id) => scopedId(defaultId, id))); } catch { /* Plain settings remain unchanged. */ }
        }
      }
    }
    // Runs and chats of every instance are shown together, so their issue links come from every instance too.
    // Hosts write this setting themselves; it is only read here.
    const issueLinks: Record<string, unknown> = {};
    for (const entry of entries) {
      const raw = entry.snapshot?.settings[APP_SETTING_KEYS.projectForgeIssueLinks];
      if (!raw) continue;
      try {
        const scoped = mapSetting(APP_SETTING_KEYS.projectForgeIssueLinks, JSON.parse(raw) as unknown, (id) => scopedId(entry.connection.id, id));
        if (scoped && typeof scoped === "object" && !Array.isArray(scoped)) Object.assign(issueLinks, scoped);
      } catch { /* A host with a malformed value contributes no links. */ }
    }
    if (Object.keys(issueLinks).length) settings[APP_SETTING_KEYS.projectForgeIssueLinks] = JSON.stringify(issueLinks);
    const projects = snapshots.flatMap((entry) => entry.snapshot.projects);
    if (this.projectOrder.length) projects.sort((a, b) => {
      const left = this.projectOrder.indexOf(a.project.id); const right = this.projectOrder.indexOf(b.project.id);
      return (left < 0 ? Infinity : left) - (right < 0 ? Infinity : right);
    });
    const selectedProjectId = projects.some((entry) => entry.project.id === this.selectedProjectId) ? this.selectedProjectId : active?.selectedProjectId ?? projects[0]?.project.id ?? null;
    return {
      ...EMPTY_SNAPSHOT, ...active, settings, projects, selectedProjectId, selectedRunId: this.selectedRunId,
      tokenUsage: mergeTokenUsage(snapshots.map((entry) => entry.snapshot), active?.tokenUsage?.costTrackingEnabled),
      chats: snapshots.flatMap((entry) => entry.snapshot.chats), bookmarks: snapshots.flatMap((entry) => entry.snapshot.bookmarks), chatBookmarks: snapshots.flatMap((entry) => entry.snapshot.chatBookmarks),
      providerAccounts: snapshots.flatMap((entry) => entry.snapshot.providerAccounts), models: snapshots.flatMap((entry) => entry.snapshot.models),
      runOrganization: this.organization(snapshots.map((entry) => entry.snapshot.runOrganization)),
    };
  }
  private organization(snapshots: Array<RunOrganizationSnapshot | undefined>): RunOrganizationSnapshot {
    return { sections: snapshots.flatMap((snapshot) => snapshot?.sections ?? []), runs: snapshots.flatMap((snapshot) => snapshot?.runs ?? []) };
  }
  get historyWarning(): string {
    return this.manager.getSnapshot().instances.flatMap(({ client, status, connection }) => {
      if (!client || status !== "online") return [];
      const messages = this.historyWarnings.get(client);
      const message = messages && [...messages.values()].find(Boolean);
      return message ? [`${connection.name} (${new URL(connection.hostOrigin).host}) — ${message}`] : [];
    }).join("\n");
  }
  dismissHistoryWarning = () => {
    for (const { client, status } of this.manager.getSnapshot().instances) {
      if (!client || status !== "online") continue;
      // Keep a dismissed entry until this list succeeds so retries stay quiet.
      const messages = this.historyWarnings.get(client);
      messages?.forEach((_, method) => messages.set(method, ""));
    }
    this.notify();
  };
  private async aggregate(method: Method, args: unknown[]): Promise<unknown[]> {
    const entries = this.manager.getSnapshot().instances;
    const searchedList = SEARCHED_LISTS.get(method);
    let incomplete = false;
    const results = await Promise.all(entries.map(async (entry) => {
      const key = JSON.stringify([entry.connection.id, method, args]);
      if (entry.status !== "online" || !entry.client) {
        // Its items are still listed from the cache, so a search that cannot reach it misses their steps.
        if (searchedList && this.cache.get(JSON.stringify([entry.connection.id, searchedList, []]))?.length) incomplete = true;
        return this.cache.get(key) ?? [];
      }
      try {
        const result = await rawClientCall(entry.client, method, args) as unknown[];
        const mapped = ID_LIST_READS.has(method) ? result.map((id) => scopedId(entry.connection.id, String(id))) : encode(entry.connection.id, result);
        this.cache.set(key, mapped);
        if (this.historyWarnings.get(entry.client)?.delete(method)) this.notify();
        return mapped;
      } catch (error) {
        if ((method === "listBookmarkEntries" || method === "listChats") && error instanceof RemoteHistoryUpdateRequiredError) {
          const messages = this.historyWarnings.get(entry.client) ?? new Map<Method, string>();
          if (!messages.has(method)) {
            messages.set(method, error.message);
            this.historyWarnings.set(entry.client, messages);
            this.notify();
          }
        }
        if (searchedList) incomplete = true;
        return this.cache.get(key) ?? [];
      }
    }));
    const combined = results.flat();
    // Each host lists its saved items newest first; the combined list keeps that promise.
    if (method === "listBookmarkEntries") (combined as Array<{ bookmarkedAt: string }>).sort((left, right) => right.bookmarkedAt.localeCompare(left.bookmarkedAt));
    // A list stays usable with what was cached. A search must say that a host did not answer, or its missing matches would look like "no match".
    if (incomplete) throw new IncompleteHostSearchError(combined as string[]);
    return combined;
  }
  /** A facade captures the default host. In-flight settings callbacks cannot jump to another host. */
  client(defaultId: string | null): BuildWardenClient {
    const existing = this.clients.get(defaultId);
    if (existing) return existing;
    const client = new Proxy({} as BuildWardenClient, {
      get: (_target, key) => {
        if (key === "draftScopeId") return defaultId ?? "unselected";
        if (key === "capabilities") {
          const entry = this.manager.getSnapshot().instances.find((item) => item.connection.id === defaultId);
          const fallback = this.manager.getSnapshot().instances.find((item) => item.client)?.client;
          const capabilities = entry?.client?.capabilities ?? fallback?.capabilities;
          if (!capabilities) return { platform: "web", liveEvents: true };
          return entry?.status === "online" ? capabilities : Object.fromEntries(Object.entries(capabilities).map(([name, value]) => [name, name === "platform" ? "web" : name === "liveEvents" ? true : typeof value === "boolean" ? false : value]));
        }
        if (typeof key !== "string" || key === "then") return undefined;
        if (key.startsWith("on")) return (listener: (...args: unknown[]) => void, runIds?: string[]) => this.listen(key, listener, runIds, defaultId);
        return (...args: unknown[]) => this.invoke(defaultId, key as Method, args);
      },
    });
    this.clients.set(defaultId, client);
    return client;
  }
  private listen(method: string, listener: (...args: unknown[]) => void, runIds: string[] | undefined, defaultId: string | null) {
    const subscriptions = new Map<string, { client: BuildWardenClient; dispose: () => void }>();
    const sync = () => {
      const entries = this.manager.getSnapshot().instances;
      for (const [id, subscription] of subscriptions) if (!entries.some((entry) => entry.connection.id === id && entry.client === subscription.client)) { subscription.dispose(); subscriptions.delete(id); }
      for (const entry of entries) {
        if (!entry.client || subscriptions.has(entry.connection.id)) continue;
        if (typeof (entry.client as unknown as Record<string, unknown>)[method] !== "function") continue;
        if (method === "onRunOrganizationChanged" && !entry.snapshot?.runOrganization) continue;
        if (method === "onProviderCliUpdatesChanged" && entry.connection.id !== defaultId) continue;
        const scopedRuns = runIds?.flatMap((id) => { const ref = parseScopedId(id); return ref?.instanceId === entry.connection.id ? [ref.id] : []; });
        if (method === "onRunBrowserEvent" && runIds && !scopedRuns?.length) continue;
        const dispose = this.listenShared(entry.connection.id, entry.client, method, scopedRuns, listener);
        subscriptions.set(entry.connection.id, { client: entry.client, dispose });
      }
    };
    sync();
    const view = () => this.manager.getSnapshot().instances.map((entry) => ({ id: entry.connection.id, snapshot: entry.snapshot, status: entry.status, name: entry.connection.name, client: entry.client }));
    let previous = view();
    const stop = this.manager.subscribe(() => {
      sync();
      if (method !== "onRunOrganizationChanged") return;
      const next = view();
      const changed = next.length !== previous.length || next.some((entry, index) => {
        const old = previous[index];
        return !old || entry.id !== old.id || entry.snapshot !== old.snapshot || entry.status !== old.status || entry.name !== old.name || entry.client !== old.client;
      });
      previous = next;
      if (changed) listener();
    });
    const stopSelection = method === "onRunOrganizationChanged" ? this.subscribe(() => listener()) : () => {};
    return () => { stop(); stopSelection(); subscriptions.forEach((entry) => entry.dispose()); };
  }
  /**
   * Scopes each event of a host once and hands the same payload to every listener: several
   * screens listen to the same run events, and scoping copies the event and re-encodes its
   * step metadata. Listeners must not change a payload; development builds freeze it.
   */
  private listenShared(instanceId: string, client: BuildWardenClient, method: string, scopedRuns: string[] | undefined, listener: EventListener): () => void {
    let byKey = this.sharedEvents.get(client);
    if (!byKey) { byKey = new Map(); this.sharedEvents.set(client, byKey); }
    const key = JSON.stringify([method, scopedRuns ?? null]);
    let shared = byKey.get(key);
    if (!shared) {
      const listeners = new Set<EventListener>();
      const dispose = rawClientCall(client, method, [(...args: unknown[]) => {
        const scoped = args.map((value) => freezeShared(encode(instanceId, value)));
        for (const current of [...listeners]) current(...scoped);
      }, ...(scopedRuns ? [scopedRuns] : [])]) as () => void;
      shared = { listeners, dispose };
      byKey.set(key, shared);
    }
    // A wrapper per subscription, so one function listening twice is also removed once per call.
    const own: EventListener = (...args) => listener(...args);
    const subscription = shared;
    const subscriptions = byKey;
    subscription.listeners.add(own);
    return () => {
      if (!subscription.listeners.delete(own) || subscription.listeners.size > 0) return;
      subscription.dispose();
      if (subscriptions.get(key) === subscription) subscriptions.delete(key);
    };
  }
  private async invoke(defaultId: string | null, method: Method, args: unknown[]): Promise<unknown> {
    if (method === "getSnapshot") {
      if (Date.now() - this.lastRefresh > 5_000) { this.lastRefresh = Date.now(); this.manager.getSnapshot().instances.forEach((entry) => { void this.manager.refresh(entry.connection.id); }); }
      return this.snapshot(defaultId);
    }
    if (method === "refreshSnapshot") {
      this.lastRefresh = Date.now();
      await Promise.all(this.manager.getSnapshot().instances.map((entry) => this.manager.refresh(entry.connection.id, true)));
      return this.snapshot(defaultId);
    }
    if (method === "getAppSettings") {
      const { settings } = this.snapshot(defaultId);
      return Object.fromEntries((args[0] as string[]).filter((key) => Object.hasOwn(settings, key)).map((key) => [key, settings[key]]));
    }
    if (AGGREGATE_READS.has(method)) return this.aggregate(method, args);
    if (method === "setAppSetting" && isRemoteBrowserSetting(args[0] as string)) {
      const client = this.manager.getSnapshot().instances.find((entry) => entry.client)?.client;
      if (!client) throw new Error("Connect an instance to initialize browser preferences.");
      await client.setAppSetting(args[0] as string, args[1] as string); this.browserSettings[args[0] as string] = args[1] as string; this.notify(); return;
    }
    if (method === "reorderProjects") { this.projectOrder = args[0] as string[]; try { localStorage.setItem("buildwarden.instances.project-order", JSON.stringify(this.projectOrder)); } catch { /* Keep in memory. */ } this.notify(); return; }
    if (method === "acknowledgeAttentionItems" || method === "reorderRunSections" || method === "resolveStartupAutomationCatchUp") {
      const groups = new Map<string, string[]>();
      for (const value of args[0] as string[]) {
        const ref = parseScopedId(value); if (!ref) throw new Error("Missing instance on this item.");
        groups.set(ref.instanceId, [...(groups.get(ref.instanceId) ?? []), ref.id]);
      }
      // Check every destination before sending a batch; never fall back to the selected host.
      const destinations = [...groups].map(([id, ids]) => ({ entry: this.entry(id), ids }));
      const results = [];
      for (const { entry, ids } of destinations) results.push(encode(entry.connection.id, await rawClientCall(entry.client!, method, [ids])));
      await Promise.all(destinations.map(({ entry }) => this.manager.refresh(entry.connection.id, true)));
      return method === "reorderRunSections" ? this.snapshot(defaultId).runOrganization : method === "resolveStartupAutomationCatchUp" ? results.flat() : undefined;
    }
    const owners = new Set<string>();
    const wireArgs = args.map((arg, index) => {
      if (SECOND_ARGUMENT_ENTITIES.has(method) && index === 1 && typeof arg === "string") {
        const ref = parseScopedId(arg); if (ref) { owners.add(ref.instanceId); return ref.id; }
      }
      // Only the first positional string is an entity reference. Other strings can be prompts or tokens.
      if (index === 0 && typeof arg === "string" && method !== "setAppSetting" && (!HOST_METHODS.has(method) || HOST_ENTITY_ARGUMENTS.has(method))) {
        const ref = parseScopedId(arg); if (ref) { owners.add(ref.instanceId); return ref.id; }
      }
      // Answers are keyed by arbitrary question IDs, and their values are user text.
      if ((method === "respondToRunUserInput" || method === "respondToChatUserInput") && index === 2) return arg;
      return typeof arg === "object" ? decode(arg, owners) : arg;
    });
    if (owners.size > 1) throw new Error(ORGANIZATION_METHODS.has(method) ? "Runs can only be moved to sections on the same instance. Choose a section on the run's instance." : "These items belong to different instances. Select a model and workspace from the same instance.");
    const owner = [...owners][0] ?? defaultId;
    if (!owners.size && !HOST_METHODS.has(method) && !(method === "setRunSectionColor" && args[0] === "uncategorized")) throw new Error(`Cannot route ${method} without an instance-owned item.`);
    if (method === "selectProject") {
      const changed = this.selectedProjectId !== args[0];
      this.selectedProjectId = args[0] as string; this.selectedRunId = null;
      try { localStorage.setItem("buildwarden.instances.project", this.selectedProjectId); } catch { /* Keep in memory. */ }
      this.selectInstance(owner!); if (changed) this.notify(); return;
    }
    if (method === "activateRun") { this.selectedRunId = args[0] as string; this.selectInstance(owner!); return; }
    if (method === "releaseRun") { if (this.selectedRunId === args[0]) this.selectedRunId = null; return; }
    if (method === "respondToShellApproval" || method === "respondToRunUserInput" || method === "respondToChatUserInput" || method === "cancelRunShell") {
      const ref = parseScopedId(args[1] as string);
      if (ref) { if (ref.instanceId !== owner) throw new Error("The request belongs to a different instance."); wireArgs[1] = ref.id; }
    }
    if (method === "setAppSetting") {
      if ((args[0] === APP_SETTING_KEYS.lastUsedRunModelId || args[0] === APP_SETTING_KEYS.sessionTitleModelId)) {
        const ref = parseScopedId(args[1] as string);
        if (ref && ref.instanceId !== owner) throw new Error("Settings contain references to a different instance.");
        wireArgs[1] = ref?.id ?? args[1];
      }
      else if (typeof args[1] === "string" && args[1].startsWith("{")) {
        try { wireArgs[1] = JSON.stringify(mapSetting(args[0] as string, JSON.parse(args[1]) as unknown, (value) => { const ref = parseScopedId(value); if (ref) owners.add(ref.instanceId); return ref?.id ?? value; })); } catch { /* Plain text is preserved. */ }
        if ([...owners].some((id) => id !== owner)) throw new Error("Settings contain references to a different instance.");
      }
    }
    const entry = this.entry(owner);
    const result = await rawClientCall(entry.client!, method, wireArgs);
    const isWrite = !INPUT_METHODS.has(method) && !/^(get|list|check|query|search|is|open|pick|report|count)/.test(method);
    if (isWrite) await this.manager.refresh(entry.connection.id, true);
    if (ORGANIZATION_METHODS.has(method)) return this.snapshot(defaultId).runOrganization;
    if (method === "getSubscriptionLimits" || method === "useSubscriptionReset") {
      // Limits belong to the selected host. Window IDs and reset tokens are provider data.
      return result;
    }
    if (method === "getUsageCostReport") {
      // Usage modelId values are provider names, not database references.
      const report = result as Awaited<ReturnType<BuildWardenClient["getUsageCostReport"]>>;
      return { ...encode(entry.connection.id, report), models: report.models };
    }
    return RAW_RESULTS.has(method) ? result : encode(entry.connection.id, result);
  }
}
