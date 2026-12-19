import { useEffect, useState } from "react";
import type { IdePathConfig } from "@buildwarden/shared";
import { useBuildWardenClient } from "./buildwarden-client";

/** The editors found on this computer. Looks again whenever `refreshKey` changes while `active` is true. */
export const useDetectedIdePaths = (refreshKey?: unknown, active = true): IdePathConfig => {
  const buildwarden = useBuildWardenClient();
  const enabled = active && buildwarden.capabilities.ideIntegration;
  const [paths, setPaths] = useState<IdePathConfig>({});
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    // Without an answer the editors set by hand still work.
    buildwarden.getDetectedIdePaths()
      .then((found) => { if (current) setPaths(found ?? {}); })
      .catch(() => undefined);
    return () => { current = false; };
  }, [buildwarden, enabled, refreshKey]);
  return paths;
};
