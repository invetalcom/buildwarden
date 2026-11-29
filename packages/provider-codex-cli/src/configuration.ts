import { PROVIDER_CONFIG_CODEX_BINARY_PATH_KEY, PROVIDER_CONFIG_CODEX_HOME_PATH_KEY } from "@buildwarden/shared";

/** Lightweight executable configuration; importing it does not load the harness. */
export const resolveCodexCliExecutable = (config: Record<string, unknown> | undefined): { binaryPath: string; homePath?: string } => {
  const binary = config?.[PROVIDER_CONFIG_CODEX_BINARY_PATH_KEY];
  const home = config?.[PROVIDER_CONFIG_CODEX_HOME_PATH_KEY];
  const binaryPath = typeof binary === "string" && binary.trim() ? binary.trim() : "codex";
  const homePath = typeof home === "string" && home.trim() ? home.trim() : undefined;
  return { binaryPath, ...(homePath ? { homePath } : {}) };
};

export interface CodexProcessLaunch {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/**
 * How to start the Codex CLI. On Windows, npm installs it as a `.cmd` shim, which Node cannot start
 * without a shell, and a bare name or a path without an extension may resolve to one. Node's
 * `shell: true` joins the command line unquoted, so a path with a space (a user folder such as
 * `C:\Users\Jane Doe`) broke. Such commands run through `cmd /d /c call` with every part quoted
 * instead; an `.exe` starts directly.
 */
export const resolveCodexProcessLaunch = (
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comSpec: string = process.env.ComSpec || "cmd.exe",
): CodexProcessLaunch => {
  if (platform !== "win32" || /\.(?:exe|com)$/i.test(command)) {
    return { command, args: [...args], windowsVerbatimArguments: false };
  }
  const quote = (value: string): string => {
    // Inside quotes cmd still expands %VAR% and !VAR!, and a quote would end the string.
    if (/[\r\n"%!]/.test(value)) {
      throw new Error(`The Codex CLI command cannot contain quotes, %, ! or line breaks on Windows: ${value}`);
    }
    return `"${value}"`;
  };
  return {
    command: comSpec,
    args: ["/d", "/c", ["call", quote(command), ...args.map(quote)].join(" ")],
    windowsVerbatimArguments: true,
  };
};
