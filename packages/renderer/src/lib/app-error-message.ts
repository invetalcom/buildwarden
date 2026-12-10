import { stripRemoteMethodError } from "@buildwarden/shared";

/**
 * Error text for the UI, without Electron's "Error invoking remote method '…':" wrapper. The preload
 * bridge removes it already; this also covers errors that did not pass through it.
 * Falls back when nothing readable is left, so callers never show or store an empty message.
 */
export const formatAppErrorMessage = (error: unknown, fallback: string): string => {
  const message = error instanceof Error ? error.message : fallback;
  const text = stripRemoteMethodError(message);
  return text.trim() ? text : fallback;
};
