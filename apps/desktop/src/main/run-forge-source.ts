import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseGitRemoteToWebBase, type GitService } from "@buildwarden/git-service";
import type { ProjectPrReviewProvider } from "./pr-review/pr-review-types";

const forgePushBaseUrlCacheByService = new WeakMap<GitService, Map<string, { stamp: string; webBaseUrl: string | null }>>();

const readRepoConfigStamp = async (repoPath: string): Promise<string | null> => {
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
    const cfgStat = await stat(join(gitDir, "config"));
    return `${cfgStat.mtimeMs}:${cfgStat.size}`;
  } catch {
    return null;
  }
};

const normalizeGitConfigKey = (rawKey: string): string => {
  const firstDot = rawKey.indexOf(".");
  const lastDot = rawKey.lastIndexOf(".");
  if (firstDot <= 0) return rawKey.toLowerCase();
  if (firstDot === lastDot) return rawKey.toLowerCase();
  // In Git config, section and variable names are case-insensitive while subsection names are case-sensitive.
  return `${rawKey.slice(0, firstDot).toLowerCase()}.${rawKey.slice(firstDot + 1, lastDot)}.${rawKey.slice(lastDot + 1).toLowerCase()}`;
};

/** Resolve the run branch's publishing remote, independently of the checked-out branch. */
export async function resolveRunForgeSourceRepository(
  gitService: GitService,
  repoPath: string,
  branch: string,
  provider: Pick<ProjectPrReviewProvider, "getSourceRepository">,
): Promise<string | null> {
  const stamp = await readRepoConfigStamp(repoPath);
  const cacheKey = `${repoPath}\0${branch}`;
  let cache = forgePushBaseUrlCacheByService.get(gitService);
  if (stamp && cache) {
    const cached = cache.get(cacheKey);
    if (cached && cached.stamp === stamp) {
      return cached.webBaseUrl ? provider.getSourceRepository(cached.webBaseUrl) : null;
    }
  }
  const git = gitService.createGitClient(repoPath);
  // Read all config keys in one git call instead of 3 sequential getConfig spawns when supported.
  const configValues = new Map<string, string>();
  let listedConfig = false;
  if (typeof git.raw === "function") {
    try {
      const raw = await git.raw(["config", "--list", "--null"]);
      listedConfig = true;
      for (const entry of raw.split("\0")) {
        if (!entry) continue;
        const separator = entry.indexOf("\n");
        const rawKey = separator < 0 ? entry : entry.slice(0, separator);
        if (!rawKey) continue;
        const key = normalizeGitConfigKey(rawKey);
        const value = separator < 0 ? "" : entry.slice(separator + 1).trim();
        // Retain empty/valueless overrides so they clear earlier values and fall through below.
        configValues.set(key, value);
      }
    } catch {
      listedConfig = false;
    }
  }

  let remoteName: string;
  if (listedConfig) {
    remoteName = configValues.get(`branch.${branch}.pushremote`)
      || configValues.get("remote.pushdefault")
      || configValues.get(`branch.${branch}.remote`)
      || "origin";
  } else {
    const config = async (key: string) => (await git.getConfig(key)).value?.trim() || null;
    remoteName = await config(`branch.${branch}.pushRemote`)
      ?? await config("remote.pushDefault")
      ?? await config(`branch.${branch}.remote`)
      ?? "origin";
  }
  if (remoteName === ".") {
    if (stamp) {
      if (!cache) {
        cache = new Map();
        forgePushBaseUrlCacheByService.set(gitService, cache);
      }
      cache.set(cacheKey, { stamp, webBaseUrl: null });
    }
    return null;
  }
  // Let Git resolve the selected remote's push URL so url.<base>.pushInsteadOf rewrites apply.
  const remoteUrl = String((await git.remote(["get-url", "--push", remoteName])) ?? "");
  const remote = parseGitRemoteToWebBase(remoteUrl);
  const webBaseUrl = remote?.webBaseUrl ?? null;
  if (stamp) {
    if (!cache) {
      cache = new Map();
      forgePushBaseUrlCacheByService.set(gitService, cache);
    }
    if (cache.size >= 200) cache.clear();
    cache.set(cacheKey, { stamp, webBaseUrl });
  }
  return webBaseUrl ? provider.getSourceRepository(webBaseUrl) : null;
}
