/**
 * Helpers for the providers' developer logs (one JSONL file per run or chat, written only when
 * dev mode sets a log folder). Pure functions, so every provider package can share them.
 */

/**
 * File name for a dev log. Model IDs such as `openai/gpt-5` or `anthropic/claude:beta` contain
 * path separators and characters Windows forbids, so every part is percent-encoded.
 */
export const devLogFileName = (parts: readonly string[]): string =>
  parts.map((part) => encodeURIComponent(part).replace(/\*/g, "%2A")).join("-") + ".jsonl";

const SECRET_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "api-key",
  "x-api-key",
  "x-goog-api-key",
]);
// Includes gateway keys such as Azure API Management's Ocp-Apim-Subscription-Key.
const SECRET_HEADER_SUFFIX = /(?:^|-)(?:api-?key|subscription-?key|access-token|auth-token|secret|password)$/i;
const SECRET_QUERY_NAMES = new Set(["key", "api-key", "api_key", "apikey", "access_token", "token", "sig"]);

export const DEV_LOG_REDACTED = "[redacted]";

const isSecretHeader = (name: string): boolean => {
  const lower = name.toLowerCase();
  return SECRET_HEADER_NAMES.has(lower) || SECRET_HEADER_SUFFIX.test(lower);
};

/** Replaces credentials (auth, API key and cookie headers) with a marker before they are logged. */
export const redactDevLogHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, isSecretHeader(name) ? DEV_LOG_REDACTED : value]));

/** Replaces credentials passed in a URL's query (for example `?key=` or `?api-key=`). */
export const redactDevLogUrl = (url: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  let changed = false;
  for (const name of [...parsed.searchParams.keys()]) {
    if (SECRET_QUERY_NAMES.has(name.toLowerCase())) {
      parsed.searchParams.set(name, DEV_LOG_REDACTED);
      changed = true;
    }
  }
  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
    changed = true;
  }
  return changed ? parsed.toString() : url;
};
