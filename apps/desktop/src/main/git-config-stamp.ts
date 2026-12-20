import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const GIT_CONFIG_CACHE_TTL_MS = 30_000;

const INCLUDE_SECTION_PATTERN = /^\s*\[include(?:if\b[^\]\r\n]*)?\]/im;

const statAndCheckConfigFile = async (filePath: string): Promise<string | null> => {
  try {
    const info = await stat(filePath);
    const content = await readFile(filePath, "utf8");
    if (INCLUDE_SECTION_PATTERN.test(content)) return null;
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return null;
  }
};

/**
 * Returns a composite cache stamp for a repository's effective Git config (repo config +
 * user/global config), or `null` when `[include]`/`[includeIf]` or env overrides are active
 * so callers fall back to querying Git directly.
 */
export const readGitConfigCacheStamp = async (repoPath: string): Promise<string | null> => {
  if (process.env.GIT_CONFIG_PARAMETERS || process.env.GIT_CONFIG_COUNT) {
    return null;
  }
  try {
    const dotGit = join(repoPath, ".git");
    const dotGitStat = await stat(dotGit);
    let gitDir = dotGit;
    if (dotGitStat.isFile()) {
      const pointer = await readFile(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(pointer);
      if (!match?.[1]) return null;
      gitDir = resolve(repoPath, match[1].trim());
      try {
        const commondir = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
        if (commondir) gitDir = resolve(gitDir, commondir);
      } catch {
        // Standalone gitdir.
      }
    }
    const configPaths = [join(gitDir, "config")];
    if (process.env.GIT_CONFIG_GLOBAL) {
      configPaths.push(process.env.GIT_CONFIG_GLOBAL);
    } else {
      const home = homedir();
      configPaths.push(join(home, ".gitconfig"));
      const xdg = process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
      configPaths.push(join(xdg, "git", "config"));
    }
    if (process.env.GIT_CONFIG_SYSTEM) {
      configPaths.push(process.env.GIT_CONFIG_SYSTEM);
    }
    const stamps = await Promise.all(configPaths.map((filePath) => statAndCheckConfigFile(filePath)));
    if (stamps[0] === "missing" || stamps.some((stamp) => stamp === null)) {
      return null;
    }
    return stamps.join("|");
  } catch {
    return null;
  }
};
