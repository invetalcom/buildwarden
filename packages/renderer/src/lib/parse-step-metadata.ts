const EMPTY_METADATA: Record<string, unknown> = Object.freeze({});
const METADATA_CACHE_LIMIT = 4_000;
const parsedMetadataCache = new Map<string, Record<string, unknown>>();

/**
 * Parses a step's `metadataJson` string with a bounded LRU cache so repeated timeline, plan,
 * subagent, and chat passes do not re-run `JSON.parse` on unchanged historical steps.
 */
export const parseStepMetadataJson = (value: string | null | undefined): Record<string, unknown> => {
  if (!value || value === "{}") {
    return EMPTY_METADATA;
  }
  const cached = parsedMetadataCache.get(value);
  if (cached !== undefined) {
    return cached;
  }
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(value);
    parsed = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : EMPTY_METADATA;
  } catch {
    parsed = EMPTY_METADATA;
  }
  if (parsedMetadataCache.size >= METADATA_CACHE_LIMIT) {
    const oldestKey = parsedMetadataCache.keys().next().value;
    if (oldestKey !== undefined) parsedMetadataCache.delete(oldestKey);
  }
  parsedMetadataCache.set(value, parsed);
  return parsed;
};
