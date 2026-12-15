import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useBuildWardenClient } from "./buildwarden-client";
import { useInstanceContext } from "./instance-context";
import { parseScopedId } from "./instance-identity";
import { composerDraftKey, composerDraftStore, type ComposerDraftKind, type ComposerDraftSnapshot } from "./composer-draft-store";

const inactiveSnapshot: ComposerDraftSnapshot = {
  attachmentIds: [], prompt: "", files: [], captures: [], readOnly: true, acquiringLock: false,
  loading: false, saving: false, submitting: false, error: null, missing: [],
};

function useComposerDraftKey(kind: ComposerDraftKind, entityId: string): string {
  const client = useBuildWardenClient();
  const instances = useInstanceContext();
  const owner = parseScopedId(entityId);
  const environment = owner?.instanceId ?? instances?.activeInstanceId ?? (typeof client.draftScopeId === "string" ? client.draftScopeId : "desktop");
  return composerDraftKey(environment, kind, owner?.id ?? entityId);
}

function useComposerDraftActions(key: string, active: boolean) {
  return useMemo(() => ({
    prepareRunBatch: (signature: string) => {
      if (!active) throw new Error("Open this composer before starting a run.");
      return composerDraftStore.prepareRunBatch(key, signature);
    },
    setPrompt: (value: Parameters<typeof composerDraftStore.setPrompt>[1]) => { if (active) composerDraftStore.setPrompt(key, value); },
    setSkillIds: (value: string[] | null) => { if (active) composerDraftStore.setSkillIds(key, value); },
    seedPrompt: (value: string) => { if (active) composerDraftStore.seedPrompt(key, value); },
    setFiles: (value: Parameters<typeof composerDraftStore.setFiles>[1]) => { if (active) composerDraftStore.setFiles(key, value); },
    setCaptures: (value: Parameters<typeof composerDraftStore.setCaptures>[1]) => { if (active) composerDraftStore.setCaptures(key, value); },
    clearSubmitted: (submitted: ComposerDraftSnapshot) => composerDraftStore.clearSubmitted(key, submitted),
    removeMissing: (id: string) => { if (active) composerDraftStore.removeMissing(key, id); },
  }), [active, key]);
}

/** Inactive composers neither load draft attachments nor claim editing ownership. */
export function useComposerDraft(kind: ComposerDraftKind, entityId = "new", { active = true }: { active?: boolean } = {}) {
  const key = useComposerDraftKey(kind, entityId);
  const subscribe = useCallback((listener: () => void) => active ? composerDraftStore.subscribe(key, listener) : () => {}, [active, key]);
  const getSnapshot = useCallback(() => active ? composerDraftStore.getSnapshot(key) : inactiveSnapshot, [active, key]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const actions = useComposerDraftActions(key, active);
  return { ...snapshot, ...actions, beginSubmission: () => active ? composerDraftStore.beginSubmission(key, snapshot) : null, blocked: snapshot.readOnly || snapshot.loading || snapshot.missing.length > 0 };
}

export type ComposerDraft = ReturnType<typeof useComposerDraft>;

/** True when two snapshots differ at most in their prompt. */
const sameApartFromPrompt = (left: ComposerDraftSnapshot, right: ComposerDraftSnapshot): boolean => {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)] as Array<keyof ComposerDraftSnapshot>);
  for (const name of keys) {
    if (name === "prompt") continue;
    if (name === "skillIds" ? JSON.stringify(left.skillIds ?? null) !== JSON.stringify(right.skillIds ?? null) : left[name] !== right[name]) return false;
  }
  return true;
};

/**
 * The draft without its live prompt, for a page that hosts a composer: typing re-renders only the
 * part that reads the prompt (`useComposerDraftPrompt`), not the page. `currentSnapshot()` reads the
 * prompt at the moment of sending.
 */
export function useComposerDraftControls(kind: ComposerDraftKind, entityId = "new") {
  const key = useComposerDraftKey(kind, entityId);
  const subscribe = useCallback((listener: () => void) => composerDraftStore.subscribe(key, listener), [key]);
  const cache = useRef<{ key: string; raw: ComposerDraftSnapshot; view: Omit<ComposerDraftSnapshot, "prompt"> } | null>(null);
  const getSnapshot = useCallback(() => {
    const raw = composerDraftStore.getSnapshot(key);
    const last = cache.current;
    if (last && last.key === key && (last.raw === raw || sameApartFromPrompt(last.raw, raw))) {
      last.raw = raw;
      return last.view;
    }
    const view: Partial<ComposerDraftSnapshot> = { ...raw };
    delete view.prompt;
    cache.current = { key, raw, view: view as Omit<ComposerDraftSnapshot, "prompt"> };
    return cache.current.view;
  }, [key]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const actions = useComposerDraftActions(key, true);
  const currentSnapshot = useCallback(() => composerDraftStore.getSnapshot(key), [key]);
  return {
    ...snapshot,
    ...actions,
    currentSnapshot,
    /** Pass the snapshot whose prompt and files are being sent, so an edit made meanwhile is not cleared. */
    beginSubmission: (expected: ComposerDraftSnapshot = composerDraftStore.getSnapshot(key)) => composerDraftStore.beginSubmission(key, expected),
    blocked: snapshot.readOnly || snapshot.loading || snapshot.missing.length > 0,
  };
}

export type ComposerDraftControls = ReturnType<typeof useComposerDraftControls>;

/** The live prompt of a draft, for the composer that a `useComposerDraftControls` page renders. */
export function useComposerDraftPrompt(kind: ComposerDraftKind, entityId = "new"): string {
  const key = useComposerDraftKey(kind, entityId);
  const subscribe = useCallback((listener: () => void) => composerDraftStore.subscribe(key, listener), [key]);
  const getPrompt = useCallback(() => composerDraftStore.getSnapshot(key).prompt, [key]);
  return useSyncExternalStore(subscribe, getPrompt, getPrompt);
}
