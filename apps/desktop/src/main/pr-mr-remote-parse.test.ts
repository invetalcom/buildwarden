import { describe, expect, it } from "vitest";
import { parseGitRemoteToWebBase, parsePrMrBrowserUrl } from "@buildwarden/git-service";

describe("Git remote and PR/MR URL parsing", () => {
  it("normalizes ssh:// GitLab origins (including custom SSH ports) to https web bases", () => {
    expect(parseGitRemoteToWebBase("ssh://git@gitlab.com/team/sub/repo.git")).toEqual({
      provider: "gitlab",
      webBaseUrl: "https://gitlab.com/team/sub/repo",
    });
    expect(parseGitRemoteToWebBase("ssh://git@gitlab.example.com:2222/team/repo.git")).toEqual({
      provider: "gitlab",
      webBaseUrl: "https://gitlab.example.com/team/repo",
    });
    const parsedMr = parsePrMrBrowserUrl("https://gitlab.example.com/team/repo/-/merge_requests/42");
    expect(parsedMr?.expectedWebBase).toBe("https://gitlab.example.com/team/repo");
  });

  it("normalizes GitHub ssh://, SCP-style, and https remotes with trailing slashes", () => {
    expect(parseGitRemoteToWebBase("ssh://git@github.com/org/repo.git/")).toEqual({
      provider: "github",
      webBaseUrl: "https://github.com/org/repo",
    });
    expect(parseGitRemoteToWebBase("git@github.com:org/repo.git")).toEqual({
      provider: "github",
      webBaseUrl: "https://github.com/org/repo",
    });
    expect(parseGitRemoteToWebBase("https://github.com/org/repo/")).toEqual({
      provider: "github",
      webBaseUrl: "https://github.com/org/repo",
    });
  });
});
