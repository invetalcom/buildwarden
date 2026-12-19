import { useEffect, useRef, useSyncExternalStore } from "react";
import type { BuildWardenClient } from "./buildwarden-client-core";
import { subscriptionLimitsStore } from "./subscription-limits-store";

const INSTALLED_FOCUS_RECHECK_MIN_INTERVAL_MS = 60_000;

export function useSubscriptionLimits(client: BuildWardenClient) {
  const store = subscriptionLimitsStore(client);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return { ...state, refresh: store.refresh, replaceReport: store.replaceReport };
}

export function useSubscriptionLimitsStartup(client: BuildWardenClient, providerConfigKey: string, enabled = true) {
  const store = subscriptionLimitsStore(client);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const lastFocusCheckRef = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    void store.initialize(providerConfigKey);
    const recheck = () => {
      if (document.hidden) return;
      const now = Date.now();
      const hasInstalled = Boolean(store.getSnapshot().installed?.length);
      if (hasInstalled && now - lastFocusCheckRef.current < INSTALLED_FOCUS_RECHECK_MIN_INTERVAL_MS) return;
      lastFocusCheckRef.current = now;
      void store.initialize(providerConfigKey, true);
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [store, providerConfigKey, enabled]);
  return enabled && Boolean(state.installed?.length);
}
