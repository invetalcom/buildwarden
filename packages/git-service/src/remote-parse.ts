export interface ParsedGitRemote {
  provider: "github" | "gitlab";
  webBaseUrl: string;
}

const stripGitSuffixAndTrailingSlashes = (value: string): string => {
  let normalized = value;
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.toLowerCase().endsWith(".git")) {
    normalized = normalized.slice(0, -4);
  }
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
};

const normalizeGithubRemoteUrl = (remoteUrl: string): string | null => {
  const trimmed = remoteUrl.trim();

  if (/^https?:\/\/github\.com\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const path = stripGitSuffixAndTrailingSlashes(parsed.pathname);
      return path && path !== "/" ? `https://github.com${path}` : null;
    } catch {
      return null;
    }
  }

  if (/^ssh:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() === "github.com") {
        const path = stripGitSuffixAndTrailingSlashes(parsed.pathname);
        return path && path !== "/" ? `https://github.com${path}` : null;
      }
    } catch {
      return null;
    }
  }

  const sshMatch = /^git@github\.com:(.+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch?.[1]) {
    return `https://github.com/${stripGitSuffixAndTrailingSlashes(sshMatch[1])}`;
  }

  return null;
};

/** Maps a `git remote` URL to a canonical https web base for GitHub or GitLab-style hosts. */
export function parseGitRemoteToWebBase(remoteUrl: string): ParsedGitRemote | null {
  const trimmed = remoteUrl.trim();

  if (!trimmed) {
    return null;
  }

  const githubUrl = normalizeGithubRemoteUrl(trimmed);
  if (githubUrl) {
    return {
      provider: "github",
      webBaseUrl: githubUrl,
    };
  }

  if (/^https?:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const path = stripGitSuffixAndTrailingSlashes(parsed.pathname);
      if (!path || path === "/") {
        return null;
      }

      const isSsh = parsed.protocol.toLowerCase() === "ssh:";
      const scheme = isSsh ? "https:" : parsed.protocol.toLowerCase();
      const authority = isSsh ? parsed.hostname : parsed.host;
      return {
        provider: "gitlab",
        webBaseUrl: `${scheme}//${authority}${path}`,
      };
    } catch {
      return null;
    }
  }

  const sshMatch = /^(?:[^@]+@)?([^:]+):(.+?)(?:\.git)?\/?$/.exec(trimmed);
  if (!sshMatch?.[1] || !sshMatch[2]) {
    return null;
  }

  return {
    provider: "gitlab",
    webBaseUrl: `https://${sshMatch[1]}/${stripGitSuffixAndTrailingSlashes(sshMatch[2])}`,
  };
}
