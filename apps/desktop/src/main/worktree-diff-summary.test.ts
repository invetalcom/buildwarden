import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeWorktreeDiff, computeWorktreeDiffSummary, isDependencyLinkPath } from "@buildwarden/git-service";
import { simpleGit } from "simple-git";
import { afterEach, describe, expect, it } from "vitest";

const tempDirectories: string[] = [];

const createRepository = async () => {
  const repoPath = await mkdtemp(join(tmpdir(), "buildwarden-diff-summary-"));
  tempDirectories.push(repoPath);
  const git = simpleGit(repoPath);
  await git.init();
  await git.addConfig("user.name", "Diff Tester");
  await git.addConfig("user.email", "diff@example.com");
  await git.addConfig("commit.gpgsign", "false");
  await git.addConfig("core.autocrlf", "false");
  await writeFile(join(repoPath, "app.ts"), "export const value = 1;\n", "utf8");
  await writeFile(join(repoPath, "old.ts"), "export const renamed = true;\n", "utf8");
  await git.add(["app.ts", "old.ts"]);
  await git.commit("Initial files");
  return { repoPath, git };
};

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("worktree diff summary", () => {
  it("counts staged and unstaged edits and reports untracked binary files", async () => {
    const { repoPath, git } = await createRepository();
    await appendFile(join(repoPath, "app.ts"), "export const staged = true;\n", "utf8");
    await git.add("app.ts");
    await appendFile(join(repoPath, "app.ts"), "export const unstaged = true;\n", "utf8");
    await writeFile(join(repoPath, "new.txt"), "new file\n", "utf8");
    await writeFile(join(repoPath, "image.bin"), Buffer.from([0, 1, 2, 3]));

    const summary = await computeWorktreeDiffSummary(repoPath);
    expect(summary.files.find((file) => file.path === "app.ts")).toMatchObject({ additions: 2, deletions: 0 });
    // The renderer reads the `/dev/null` source as "added" while the full patch is loading.
    expect(summary.files.find((file) => file.path === "new.txt")).toMatchObject({ previousPath: "/dev/null", additions: 1, deletions: 0 });
    expect(summary.files.find((file) => file.path === "image.bin")).toMatchObject({ additions: null, deletions: null });
    expect(summary.totalFiles).toBe(3);

    const fullDiff = await computeWorktreeDiff(repoPath);
    expect(fullDiff).toContain("export const staged = true;");
    expect(fullDiff).toContain("export const unstaged = true;");
    expect(fullDiff).toContain("new file");
  });

  it("leaves out staged edits that were taken back, as a commit of everything does", async () => {
    const { repoPath, git } = await createRepository();
    await appendFile(join(repoPath, "app.ts"), "export const staged = true;\n", "utf8");
    await writeFile(join(repoPath, "staged-new.ts"), "export {};\n", "utf8");
    await git.add(["app.ts", "staged-new.ts"]);
    await writeFile(join(repoPath, "app.ts"), "export const value = 1;\n", "utf8");
    await rm(join(repoPath, "staged-new.ts"));
    await writeFile(join(repoPath, "old.ts"), "export const renamed = false;\n", "utf8");

    const summary = await computeWorktreeDiffSummary(repoPath);
    expect(summary).toEqual({ files: [{ path: "old.ts", additions: 1, deletions: 1 }], totalFiles: 1, totalAdditions: 1, totalDeletions: 1 });
    await git.add(["-A"]);
    expect((await git.diff(["--cached", "--name-only"])).trim()).toBe("old.ts");
  });

  it.each([false, true])("leaves out a shared dependency link, which no commit takes (staged: %s)", async (staged) => {
    const { repoPath, git } = await createRepository();
    const shared = await mkdtemp(join(tmpdir(), "buildwarden-shared-modules-"));
    tempDirectories.push(shared);
    await mkdir(join(shared, "package"));
    await writeFile(join(shared, "package", "index.js"), "module.exports = 1;\n", "utf8");
    await symlink(shared, join(repoPath, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    await appendFile(join(repoPath, "app.ts"), "export const edited = true;\n", "utf8");
    // Staging a Windows junction would add the files behind it, so only the plain link is staged.
    if (staged) await git.add(process.platform === "win32" ? ["app.ts"] : ["-A"]);

    const summary = await computeWorktreeDiffSummary(repoPath);
    expect(summary).toMatchObject({ files: [{ path: "app.ts" }], totalFiles: 1, totalAdditions: 1 });
    const diff = await computeWorktreeDiff(repoPath);
    expect(diff).toContain("+export const edited = true;");
    expect(diff).not.toContain("node_modules");
  });

  it("reports no diff when a shared dependency link is the only change", async () => {
    const { repoPath } = await createRepository();
    const shared = await mkdtemp(join(tmpdir(), "buildwarden-shared-modules-"));
    tempDirectories.push(shared);
    await writeFile(join(shared, "index.js"), "module.exports = 1;\n", "utf8");
    await symlink(shared, join(repoPath, "node_modules"), process.platform === "win32" ? "junction" : "dir");

    expect(await computeWorktreeDiff(repoPath)).toBe("");
    expect(await computeWorktreeDiffSummary(repoPath)).toMatchObject({ files: [], totalFiles: 0 });
  });

  // Windows cannot name a file with a backslash, so this is POSIX only.
  it.skipIf(process.platform === "win32")("keeps an untracked file whose name contains a backslash next to a dependency link", async () => {
    const { repoPath } = await createRepository();
    const shared = await mkdtemp(join(tmpdir(), "buildwarden-shared-modules-"));
    tempDirectories.push(shared);
    await symlink(shared, join(repoPath, "node_modules"), "dir");
    await writeFile(join(repoPath, "node_modules\\file.ts"), "export const kept = true;\n", "utf8");

    expect(await computeWorktreeDiffSummary(repoPath)).toMatchObject({ files: [{ path: "node_modules\\file.ts", additions: 1 }], totalFiles: 1 });
    const diff = await computeWorktreeDiff(repoPath);
    expect(diff).toContain("diff --git a/node_modules\\file.ts b/node_modules\\file.ts");
    expect(diff).toContain("+export const kept = true;");
    expect(diff).not.toContain("node_modules/file.ts");
  });

  it("preserves previous and current paths for staged renames", async () => {
    const { repoPath, git } = await createRepository();
    await git.mv("old.ts", "renamed.ts");

    const summary = await computeWorktreeDiffSummary(repoPath);
    expect(summary.files).toContainEqual({
      path: "renamed.ts",
      previousPath: "old.ts",
      additions: 0,
      deletions: 0,
    });
  });
});

it("treats only the link and the paths under it as a dependency link, as Git writes them", () => {
  const isLink = isDependencyLinkPath(["node_modules"]);
  expect(isLink("node_modules")).toBe(true);
  expect(isLink("node_modules/react/index.js")).toBe(true);
  // On POSIX this is a file named "node_modules\\file.ts" next to the link, not inside it.
  expect(isLink("node_modules\\file.ts")).toBe(false);
  expect(isLink("node_modules_backup/a.ts")).toBe(false);
});
