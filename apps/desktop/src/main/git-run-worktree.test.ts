import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { simpleGit } from "simple-git";
import { GitService, isSameWorktreePath } from "@buildwarden/git-service";

const temporaryDirectories: string[] = [];

const createRepository = async (): Promise<{ root: string; repoPath: string; git: ReturnType<typeof simpleGit> }> => {
  const root = await mkdtemp(join(tmpdir(), "buildwarden-run-worktree-"));
  temporaryDirectories.push(root);
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  const git = simpleGit(repoPath);
  await git.init();
  await git.addConfig("user.name", "BuildWarden Test");
  await git.addConfig("user.email", "buildwarden@example.test");
  await writeFile(join(repoPath, "tracked.txt"), "base\n", "utf8");
  await git.add(["tracked.txt"]);
  await git.commit("Base commit");
  await git.branch(["-M", "main"]);
  return { root, repoPath, git };
};

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("isWorktreeOnBranch", () => {
  it("compares the name of a checked out branch", async () => {
    const { repoPath } = await createRepository();
    const service = new GitService();
    await expect(service.isWorktreeOnBranch(repoPath, "main")).resolves.toBe(true);
    await expect(service.isWorktreeOnBranch(repoPath, "other")).resolves.toBe(false);
  });

  it("accepts a released worktree only while it still matches its branch", async () => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    await service.releaseWorktreeBranch(repoPath, "main");
    await expect(service.isWorktreeOnBranch(repoPath, "main")).resolves.toBe(true);

    await git.checkout("main");
    await writeFile(join(repoPath, "later.txt"), "later\n", "utf8");
    await git.add(["later.txt"]);
    await git.checkout(["--detach"]);
    await git.commit("Commit made while detached");
    await expect(service.isWorktreeOnBranch(repoPath, "main")).resolves.toBe(false);
  });

  it("does not accept a detached worktree whose branch is gone", async () => {
    const { repoPath } = await createRepository();
    await expect(new GitService().isWorktreeOnBranch(repoPath, "missing")).resolves.toBe(false);
    execFileSync("git", ["checkout", "-q", "--detach"], { cwd: repoPath, stdio: "pipe" });
    await expect(new GitService().isWorktreeOnBranch(repoPath, "missing")).resolves.toBe(false);
  });
});

describe("findCommitAtTime", () => {
  const minutesFromNow = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();
  const commitAt = (repoPath: string, date: string, args: string[]) => {
    execFileSync("git", args, { cwd: repoPath, stdio: "pipe", env: { ...process.env, GIT_COMMITTER_DATE: date } });
  };
  const commitFileAt = async (repoPath: string, name: string, date: string) => {
    await writeFile(join(repoPath, name), "work\n", "utf8");
    commitAt(repoPath, date, ["add", name]);
    commitAt(repoPath, date, ["commit", "-q", "-m", name]);
  };

  it("finds where a run started, so every later commit is compared", async () => {
    const { repoPath, git } = await createRepository();
    const start = (await git.revparse(["HEAD"])).trim();
    await commitFileAt(repoPath, "first-turn.txt", minutesFromNow(2));
    await commitFileAt(repoPath, "second-turn.txt", minutesFromNow(3));

    const service = new GitService();
    const found = await service.findCommitAtTime(repoPath, minutesFromNow(1));
    expect(found).toBe(start);
    const diff = await service.getCommittedDiffSince(repoPath, start);
    expect(diff).toContain("first-turn.txt");
    expect(diff).toContain("second-turn.txt");
  });

  it("ignores commits that only joined the branch later through a merge", async () => {
    const { repoPath, git } = await createRepository();
    const start = (await git.revparse(["HEAD"])).trim();
    await git.checkoutLocalBranch("side");
    await commitFileAt(repoPath, "side.txt", minutesFromNow(1));
    await git.checkout("main");
    await commitFileAt(repoPath, "work.txt", minutesFromNow(3));
    commitAt(repoPath, minutesFromNow(4), ["merge", "-q", "--no-ff", "-m", "Merge side", "side"]);

    await expect(new GitService().findCommitAtTime(repoPath, minutesFromNow(2))).resolves.toBe(start);
  });

  it("reports when no commit is that old", async () => {
    const { repoPath } = await createRepository();
    await expect(new GitService().findCommitAtTime(repoPath, "2000-01-01T00:00:00.000Z")).resolves.toBeNull();
  });

  it("reports a repository without commits as having no start", async () => {
    const root = await mkdtemp(join(tmpdir(), "buildwarden-run-worktree-"));
    temporaryDirectories.push(root);
    await simpleGit(root).init();
    await expect(new GitService().findCommitAtTime(root, minutesFromNow(0))).resolves.toBeNull();
  });
});

describe("getCommittedDiffSince", () => {
  it("is not confused by a file named like a revision", async () => {
    const { repoPath, git } = await createRepository();
    const baseline = (await git.revparse(["HEAD"])).trim();
    await writeFile(join(repoPath, "HEAD"), "not a revision\n", "utf8");
    await git.add(["HEAD"]);
    await git.commit("Add a confusing file");

    await expect(new GitService().getCommittedDiffSince(repoPath, baseline)).resolves.toContain("not a revision");
  });

  it("covers every commit since the baseline, even when the latest turn changed nothing", async () => {
    const { repoPath, git } = await createRepository();
    const baseline = (await git.revparse(["HEAD"])).trim();
    await writeFile(join(repoPath, "first.txt"), "first\n", "utf8");
    await git.add(["first.txt"]);
    await git.commit("First turn");
    await writeFile(join(repoPath, "second.txt"), "second\n", "utf8");
    await git.add(["second.txt"]);
    await git.commit("Second turn");
    const latestPrompt = (await git.revparse(["HEAD"])).trim();

    const service = new GitService();
    const diff = await service.getCommittedDiffSince(repoPath, baseline);
    expect(diff).toContain("first.txt");
    expect(diff).toContain("second.txt");
    expect(await service.getCommittedDiffSince(repoPath, latestPrompt)).toBe("");
  });

  it("leaves out upstream commits a run started on top of when given its start commit", async () => {
    const { repoPath, git } = await createRepository();
    await git.checkout(["-b", "run"]);
    await writeFile(join(repoPath, "upstream.txt"), "upstream\n", "utf8");
    await git.add(["upstream.txt"]);
    await git.commit("Upstream commit the local base never received");
    const start = (await git.revparse(["HEAD"])).trim();
    await writeFile(join(repoPath, "work.txt"), "work\n", "utf8");
    await git.add(["work.txt"]);
    await git.commit("Run commit");

    const service = new GitService();
    expect(await service.getCommittedDiffSince(repoPath, "main")).toContain("upstream.txt");
    const diff = await service.getCommittedDiffSince(repoPath, start);
    expect(diff).toContain("work.txt");
    expect(diff).not.toContain("upstream.txt");
  });

  it("compares with the remote when the base branch has no local copy", async () => {
    const { repoPath, git } = await createRepository();
    await git.addRemote("origin", "https://example.test/repo.git");
    await git.raw(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    await git.checkout(["-b", "run"]);
    await git.deleteLocalBranch("main", true);
    await writeFile(join(repoPath, "work.txt"), "work\n", "utf8");
    await git.add(["work.txt"]);
    await git.commit("Run commit");

    await expect(new GitService().getCommittedDiffSince(repoPath, "main")).resolves.toContain("work.txt");
  });

  it("fails rather than reporting no commits when the base cannot be compared", async () => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    await expect(service.getCommittedDiffSince(repoPath, "missing-base")).rejects.toThrow();

    await git.checkout(["--orphan", "unrelated"]);
    await git.commit("Unrelated history");
    await expect(service.getCommittedDiffSince(repoPath, "main")).rejects.toThrow("shares no history");
  });
});

describe("isSameWorktreePath", () => {
  it("matches Git's forward-slash worktree paths against platform paths", () => {
    const platformPath = join(tmpdir(), "buildwarden-worktree");
    expect(isSameWorktreePath(platformPath.replace(/\\/g, "/"), platformPath)).toBe(true);
    expect(isSameWorktreePath(`${platformPath}/`, platformPath)).toBe(true);
    expect(isSameWorktreePath(join(tmpdir(), "other"), platformPath)).toBe(false);
  });
});

describe("GitService worktree removal guard", () => {
  it("never removes the project repository or a folder that contains it", async () => {
    const { root, repoPath } = await createRepository();
    const service = new GitService();

    await expect(service.removeWorktree(repoPath, repoPath)).rejects.toThrow("Refusing to remove");
    await expect(service.removeWorktree(repoPath, root)).rejects.toThrow("Refusing to remove");
    expect(await readFile(join(repoPath, "tracked.txt"), "utf8")).toBe("base\n");
  });

  it("refuses an unregistered folder outside BuildWarden's worktree roots", async () => {
    const { root, repoPath } = await createRepository();
    const unrelated = join(root, "unrelated");
    await mkdir(unrelated);
    await writeFile(join(unrelated, "keep.txt"), "keep\n", "utf8");

    await expect(new GitService().removeWorktree(repoPath, unrelated)).rejects.toThrow("Refusing to remove");
    expect(await readFile(join(unrelated, "keep.txt"), "utf8")).toBe("keep\n");
  });

  it.runIf(process.platform !== "win32")("does not read backslashes in a POSIX folder name as separators", async () => {
    const { root, repoPath } = await createRepository();
    // One folder whose name merely contains the managed folder name between backslashes.
    const lookalike = join(root, "data\\.buildwarden-worktrees\\run");
    await mkdir(lookalike);
    await writeFile(join(lookalike, "keep.txt"), "keep\n", "utf8");

    await expect(new GitService().removeWorktree(repoPath, lookalike)).rejects.toThrow("Refusing to remove");
    expect(await readFile(join(lookalike, "keep.txt"), "utf8")).toBe("keep\n");
  });

  it("still removes a leftover folder below the worktree root and a registered worktree elsewhere", async () => {
    const { root, repoPath, git } = await createRepository();
    const service = new GitService();
    const leftover = join(root, ".buildwarden-worktrees", "repo", "project-run-1");
    await mkdir(leftover, { recursive: true });
    await service.removeWorktree(repoPath, leftover);
    expect(existsSync(leftover)).toBe(false);

    const elsewhere = join(root, "elsewhere");
    await git.raw(["worktree", "add", "-b", "feature", elsewhere]);
    await service.removeWorktree(repoPath, elsewhere, "feature");
    expect(existsSync(elsewhere)).toBe(false);
    expect(await service.hasLocalBranch(repoPath, "feature")).toBe(false);
  });
});

describe("GitService run worktree lifecycle", () => {
  it("recognizes and fully removes a created run worktree without touching shared dependencies", async () => {
    const { root, repoPath } = await createRepository();
    await mkdir(join(repoPath, "node_modules"));
    await writeFile(join(repoPath, "node_modules", "shared.txt"), "keep\n", "utf8");
    const service = new GitService();

    const workspace = await service.createWorktreeForRun(repoPath, "Project", "run-1", "main", join(root, "worktrees"));

    expect(await service.isWorktreeRegistered(repoPath, workspace.worktreePath)).toBe(true);
    expect(existsSync(join(workspace.worktreePath, "node_modules", "shared.txt"))).toBe(true);

    await service.removeWorktree(repoPath, workspace.worktreePath, workspace.branchName);

    expect(await service.isWorktreeRegistered(repoPath, workspace.worktreePath)).toBe(false);
    expect(existsSync(workspace.worktreePath)).toBe(false);
    expect(await service.hasLocalBranch(repoPath, workspace.branchName)).toBe(false);
    expect(await readFile(join(repoPath, "node_modules", "shared.txt"), "utf8")).toBe("keep\n");
  });

  it("checks out in parallel unless the user chose a worker count", async () => {
    const { repoPath, root } = await createRepository();
    // Git reads the user's settings from here, so the developer's own ones do not count.
    const home = join(root, "home");
    await mkdir(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    const setConfig = (...args: string[]) => execFileSync("git", ["config", ...args], { cwd: repoPath, stdio: "pipe" });
    const reportPath = join(root, "workers.txt");
    const hooksPath = join(root, "hooks");
    await mkdir(hooksPath);
    // The hook inherits the settings of the Git command that runs it.
    await writeFile(
      join(hooksPath, "post-checkout"),
      `#!/bin/sh\ngit config --get checkout.workers > "${reportPath.replaceAll("\\", "/")}"\n`,
      { mode: 0o755 },
    );
    setConfig("core.hooksPath", hooksPath.replaceAll("\\", "/"));
    const workersOfNewWorktree = async (runId: string) => {
      await new GitService().createWorktreeForRun(repoPath, "Project", runId, "main", join(root, "worktrees"));
      return Number((await readFile(reportPath, "utf8")).trim());
    };

    const defaultWorkers = await workersOfNewWorktree("run-default");
    expect(defaultWorkers).toBeGreaterThanOrEqual(1);
    expect(defaultWorkers).toBeLessThanOrEqual(4);

    setConfig("--global", "checkout.workers", "8");
    expect(await workersOfNewWorktree("run-global")).toBe(8);

    setConfig("checkout.workers", "7");
    expect(await workersOfNewWorktree("run-repository")).toBe(7);
  });

  it("removes the worktree and branch again when worktree creation fails", async () => {
    const { root, repoPath } = await createRepository();
    const hookPath = join(repoPath, ".git", "hooks", "post-checkout");
    await writeFile(hookPath, "#!/bin/sh\nexit 1\n", { encoding: "utf8", mode: 0o755 });
    const service = new GitService();

    await expect(service.createWorktreeForRun(repoPath, "Project", "run-1", "main", join(root, "worktrees"))).rejects.toThrow();

    expect(await service.listWorktrees(repoPath)).toHaveLength(1);
    expect(await service.hasLocalBranch(repoPath, "project-run-1")).toBe(false);
    expect(existsSync(join(root, "worktrees", ".buildwarden-worktrees", "repo", "project-run-1"))).toBe(false);
  });

  it("names the branch and its folder after what the run is about", () => {
    const plan = (label?: string) => new GitService().planRunWorktree("/repo", "Kanban", "3f2a1b9c-0000-4000-8000-000000000000", "/worktrees", label);
    expect(plan("# Fix the login form: it rejects valid passwords every now and then").branchName).toBe("fix-the-login-form-it-rejects-valid-3f2a1b9c");
    expect(plan("\n\nÜbersicht für Läufe\nDetails").branchName).toBe("ubersicht-fur-laufe-3f2a1b9c");
    expect(basename(plan("Fix login").worktreePath)).toBe(plan("Fix login").branchName);
    for (const label of [undefined, "", "修复登录"]) expect(plan(label).branchName).toBe("kanban-3f2a1b9c-0000-4000-8000-000000000000");
    // Neither the project name nor the prompt has a letter a branch name can keep.
    expect(new GitService().planRunWorktree("/repo", "看板", "3f2a1b9c-0000-4000-8000-000000000000", "/worktrees", "修复登录").branchName)
      .toBe("run-3f2a1b9c-0000-4000-8000-000000000000");
  });

  it("reuses its own worktree but never a leftover folder at the worktree path", async () => {
    const { root, repoPath } = await createRepository();
    const service = new GitService();
    const worktreeRoot = join(root, "worktrees");
    const workspace = await service.createWorktreeForRun(repoPath, "Project", "run-1", "main", worktreeRoot);

    await expect(service.createWorktreeForRun(repoPath, "Project", "run-1", "main", worktreeRoot)).resolves.toEqual(workspace);

    const leftoverPath = join(worktreeRoot, ".buildwarden-worktrees", "repo", "project-run-2");
    await mkdir(leftoverPath, { recursive: true });
    await writeFile(join(leftoverPath, "stale.txt"), "stale\n", "utf8");

    await expect(service.createWorktreeForRun(repoPath, "Project", "run-2", "main", worktreeRoot)).rejects.toThrow("already exists");
    expect(await readFile(join(leftoverPath, "stale.txt"), "utf8")).toBe("stale\n");
  });

  it("never commits the shared dependency link of a run worktree", async () => {
    const { root, repoPath } = await createRepository();
    await mkdir(join(repoPath, "node_modules"));
    await writeFile(join(repoPath, "node_modules", "shared.txt"), "keep\n", "utf8");
    const service = new GitService();
    const workspace = await service.createWorktreeForRun(repoPath, "Project", "run-1", "main", join(root, "worktrees"));
    const worktreeGit = simpleGit(workspace.worktreePath);

    await expect(service.commitAllChanges(workspace.worktreePath, "Only the link")).rejects.toThrow("no changes to commit");

    await writeFile(join(workspace.worktreePath, "tracked.txt"), "changed\n", "utf8");
    await service.commitAllChanges(workspace.worktreePath, "Change tracked file");

    const committedPaths = (await worktreeGit.raw(["show", "--name-only", "--format=", "HEAD"])).trim().split(/\r?\n/);
    expect(committedPaths).toEqual(["tracked.txt"]);
  });

  it("runs remote operations with a non-interactive environment despite guarded ambient variables", async () => {
    const { root, repoPath, git } = await createRepository();
    const remotePath = join(root, "remote.git");
    await simpleGit(root).raw(["init", "--bare", remotePath]);
    await git.addRemote("origin", remotePath);
    const service = new GitService();
    const ambientKeys = ["GIT_EDITOR", "EDITOR", "GIT_TERMINAL_PROMPT"] as const;
    const previous = Object.fromEntries(ambientKeys.map((key) => [key, process.env[key]]));
    process.env.GIT_EDITOR = "unused-editor";
    process.env.EDITOR = "unused-editor";
    process.env.GIT_TERMINAL_PROMPT = "1";
    try {
      await git.branch(["remote-only"]);
      await service.publishBranch(repoPath, "remote-only");
      await git.deleteLocalBranch("remote-only", true);
      await service.publishBranch(repoPath, "main");
      await service.fetchProjectBranches(repoPath);
      await expect(service.createPublishBranchFromHead(repoPath, "remote-only")).rejects.toThrow("already exists on origin");
      await expect(service.createPublishBranchFromHead(repoPath, "main-copy")).resolves.toBeUndefined();

      await git.branch(["team/feature"]);
      await service.publishBranch(repoPath, "team/feature");
      await git.deleteLocalBranch("team/feature", true);
      await expect(service.assertPublishBranchAvailable(repoPath, "feature")).resolves.toBe("feature");
      await expect(service.assertPublishBranchAvailable(repoPath, "bad name")).rejects.toThrow("is not a valid Git branch name");
    } finally {
      for (const key of ambientKeys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }

    expect(await service.hasRemoteBranch(repoPath, "main")).toBe(true);
  });
});

describe("GitService maintenance details", () => {
  it("detects the base branch from origin and cleans up a configured worktree root", async () => {
    const { root, repoPath, git } = await createRepository();
    await git.branch(["-m", "main", "master"]);
    const remotePath = join(root, "remote.git");
    await simpleGit(root).raw(["init", "--bare", remotePath]);
    await git.addRemote("origin", remotePath);
    await git.push(["origin", "master"]);
    await git.checkout(["-b", "main"]);
    const service = new GitService();

    // origin has only master, so the local main must not win.
    expect((await service.validateProject(repoPath)).baseBranch).toBe("master");
    expect(await service.hasLocalBranch(repoPath, "master")).toBe(true);
    expect(await service.hasLocalBranch(repoPath, "missing")).toBe(false);

    const configuredRoot = join(root, "custom-root");
    const workspace = await service.createWorktreeForRun(repoPath, "Project", "run-1", "master", configuredRoot);
    expect(await service.listWorktrees(repoPath)).toEqual(
      expect.arrayContaining([expect.objectContaining({ branchName: workspace.branchName, isLocked: false })]),
    );
    await service.removeWorktree(repoPath, workspace.worktreePath, workspace.branchName, configuredRoot);

    expect(existsSync(join(configuredRoot, ".buildwarden-worktrees"))).toBe(false);
  });
});

describe.runIf(process.platform === "win32")("GitService long path configuration", () => {
  it("leaves the user's repository config alone except for unset values on worktree creation", async () => {
    const { root, repoPath, git } = await createRepository();
    const service = new GitService();
    const readLongPaths = async () => (await git.raw(["config", "--local", "--get", "core.longpaths"])).trim();

    await service.checkoutProjectBranch(repoPath, "main");
    expect(await readLongPaths()).toBe("");

    await git.addConfig("core.longpaths", "false");
    await service.createWorktreeForRun(repoPath, "Project", "run-1", "main", join(root, "worktrees"));
    expect(await readLongPaths()).toBe("false");
  });
});

describe("GitService read-only status", () => {
  it("does not rewrite the index while checking for changes", async () => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    const indexPath = join(repoPath, ".git", "index");
    const touchTrackedFile = async (seconds: number) => {
      const time = new Date(Date.now() + seconds * 1000);
      await utimes(join(repoPath, "tracked.txt"), time, time);
    };

    await touchTrackedFile(60);
    const indexBefore = (await stat(indexPath)).mtimeMs;
    expect(await service.hasChanges(repoPath)).toBe(false);
    expect((await stat(indexPath)).mtimeMs).toBe(indexBefore);
    await service.getDiffSummary(repoPath);
    expect((await stat(indexPath)).mtimeMs).toBe(indexBefore);

    await expect(service.getDiff(repoPath)).resolves.toBe("");
    expect((await stat(indexPath)).mtimeMs).toBe(indexBefore);

    // A plain status refreshes the changed stat data and saves the index, which needs index.lock.
    await touchTrackedFile(120);
    await git.status();
    expect((await stat(indexPath)).mtimeMs).not.toBe(indexBefore);
  });
});

describe("GitService workspace change transfer", () => {
  it("never overwrites changes the target checkout made itself", async () => {
    const { root, repoPath } = await createRepository();
    const service = new GitService();
    const workspace = await service.createWorktreeForRun(repoPath, "Project", "run-1", "main", join(root, "worktrees"));
    await writeFile(join(workspace.worktreePath, "tracked.txt"), "from run\n", "utf8");
    await writeFile(join(repoPath, "tracked.txt"), "user edit\n", "utf8");

    await expect(service.cloneWorkspaceChanges(workspace.worktreePath, repoPath, { protectTargetChanges: true })).rejects.toThrow(
      "were not overwritten",
    );
    expect(await readFile(join(repoPath, "tracked.txt"), "utf8")).toBe("user edit\n");
  });

  it("removes the old side of a rename when copying changes", async () => {
    const { root, repoPath } = await createRepository();
    const service = new GitService();
    const source = await service.createWorktreeForRun(repoPath, "Project", "run-1", "main", join(root, "worktrees"));
    const target = await service.createWorktreeForRun(repoPath, "Project", "run-2", "main", join(root, "worktrees"));
    await simpleGit(source.worktreePath).mv("tracked.txt", "renamed.txt");
    // An untracked file at the rename target makes the patch fail, so the copy fallback runs.
    await writeFile(join(target.worktreePath, "renamed.txt"), "stale\n", "utf8");

    await service.cloneWorkspaceChanges(source.worktreePath, target.worktreePath);

    expect(existsSync(join(target.worktreePath, "tracked.txt"))).toBe(false);
    expect((await readFile(join(target.worktreePath, "renamed.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe("base\n");
  });
});

describe("GitService project validation", () => {
  it("reports the repository root and only flags real linked worktrees", async () => {
    const { root, repoPath } = await createRepository();
    const service = new GitService();
    const subfolder = join(repoPath, "packages", "app");
    await mkdir(subfolder, { recursive: true });
    const workspace = await service.createWorktreeForRun(repoPath, "Project", "run-1", "main", join(root, "worktrees"));

    const rootValidation = await service.validateProject(repoPath);
    const subfolderValidation = await service.validateProject(subfolder);
    const worktreeValidation = await service.validateProject(workspace.worktreePath);

    expect(isSameWorktreePath(rootValidation.repoRoot, repoPath)).toBe(true);
    expect(rootValidation.isWorktree).toBe(false);
    expect(isSameWorktreePath(subfolderValidation.repoRoot, repoPath)).toBe(true);
    expect(subfolderValidation.isWorktree).toBe(false);
    expect(isSameWorktreePath(worktreeValidation.repoRoot, workspace.worktreePath)).toBe(true);
    expect(worktreeValidation.isWorktree).toBe(true);
  });
});

describe("GitService diffs without commits", () => {
  it("summarizes staged files before the first commit", async () => {
    const root = await mkdtemp(join(tmpdir(), "buildwarden-unborn-"));
    temporaryDirectories.push(root);
    const git = simpleGit(root);
    await git.init();
    await writeFile(join(root, "first.txt"), "one\ntwo\n", "utf8");
    await git.add(["first.txt"]);

    const summary = await new GitService().getDiffSummary(root);

    expect(summary.files).toEqual([{ path: "first.txt", additions: 2, deletions: 0 }]);
  });
});

describe("GitService remote resolution", () => {
  it("pushes to the configured push remote instead of origin", async () => {
    const { root, repoPath, git } = await createRepository();
    for (const name of ["origin", "fork"]) {
      await simpleGit(root).raw(["init", "--bare", join(root, `${name}.git`)]);
      await git.addRemote(name, join(root, `${name}.git`));
    }
    await git.addConfig("remote.pushDefault", "fork");
    const service = new GitService();

    expect(await service.getDefaultRemote(repoPath)).toBe("origin");
    expect(await service.getPushRemote(repoPath, "main")).toBe("fork");
    await expect(service.publishBranch(repoPath, "main")).resolves.toEqual({ branchName: "main", remoteName: "fork" });
    expect(await service.hasRemoteBranch(repoPath, "main", "fork")).toBe(true);
    expect(await service.hasRemoteBranch(repoPath, "main")).toBe(false);
  });

  it("uses the only remote when it is not named origin", async () => {
    const { root, repoPath, git } = await createRepository();
    await simpleGit(root).raw(["init", "--bare", join(root, "upstream.git")]);
    await git.addRemote("upstream", join(root, "upstream.git"));
    const service = new GitService();

    await service.pushProjectBranch(repoPath, "main");

    expect(await service.getDefaultRemote(repoPath)).toBe("upstream");
    expect(await service.hasRemoteBranch(repoPath, "main")).toBe(true);
    expect(await service.listTargetBranches(repoPath)).toEqual(["main"]);
  });
});

describe("GitService fresh base start points", () => {
  it("starts from origin only when the local base is behind it", async () => {
    const { root, repoPath, git } = await createRepository();
    const remotePath = join(root, "remote.git");
    await simpleGit(root).raw(["init", "--bare", remotePath]);
    await git.addRemote("origin", remotePath);
    await git.push(["-u", "origin", "main"]);
    const otherClonePath = join(root, "other");
    await simpleGit(root).clone(remotePath, otherClonePath, ["--branch", "main"]);
    const other = simpleGit(otherClonePath);
    await other.addConfig("user.name", "Other");
    await other.addConfig("user.email", "other@example.test");
    await writeFile(join(otherClonePath, "remote.txt"), "remote\n", "utf8");
    await other.add(["remote.txt"]);
    await other.commit("Remote commit");
    await other.push(["origin", "main"]);
    const service = new GitService();

    expect(await service.resolveFreshBaseStartPoint(repoPath, "main")).toBe("refs/remotes/origin/main");
    const workspace = await service.createWorktreeForRun(repoPath, "Project", "run-1", "refs/remotes/origin/main", join(root, "worktrees"));
    expect(existsSync(join(workspace.worktreePath, "remote.txt"))).toBe(true);
    expect((await simpleGit(workspace.worktreePath).raw(["config", "--get", `branch.${workspace.branchName}.merge`])).trim()).toBe("");

    await writeFile(join(repoPath, "local.txt"), "local\n", "utf8");
    await git.add(["local.txt"]);
    await git.commit("Local commit");
    expect(await service.resolveFreshBaseStartPoint(repoPath, "main")).toBe("main");

    await git.removeRemote("origin");
    expect(await service.resolveFreshBaseStartPoint(repoPath, "main")).toBe("main");
  });
});

describe("GitService ref arguments", () => {
  it("never reads a branch name as a file path or an option", async () => {
    const { repoPath } = await createRepository();
    const service = new GitService();
    await writeFile(join(repoPath, "tracked.txt"), "local edit\n", "utf8");

    await expect(service.checkoutProjectBranch(repoPath, "tracked.txt")).rejects.toThrow("was not found");
    await expect(service.checkoutProjectBranch(repoPath, "--orphan")).rejects.toThrow('cannot start with "-"');
    await expect(service.checkoutWorktreeBranch(repoPath, "tracked.txt")).rejects.toThrow();

    expect(await readFile(join(repoPath, "tracked.txt"), "utf8")).toBe("local edit\n");
  });
});

describe("GitService branch merge checks", () => {
  it("reports unmerged branches like git branch -d", async () => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    await git.branch(["merged"]);
    await git.checkout(["-b", "unmerged"]);
    await writeFile(join(repoPath, "tracked.txt"), "unmerged\n", "utf8");
    await git.add(["tracked.txt"]);
    await git.commit("Unmerged commit");
    await git.checkout(["main"]);

    expect(await service.isBranchMerged(repoPath, "merged")).toBe(true);
    expect(await service.isBranchMerged(repoPath, "unmerged")).toBe(false);
  });

  it("falls back to HEAD when the configured upstream was pruned", async () => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    await git.branch(["merged-and-pruned"]);
    // Without a fetch refspec Git cannot map the upstream and `%(upstream)` stays empty.
    await git.addConfig("remote.origin.url", join(repoPath, "missing-remote.git"));
    await git.addConfig("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    await git.addConfig("branch.merged-and-pruned.remote", "origin");
    await git.addConfig("branch.merged-and-pruned.merge", "refs/heads/merged-and-pruned");
    // The upstream is configured, but its remote-tracking ref no longer exists.
    expect((await git.raw(["for-each-ref", "--format=%(upstream)", "refs/heads/merged-and-pruned"])).trim()).toBe(
      "refs/remotes/origin/merged-and-pruned",
    );

    expect(await service.isBranchMerged(repoPath, "merged-and-pruned")).toBe(true);
  });
});

describe("GitService prompt restore points", () => {
  it("preserves non-UTF-8 bytes in persisted snapshots, workspace clones, and plain Git safety patches", async () => {
    const { root, repoPath, git } = await createRepository();
    await git.addConfig("core.autocrlf", "false");
    const service = new GitService();
    const target = await service.createWorktreeForRun(repoPath, "Project", "latin1", "main", join(root, "worktrees"));
    const original = Buffer.from("caf\u00e9\n", "latin1");
    const later = Buffer.from("apr\u00e8s\n", "latin1");
    await writeFile(join(repoPath, "tracked.txt"), original);
    await git.add(["tracked.txt"]);
    await writeFile(join(repoPath, "new.txt"), original);
    const indexBefore = await readFile(join(repoPath, ".git", "index"));
    const patch = JSON.parse(JSON.stringify(await service.createPromptRestorePatch(repoPath))) as string;
    expect(await readFile(join(repoPath, ".git", "index"))).toEqual(indexBefore);
    await service.cloneWorkspaceChanges(repoPath, target.worktreePath);
    expect(await readFile(join(target.worktreePath, "tracked.txt"))).toEqual(original);
    expect(await readFile(join(target.worktreePath, "new.txt"))).toEqual(original);

    await writeFile(join(repoPath, "tracked.txt"), later);
    const safetyPatchPath = join(root, "latin1-safety.patch");
    await service.restorePromptRestorePatch(repoPath, patch, { safetyPatchPath });
    expect(await readFile(join(repoPath, "tracked.txt"))).toEqual(original);
    expect(await readFile(join(repoPath, "new.txt"))).toEqual(original);
    await git.reset(["--hard", "HEAD"]);
    await git.clean("f", ["-d"]);
    await git.raw(["apply", "--binary", safetyPatchPath]);
    expect(await readFile(join(repoPath, "tracked.txt"))).toEqual(later);
    expect(await readFile(join(repoPath, "new.txt"))).toEqual(original);
  });

  it("rejects a corrupt encoded snapshot before resetting the workspace", async () => {
    const { repoPath } = await createRepository();
    const service = new GitService();
    await writeFile(join(repoPath, "tracked.txt"), "keep my work\n");
    await expect(service.restorePromptRestorePatch(repoPath, "buildwarden-restore-patch:v1:base64:!!")).rejects.toThrow("Invalid encoded restore patch");
    expect(await readFile(join(repoPath, "tracked.txt"), "utf8")).toBe("keep my work\n");
  });

  it.each(["--skip-worktree", "--assume-unchanged"])("keeps capture and destructive restore strict for %s files", async (flag) => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    const patch = await service.createPromptRestorePatch(repoPath);
    await git.raw(["update-index", flag, "tracked.txt"]);
    await writeFile(join(repoPath, "tracked.txt"), "hidden changes\n");
    const indexBefore = await readFile(join(repoPath, ".git", "index"));

    await expect(service.createPromptRestorePatch(repoPath)).rejects.toThrow("full checkout");
    await expect(service.restorePromptRestorePatch(repoPath, patch)).rejects.toThrow("full checkout");
    expect(await readFile(join(repoPath, "tracked.txt"), "utf8")).toBe("hidden changes\n");
    expect(await readFile(join(repoPath, ".git", "index"))).toEqual(indexBefore);
  });

  it("round-trips partially staged text and binary files without changing the index during capture", async () => {
    const { root, repoPath, git } = await createRepository();
    const service = new GitService();
    await writeFile(join(repoPath, "tracked.txt"), "staged\n");
    await writeFile(join(repoPath, "binary.dat"), Buffer.from([0, 1, 2]));
    await git.add(["tracked.txt", "binary.dat"]);
    await writeFile(join(repoPath, "tracked.txt"), "working\n");
    await writeFile(join(repoPath, "binary.dat"), Buffer.from([0, 3, 4]));
    await writeFile(join(repoPath, "new.txt"), "untracked\n");
    const indexPath = join(repoPath, ".git", "index");
    const indexBefore = await readFile(indexPath);
    const patch = await service.createPromptRestorePatch(repoPath);
    expect(await readFile(indexPath)).toEqual(indexBefore);

    await writeFile(join(repoPath, "tracked.txt"), "later work\n");
    const safetyPatchPath = join(root, "discarded.patch");
    await service.restorePromptRestorePatch(repoPath, patch, { safetyPatchPath });
    expect((await readFile(join(repoPath, "tracked.txt"), "utf8")).trim()).toBe("working");
    expect(await readFile(join(repoPath, "binary.dat"))).toEqual(Buffer.from([0, 3, 4]));
    expect((await readFile(join(repoPath, "new.txt"), "utf8")).trim()).toBe("untracked");

    await service.restorePromptRestorePatch(repoPath, await readFile(safetyPatchPath, "utf8"));
    expect((await readFile(join(repoPath, "tracked.txt"), "utf8")).trim()).toBe("later work");
  });

  it("includes force-staged ignored files in the coherent snapshot", async () => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    await writeFile(join(repoPath, ".gitignore"), "ignored.txt\n");
    await writeFile(join(repoPath, "ignored.txt"), "staged\n");
    await git.add(["-f", "ignored.txt"]);
    await writeFile(join(repoPath, "ignored.txt"), "working\n");
    const patch = await service.createPromptRestorePatch(repoPath);
    expect(patch).toContain("ignored.txt");
    await service.restorePromptRestorePatch(repoPath, patch);
    expect((await readFile(join(repoPath, "ignored.txt"), "utf8")).trim()).toBe("working");
  });

  it("rejects incompatible legacy patches before changing any files or staging", async () => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    await writeFile(join(repoPath, "tracked.txt"), "staged\n");
    await git.add(["tracked.txt"]);
    await writeFile(join(repoPath, "tracked.txt"), "working\n");
    await writeFile(join(repoPath, "keep.txt"), "keep\n");
    const legacyPatch = await git.raw(["diff-files", "-p", "--binary"])
      + await git.raw(["diff-index", "--cached", "-p", "--binary", "HEAD", "--"]);
    const indexBefore = await readFile(join(repoPath, ".git", "index"));
    await expect(service.restorePromptRestorePatch(repoPath, legacyPatch)).rejects.toThrow();
    expect(await readFile(join(repoPath, ".git", "index"))).toEqual(indexBefore);
    expect((await readFile(join(repoPath, "tracked.txt"), "utf8")).trim()).toBe("working");
    expect((await readFile(join(repoPath, "keep.txt"), "utf8")).trim()).toBe("keep");
  });

  it("saves the discarded changes before restoring the captured state", async () => {
    const { root, repoPath } = await createRepository();
    const service = new GitService();
    await writeFile(join(repoPath, "tracked.txt"), "before prompt\n", "utf8");
    const patch = await service.createPromptRestorePatch(repoPath);
    const headSha = await service.getHeadCommitSha(repoPath);
    await writeFile(join(repoPath, "tracked.txt"), "after prompt\n", "utf8");
    await writeFile(join(repoPath, "new.txt"), "untracked\n", "utf8");
    const safetyPatchPath = join(root, "backups", "restore.patch");

    const result = await service.restorePromptRestorePatch(repoPath, patch, { expectedHeadSha: headSha, safetyPatchPath });

    expect(result.safetyPatchPath).toBe(safetyPatchPath);
    expect((await readFile(join(repoPath, "tracked.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe("before prompt\n");
    expect(existsSync(join(repoPath, "new.txt"))).toBe(false);
    const backup = await readFile(safetyPatchPath, "utf8");
    expect(backup).toContain("after prompt");
    expect(backup).toContain("new.txt");
  });

  it("refuses to restore when HEAD moved since the restore point", async () => {
    const { repoPath, git } = await createRepository();
    const service = new GitService();
    const patch = await service.createPromptRestorePatch(repoPath);
    const headSha = await service.getHeadCommitSha(repoPath);
    await writeFile(join(repoPath, "tracked.txt"), "agent commit\n", "utf8");
    await git.add(["tracked.txt"]);
    await git.commit("Agent commit");
    await writeFile(join(repoPath, "open.txt"), "keep\n", "utf8");

    await expect(service.restorePromptRestorePatch(repoPath, patch, { expectedHeadSha: headSha })).rejects.toThrow("new commits");
    expect(await readFile(join(repoPath, "open.txt"), "utf8")).toBe("keep\n");
  });
});
