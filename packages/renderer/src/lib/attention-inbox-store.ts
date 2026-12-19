import type { AttentionItem } from "@buildwarden/shared";
import type { BuildWardenClient } from "./buildwarden-client-core";

export interface AttentionInboxState {
  items: AttentionItem[];
  loading: boolean;
  error: string | null;
  loaded: boolean;
}

const REFRESH_DEBOUNCE_MS = 1_000;
const POLL_INTERVAL_MS = 30_000;
const RECENT_FRESH_MS = 500;
const RELEVANT_RUN_EVENTS = new Set([
  "status",
  "error",
  "approval-requested",
  "approval-resolved",
  "user-input-requested",
  "user-input-resolved",
]);

/**
 * Shared per-client store for attention inbox items so the status bar / sidebar trigger
 * and Home's waiting-requests counter share one IPC fetch and one set of event listeners.
 */
export class AttentionInboxStore {
  private state: AttentionInboxState = { items: [], loading: true, error: null, loaded: false };
  private readonly listeners = new Set<() => void>();
  private subscribers = 0;
  private generation = 0;
  private inFlight: Promise<void> | null = null;
  private lastLoadedAt = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private teardownListeners: (() => void) | null = null;

  constructor(private readonly client: BuildWardenClient) {}

  getSnapshot = (): AttentionInboxState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(patch: Partial<AttentionInboxState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  retain(options?: { deferInitialLoad?: boolean }): () => void {
    this.subscribers += 1;
    if (this.subscribers === 1) {
      this.startWatching();
    }
    if (!options?.deferInitialLoad) {
      void this.refresh(false);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.subscribers = Math.max(0, this.subscribers - 1);
      if (this.subscribers === 0) {
        this.stopWatching();
      }
    };
  }

  refresh = (force = true): Promise<void> => {
    if (!force) {
      if (this.inFlight) return this.inFlight;
      if (this.state.loaded && Date.now() - this.lastLoadedAt < RECENT_FRESH_MS) {
        return Promise.resolve();
      }
    }
    const current = ++this.generation;
    const task = (async () => {
      try {
        const next = await this.client.getAttentionInbox();
        if (current === this.generation) {
          this.lastLoadedAt = Date.now();
          this.emit({ items: next, error: null, loading: false, loaded: true });
        }
      } catch (caught) {
        if (current === this.generation) {
          this.emit({ error: String(caught), loading: false });
        }
      }
    })();
    this.inFlight = task;
    void task.finally(() => {
      if (this.inFlight === task) this.inFlight = null;
    });
    return task;
  };

  private scheduleRefresh = (): void => {
    this.debounceTimer ??= setTimeout(() => {
      this.debounceTimer = undefined;
      void this.refresh(true);
    }, REFRESH_DEBOUNCE_MS);
  };

  private startWatching(): void {
    const disposes: Array<() => void> = [];
    const safeListen = (subscribe: () => () => void) => {
      try {
        const dispose = subscribe();
        if (typeof dispose === "function") disposes.push(dispose);
      } catch {
        // Clients without live event streams stay on initial/manual reads.
      }
    };
    safeListen(() =>
      this.client.onRunEvent((event) => {
        if (RELEVANT_RUN_EVENTS.has(event.type)) this.scheduleRefresh();
      }),
    );
    safeListen(() => this.client.onOrchestrationChanged(this.scheduleRefresh));
    safeListen(() => this.client.onRunForgeRequestChanged(this.scheduleRefresh));
    safeListen(() => this.client.onProviderCliUpdatesChanged(this.scheduleRefresh));
    safeListen(() => this.client.onAutomationWorkflowChanged(this.scheduleRefresh));

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) void this.refresh(true);
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
      disposes.push(() => document.removeEventListener("visibilitychange", onVisibilityChange));
    }
    this.pollTimer = setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) void this.refresh(true);
    }, POLL_INTERVAL_MS);

    this.teardownListeners = () => {
      for (const dispose of disposes) dispose();
      if (this.debounceTimer !== undefined) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = undefined;
      }
      if (this.pollTimer !== undefined) {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
      }
    };
  }

  private stopWatching(): void {
    this.teardownListeners?.();
    this.teardownListeners = null;
  }
}

const stores = new WeakMap<BuildWardenClient, AttentionInboxStore>();

export const attentionInboxStore = (client: BuildWardenClient): AttentionInboxStore => {
  let store = stores.get(client);
  if (!store) {
    store = new AttentionInboxStore(client);
    stores.set(client, store);
  }
  return store;
};
