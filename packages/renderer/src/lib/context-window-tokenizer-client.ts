import type { ContextWindowTextTokenCounts } from "./context-window-estimate";

export type ExactTokenCounter = (prompt: string, history: string) => Promise<ContextWindowTextTokenCounts | null>;

/**
 * Counts exact BPE tokens through the host's single `gpt-tokenizer` (IPC on desktop, RPC on web),
 * avoiding bundling duplicate 2 MB tokenizer dictionaries into the desktop renderer and web builds.
 * Returns `null` when unavailable so callers stay on the local character estimate.
 */
export const requestExactContextWindowTokenCounts = async (
  prompt: string,
  history: string,
  countTokens?: ExactTokenCounter,
): Promise<ContextWindowTextTokenCounts | null> => {
  if (!prompt.trim() && !history.trim()) {
    return { prompt: 0, history: 0 };
  }
  const counter = countTokens ?? (typeof window !== "undefined"
    ? (window as Window & { buildwarden?: { countContextTokens?: ExactTokenCounter } }).buildwarden?.countContextTokens
    : undefined);
  if (!counter) {
    return null;
  }
  try {
    const result = await counter(prompt, history);
    if (
      result
      && typeof result.prompt === "number"
      && typeof result.history === "number"
      && Number.isFinite(result.prompt)
      && Number.isFinite(result.history)
    ) {
      return result;
    }
    return null;
  } catch {
    return null;
  }
};
