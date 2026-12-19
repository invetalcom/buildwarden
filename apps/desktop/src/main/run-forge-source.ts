import { parseGitRemoteToWebBase, type GitService } from "@buildwarden/git-service";
import type { ProjectPrReviewProvider } from "./pr-review/pr-review-types";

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
  const git = gitService.createGitClient(repoPath);
  // Read all config keys in one git call instead of 3 sequential getConfig spawns when supported.
  const configValues = new Map<string, string>();
  let listedConfig = false;
  if (typeof git.raw === "function") {
    try {
      const raw = await git.raw(["config", "--list", "--null"]);
      listedConfig = true;
      for (const entry of raw.split("\0")) {
        const separator = entry.indexOf("\n");
        if (separator <= 0) continue;
        const key = normalizeGitConfigKey(entry.slice(0, separator));
        const value = entry.slice(separator + 1).trim();
        if (value) configValues.set(key, value);
      }
    } catch {
      listedConfig = false;
    }
  }

  let remoteName: string;
  if (listedConfig) {
    remoteName = configValues.get(`branch.${branch}.pushremote`)
      ?? configValues.get("remote.pushdefault")
      ?? configValues.get(`branch.${branch}.remote`)
      ?? "origin";
  } else {
    const config = async (key: string) => (await git.getConfig(key)).value?.trim() || null;
    remoteName = await config(`branch.${branch}.pushRemote`)
      ?? await config("remote.pushDefault")
      ?? await config(`branch.${branch}.remote`)
      ?? "origin";
  }
  if (remoteName === ".") return null;
  const remoteUrl = (listedConfig
    ? configValues.get(`remote.${remoteName}.pushurl`) ?? configValues.get(`remote.${remoteName}.url`)
    : undefined)
    ?? String((await git.remote(["get-url", "--push", remoteName])) ?? "");
  const remote = parseGitRemoteToWebBase(remoteUrl);
  return remote ? provider.getSourceRepository(remote.webBaseUrl) : null;
}
