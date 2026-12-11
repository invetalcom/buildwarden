import type {
  AppMenuCommand,
  AppWarning,
  AutomationStartedNotificationPayload,
  AutomationWorkflowChangedPayload,
  ChatEvent,
  OrchestrationChangedPayload,
  OwnedProcessesSnapshot,
  ProjectForgeRequestNotificationPayload,
  ProjectForgeRequestOpenPayload,
  ProjectLoopChangedPayload,
  ProjectTaskChangedPayload,
  ProviderCliUpdateSnapshot,
  RunForgeRequestChangedPayload,
  RunEvent,
} from "@buildwarden/shared";
import { logError } from "./logger";

export interface HostEventMap {
  runOrganization: { changedAt: string };
  run: RunEvent;
  chat: ChatEvent;
  warning: AppWarning;
  automationStarted: AutomationStartedNotificationPayload;
  automation: AutomationWorkflowChangedPayload;
  loop: ProjectLoopChangedPayload;
  task: ProjectTaskChangedPayload;
  orchestration: OrchestrationChangedPayload;
  forge: RunForgeRequestChangedPayload;
  forgeRequestOpen: ProjectForgeRequestOpenPayload;
  forgeRequestNotification: ProjectForgeRequestNotificationPayload;
  appMenuCommand: AppMenuCommand;
  appSettingsChanged: undefined;
  providerCliUpdates: ProviderCliUpdateSnapshot;
  ownedProcesses: OwnedProcessesSnapshot;
}

type HostEventListener<K extends keyof HostEventMap> = (payload: HostEventMap[K]) => void;

/**
 * Process-local event fan-out shared by every host transport. Electron IPC is
 * the only subscriber today; the loopback WebSocket server can subscribe to
 * the same events without changing controller or worker code.
 */
export class HostEventBus {
  private readonly listeners = new Map<keyof HostEventMap, Set<(payload: never) => void>>();

  /**
   * Every listener gets the event. One that throws is logged: its failure must neither reach the
   * publisher, which is often in the middle of saving a run, nor keep the event from the others.
   */
  publish<K extends keyof HostEventMap>(type: K, payload: HostEventMap[K]): void {
    for (const listener of this.listeners.get(type) ?? []) {
      try {
        listener(payload as never);
      } catch (error) {
        logError("A listener of a host event failed.", { event: type, error });
      }
    }
  }

  subscribe<K extends keyof HostEventMap>(type: K, listener: HostEventListener<K>): () => void {
    let listeners = this.listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(type, listeners);
    }
    listeners.add(listener as (payload: never) => void);
    return () => {
      listeners?.delete(listener as (payload: never) => void);
      if (listeners?.size === 0) {
        this.listeners.delete(type);
      }
    };
  }
}
