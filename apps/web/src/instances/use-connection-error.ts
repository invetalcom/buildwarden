import { useEffect, useMemo, useState } from "react";
import type { ConnectedInstance } from "./instance-manager";

/** Report initial failures as they settle; background retries must not resurrect dismissed errors. */
export const useConnectionError = (instances: readonly ConnectedInstance[]) => {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const onlineIdsKey = instances
    .filter((entry) => entry.status === "online")
    .map((entry) => entry.connection.id)
    .join("\n");
  useEffect(() => {
    if (!onlineIdsKey) return;
    const onlineIds = new Set(onlineIdsKey.split("\n"));
    setDismissed((current) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (onlineIds.has(id)) changed = true;
        else next.add(id);
      }
      return changed ? next : current;
    });
  }, [onlineIdsKey]);
  const unavailable = instances.filter((entry) =>
    (entry.status === "offline" || entry.status === "pairing-required") && !dismissed.has(entry.connection.id));
  const lines = unavailable.map(({ connection, status }) =>
    `${connection.name} (${new URL(connection.hostOrigin).host}) — ${status === "offline" ? "Offline" : "Pairing required"}`).join("\n");
  const ids = unavailable.map((entry) => entry.connection.id).join("\n");
  // Stable while the same hosts stay unavailable, so the instance context does not change on every refresh.
  return useMemo(() => lines ? {
    message: "Could not connect to these BuildWarden instances:\n"
      + lines
      + "\nOpen Manage instances to reconnect or pair again. Other connected instances remain available.",
    onDismiss: () => setDismissed((current) => new Set([...current, ...ids.split("\n")])),
  } : undefined, [ids, lines]);
};
