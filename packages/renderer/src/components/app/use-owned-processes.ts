import {
  mergeOwnedProcessOutput,
  ownedProcessOutputCursor,
  ownedProcessOwnerKey,
  type ManageOwnedProcessesInput,
  type OwnedProcessOutput,
  type OwnedProcessOwnerKind,
  type OwnedProcessesSnapshot,
} from "@buildwarden/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { reportRendererError } from "../../lib/report-renderer-error";

/** How often the output of a running process is read again. */
const OUTPUT_REFRESH_MS = 1_500;

/**
 * The output of one process, read again while it runs. Each read sends what the last one returned,
 * so only new output travels; reads pause while the page is hidden and resume when it shows.
 */
export const useOwnedProcessOutput = (loadOutput: OwnedProcessesState["loadOutput"], processId: string | null, running: boolean): OwnedProcessOutput | null => {
  const [output, setOutput] = useState<OwnedProcessOutput | null>(null);
  const latest = useRef<OwnedProcessOutput | null>(null);
  useEffect(() => {
    // Another process starts empty; the same one keeps its output when it exits.
    if (latest.current?.processId !== processId) {
      latest.current = null;
      setOutput(null);
    }
    if (!processId) return;
    let disposed = false;
    let inFlight = false;
    const load = () => {
      if (inFlight || (running && typeof document !== "undefined" && document.hidden)) return;
      inFlight = true;
      void loadOutput(processId, latest.current).then((next) => {
        inFlight = false;
        if (disposed || !next) return;
        latest.current = next;
        setOutput(next);
      });
    };
    load();
    if (!running) return () => { disposed = true; };
    const timer = window.setInterval(load, OUTPUT_REFRESH_MS);
    const onVisibility = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [loadOutput, processId, running]);
  return output;
};

type ProcessActionInput = Omit<ManageOwnedProcessesInput, "owner"> & { processId?: string };

export interface OwnedProcessesState {
  /** False on clients that cannot inspect host processes (the hosted web client). */
  available: boolean;
  /** Whether this client may stop, kill, or restart the owner's processes. */
  canManage: boolean;
  snapshot: OwnedProcessesSnapshot | null;
  error: string | null;
  /** Process id (or bulk action name) currently being acted on. */
  pending: ReadonlySet<string>;
  act: (input: ProcessActionInput) => Promise<void>;
  /** Reads a process's output; with the output read before, only new output is transferred. */
  loadOutput: (processId: string, previous?: OwnedProcessOutput | null) => Promise<OwnedProcessOutput | null>;
  clearError: () => void;
}

/** Below the host's 30-second observation window for listening-port probes. */
const OBSERVATION_HEARTBEAT_MS = 20_000;

/** Re-renders once a second while something runs, so durations stay current. */
export const useProcessClock = (active: boolean): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
};

/** Live view of the processes a run's or chat's agent started, plus the actions on them. */
export const useOwnedProcesses = (kind: OwnedProcessOwnerKind, id: string | null): OwnedProcessesState => {
  const client = useBuildWardenClient();
  // A renderer reloaded against an older desktop bridge lacks these methods; treat it as unavailable.
  const available = client.capabilities.processInspection === true && Boolean(id) &&
    typeof client.getOwnedProcesses === "function" && typeof client.onOwnedProcessesChanged === "function";
  // Read-only remote sessions may watch processes but not stop or restart them.
  const canManage = available && (kind === "run" ? client.capabilities.runMutations : client.capabilities.chatMutations);
  const owner = useMemo(() => (id ? { kind, id } : null), [id, kind]);
  const ownerKey = owner ? ownedProcessOwnerKey(owner) : null;
  const [snapshot, setSnapshot] = useState<OwnedProcessesSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  /** Bumped when the client or owner changes; results of older requests are then ignored. */
  const generationRef = useRef(0);

  useEffect(() => {
    generationRef.current += 1;
    setSnapshot(null);
    setError(null);
    setPending(new Set());
    if (!available || !owner) return;
    let disposed = false;
    const unsubscribe = client.onOwnedProcessesChanged((next) => {
      if (!disposed && ownedProcessOwnerKey(next.owner) === ownerKey) setSnapshot(next);
    });
    void client.getOwnedProcesses(owner).then(
      (next) => {
        // A pushed update may already be newer than this initial read.
        if (!disposed) setSnapshot((current) => current ?? next);
      },
      (caught: unknown) => {
        reportRendererError("renderer.owned-processes.load", caught, { owner: ownerKey });
        if (!disposed) setError(caught instanceof Error ? caught.message : "Could not load processes.");
      },
    );
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [available, client, owner, ownerKey]);

  // The host probes listening ports every few seconds only while someone looks at processes; a read
  // keeps that window open (30 s). Only an owner with a live process has ports to show, and the
  // observation is shared by every owner, so an empty view must not keep it open. Changes arrive as
  // events, so the result is not needed. A chat shows no agent rows, so its agent alone has no
  // ports on screen and does not count; a run's process panel can show agents.
  const hasLiveProcess = snapshot?.processes.some((process) =>
    process.status !== "exited" && (kind === "run" || process.role !== "agent")) === true;
  useEffect(() => {
    if (!available || !owner || !hasLiveProcess) return;
    const heartbeat = window.setInterval(() => {
      if (document.visibilityState === "visible") void client.getOwnedProcesses(owner).catch(() => undefined);
    }, OBSERVATION_HEARTBEAT_MS);
    return () => window.clearInterval(heartbeat);
  }, [available, client, hasLiveProcess, owner]);

  const act = useCallback(async (input: ProcessActionInput) => {
    if (!owner) return;
    const generation = generationRef.current;
    const current = () => generationRef.current === generation;
    const key = input.processId ?? input.action;
    setPending((pendingKeys) => new Set(pendingKeys).add(key));
    setError(null);
    try {
      const next = await client.manageOwnedProcesses({ ...input, owner } as ManageOwnedProcessesInput);
      // Another run or chat may be shown by now; its snapshot must not be replaced by this one.
      if (current()) setSnapshot(next);
    } catch (caught) {
      if (current()) setError(caught instanceof Error ? caught.message : "The process action failed.");
    } finally {
      if (current()) {
        setPending((pendingKeys) => {
          const next = new Set(pendingKeys);
          next.delete(key);
          return next;
        });
      }
    }
  }, [client, owner]);

  const loadOutput = useCallback(async (processId: string, previous?: OwnedProcessOutput | null) => {
    if (!owner) return null;
    const generation = generationRef.current;
    try {
      // A cursor goes only to hosts that sent a version: older hosts reject the extra argument.
      const cursor = ownedProcessOutputCursor(previous, processId);
      const output = cursor
        ? mergeOwnedProcessOutput(previous, await client.getOwnedProcessOutput(owner, processId, cursor))
        : await client.getOwnedProcessOutput(owner, processId);
      return generationRef.current === generation ? output : null;
    } catch (caught) {
      if (generationRef.current === generation) setError(caught instanceof Error ? caught.message : "Could not read the output.");
      return null;
    }
  }, [client, owner]);

  const clearError = useCallback(() => setError(null), []);

  return { available, canManage, snapshot, error, pending, act, loadOutput, clearError };
};
