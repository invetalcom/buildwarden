import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import type { ProviderType } from "@buildwarden/shared";
import { resolveClaudeCodeBinaryPath } from "@buildwarden/provider-claude-code/configuration";
import { resolveCodexCliExecutable } from "@buildwarden/provider-codex-cli/configuration";
import { getCursorAgentBinaryPath } from "@buildwarden/provider-cursor-agent/configuration";
import { resolveProviderCliCommandPath } from "./provider-cli-install";

export const isExecutableFile = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The command a provider's runs start: its configured binary, or the one its harness falls back to. Null without a CLI. */
export const providerCliCommand = (providerType: ProviderType, config: Record<string, unknown>): string | null => {
  switch (providerType) {
    case "codex-cli": return resolveCodexCliExecutable(config).binaryPath;
    case "claude-code": return resolveClaudeCodeBinaryPath(config);
    case "cursor-agent": return getCursorAgentBinaryPath(config);
    default: return null;
  }
};

/** Where the command of a provider's runs is, searched like starting it would: the path itself, or PATH for a bare name. */
export const locateProviderCliCommand = (
  command: string,
  options: { env?: NodeJS.ProcessEnv; exists?: (path: string) => boolean } = {},
): string | null => resolveProviderCliCommandPath(command, {
  platform: process.platform,
  env: options.env ?? process.env,
  homeDir: homedir(),
  exists: options.exists ?? isExecutableFile,
  commonDirs: false,
});
