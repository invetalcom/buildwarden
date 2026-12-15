import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { devLogFileName } from "@buildwarden/shared";

type DevLoggerInput = {
  logDirPath?: string;
  runId: string;
  providerType: string;
  modelId: string;
  sessionType: "run" | "chat";
};

const toJsonLine = (event: string, data: unknown) =>
  JSON.stringify({
    ts: new Date().toISOString(),
    event,
    data,
  }) + "\n";

export const createDevLogger = ({ logDirPath, runId, providerType, modelId, sessionType }: DevLoggerInput) => {
  const enabled = Boolean(logDirPath?.trim());
  let filePath = enabled ? join(logDirPath!.trim(), devLogFileName([sessionType, runId, providerType, modelId])) : "";

  if (enabled) {
    try {
      mkdirSync(logDirPath!.trim(), { recursive: true });
    } catch {
      // An unavailable diagnostics folder must not stop the turn.
      filePath = "";
    }
  }

  return {
    enabled,
    log: (event: string, data: unknown) => {
      if (!filePath) {
        return;
      }
      try {
        appendFileSync(filePath, toJsonLine(event, data), "utf8");
      } catch {
        // Diagnostic logging must not interrupt a turn.
      }
    },
  };
};
