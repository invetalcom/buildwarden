import { existsSync } from "node:fs";
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyPathFromWorktree } from "@buildwarden/git-service";

const tempDirs: string[] = [];

const makeTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "buildwarden-copy-worktree-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("copyPathFromWorktree symlink safety", () => {
  it("skips external directory junctions such as linked node_modules without traversing them", async () => {
    const sourceRoot = await makeTempDir();
    const targetRoot = await makeTempDir();
    const externalModules = await makeTempDir();
    await writeFile(join(externalModules, "pkg.txt"), "external\n", "utf8");
    await symlink(externalModules, join(sourceRoot, "node_modules"), "junction");

    await copyPathFromWorktree(sourceRoot, targetRoot, "node_modules");

    expect(existsSync(join(targetRoot, "node_modules"))).toBe(false);
  });

  it("rebases absolute internal links onto targetRoot so they remain valid after sourceRoot is removed", async () => {
    const sourceRoot = await makeTempDir();
    const targetRoot = await makeTempDir();
    await mkdir(join(sourceRoot, "nested"), { recursive: true });
    await writeFile(join(sourceRoot, "nested", "file.txt"), "hello\n", "utf8");
    await symlink(join(sourceRoot, "nested"), join(sourceRoot, "nested", "loop"), "junction");

    await copyPathFromWorktree(sourceRoot, targetRoot, "nested");
    await rm(sourceRoot, { recursive: true, force: true });

    expect(await readFile(join(targetRoot, "nested", "file.txt"), "utf8")).toBe("hello\n");
    const copiedLinkStat = await lstat(join(targetRoot, "nested", "loop"));
    expect(copiedLinkStat.isSymbolicLink()).toBe(true);
    expect(await readFile(join(targetRoot, "nested", "loop", "file.txt"), "utf8")).toBe("hello\n");
  });
});
