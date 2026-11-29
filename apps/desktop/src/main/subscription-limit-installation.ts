import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDER_CONFIG_CODEX_BINARY_PATH_KEY, PROVIDER_CONFIG_CLAUDE_BINARY_PATH_KEY, PROVIDER_CONFIG_CURSOR_BINARY_PATH_KEY, type ProviderAccountRecord } from "@buildwarden/shared";
import { resolveProviderCliCommandPath } from "./provider-cli-install";
import { isExecutableFile, providerCliCommand } from "./provider-executables";
import { subscriptionTargets } from "./subscription-limit-providers";

/** Local executable discovery only: no authentication, network calls, or CLI processes. */
export function installedSubscriptionTargets(providers: readonly ProviderAccountRecord[], exists = isExecutableFile) {
  return subscriptionTargets(providers, (target) => {
    const key = target.providerType === "codex-cli" ? PROVIDER_CONFIG_CODEX_BINARY_PATH_KEY
      : target.providerType === "claude-code" ? PROVIDER_CONFIG_CLAUDE_BINARY_PATH_KEY : PROVIDER_CONFIG_CURSOR_BINARY_PATH_KEY;
    const configured = target.config[key];
    let binary = providerCliCommand(target.providerType, target.config);
    if (binary === null) return null;
    if (/^~[/\\]/.test(binary)) binary = join(homedir(), binary.slice(2));
    const options = { platform: process.platform, env: process.env, homeDir: homedir(), exists };
    const path = resolveProviderCliCommandPath(binary, options)
      ?? (target.providerType === "cursor-agent" && !configured ? resolveProviderCliCommandPath("cursor-agent", options) : null);
    if (!path) return null;
    return { ...target, config: { ...target.config, [key]: path }, key: target.key };
  });
}
