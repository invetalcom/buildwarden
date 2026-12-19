import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ProjectRecord } from "@buildwarden/shared";
import { parseGitRemoteToWebBase } from "@buildwarden/git-service";
import type { GitService } from "@buildwarden/git-service";
import type { ProjectPrReviewRemoteContext } from "./pr-review-types";

const remoteContextCacheByService = new WeakMap<GitService, Map<string, { stamp: string; context: ProjectPrReviewRemoteContext }>>();

const readGitConfigStamp = async (repoPath: string): Promise<string | null> => {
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

const trimSlashes = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "/") {
    start += 1;
  }
  while (end > start && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(start, end);
};

const normalizeProjectPath = (pathName: string): string => {
  const trimmed = trimSlashes(pathName);
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
};

export const resolveProjectPrReviewRemoteContext = async (
  project: ProjectRecord,
  gitService: GitService,
): Promise<ProjectPrReviewRemoteContext> => {
  const stamp = await readGitConfigStamp(project.repoPath);
  let cache = remoteContextCacheByService.get(gitService);
  if (stamp && cache) {
    const cached = cache.get(project.repoPath);
    if (cached && cached.stamp === stamp) {
      return cached.context;
    }
  }
  const git = gitService.createGitClient(project.repoPath);
  const remoteOutput = await git.remote(["get-url", "origin"]);
  const remote = parseGitRemoteToWebBase(String(remoteOutput ?? ""));
  if (!remote) {
    throw new Error('Could not interpret "origin" as a GitHub or GitLab remote URL.');
  }

  const remoteUrl = new URL(remote.webBaseUrl);
  const repoLabel = normalizeProjectPath(remoteUrl.pathname);
  if (!repoLabel) {
    throw new Error('Could not resolve the repository path from "origin".');
  }

  const context: ProjectPrReviewRemoteContext =
    remote.provider === "github"
      ? (() => {
          const [owner, repo, ...rest] = repoLabel.split("/");
          if (!owner || !repo || rest.length > 0) {
            throw new Error("GitHub repositories must look like github.com/owner/repo.");
          }
          return {
            provider: "github",
            webBaseUrl: remote.webBaseUrl,
            repoLabel,
            apiBaseUrl: "https://api.github.com",
            github: { owner, repo },
          };
        })()
      : {
          provider: "gitlab",
          webBaseUrl: remote.webBaseUrl,
          repoLabel,
          apiBaseUrl: `${remoteUrl.origin}/api/v4`,
          gitlab: {
            projectPath: repoLabel,
            encodedProjectPath: encodeURIComponent(repoLabel),
          },
        };

  if (stamp) {
    if (!cache) {
      cache = new Map();
      remoteContextCacheByService.set(gitService, cache);
    }
    cache.set(project.repoPath, { stamp, context });
  }
  return context;
};
