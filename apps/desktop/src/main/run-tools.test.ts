import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { buildInitialRepoContext } from "./initial-repo-context";
import { authorizeShellCommand, createRunToolContext, findDisallowedShellOperator, hasDisallowedRgPreFlag } from "./run-tools";
import { GitService } from "@buildwarden/git-service";
import { compileShellAllowlistRegExes } from "./shell-allowlist";

const tempDirs: string[] = [];
const execFileAsync = promisify(execFile);

const makeTempDir = async () => {
  const path = await mkdtemp(join(tmpdir(), "buildwarden-run-tools-"));
  tempDirs.push(path);
  return path;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("run tool workspace containment", () => {
  it("refuses to modify files through links that leave the workspace", async () => {
    const worktreePath = await makeTempDir();
    const outsidePath = await makeTempDir();
    await writeFile(join(outsidePath, "secret.txt"), "outside\n", "utf8");
    await symlink(outsidePath, join(worktreePath, "linked"), "junction");
    const tools = createRunToolContext(worktreePath);

    const writeResult = await tools.executeTool({
      id: "write-link",
      name: "write_file",
      arguments: { path: "linked/new.txt", content: "escaped\n" },
    });
    const deleteResult = await tools.executeTool({ id: "delete-link", name: "delete_file", arguments: { path: "linked/secret.txt" } });
    const readResult = await tools.executeTool({ id: "read-link", name: "read_file", arguments: { path: "linked/secret.txt" } });

    expect(writeResult.ok).toBe(false);
    expect(deleteResult.ok).toBe(false);
    expect(readResult.ok).toBe(false);
    expect(await readFile(join(outsidePath, "secret.txt"), "utf8")).toBe("outside\n");
    await expect(readFile(join(outsidePath, "new.txt"), "utf8")).rejects.toThrow();
  });

  it("refuses to write below a directory link whose target does not exist yet", async () => {
    const worktreePath = await makeTempDir();
    const outsidePath = await makeTempDir();
    const missingTarget = join(outsidePath, "missing");
    await symlink(missingTarget, join(worktreePath, "dangling-dir"), "junction");
    const tools = createRunToolContext(worktreePath);

    const writeResult = await tools.executeTool({
      id: "write-dangling-dir",
      name: "write_file",
      arguments: { path: "dangling-dir/new.txt", content: "escaped\n" },
    });

    expect(writeResult.ok).toBe(false);
    expect(writeResult.content).toContain("broken link");
    await expect(readFile(join(missingTarget, "new.txt"), "utf8")).rejects.toThrow();
  });

  it("refuses to write through a link whose target does not exist yet", async () => {
    const worktreePath = await makeTempDir();
    const outsidePath = await makeTempDir();
    const outsideFile = join(outsidePath, "authorized_keys");
    try {
      await symlink(outsideFile, join(worktreePath, "dangling"), "file");
    } catch (error) {
      // Windows only allows file symlinks with Developer Mode or elevation; CI on Linux covers this case.
      if ((error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    const tools = createRunToolContext(worktreePath);

    const writeResult = await tools.executeTool({ id: "write-dangling", name: "write_file", arguments: { path: "dangling", content: "escaped\n" } });

    expect(writeResult.ok).toBe(false);
    await expect(readFile(outsideFile, "utf8")).rejects.toThrow();
  });

  /** Lays out a project repository and a linked worktree the way `git worktree add` does. */
  const createLinkedWorktreeLayout = async () => {
    const repoPath = await makeTempDir();
    const worktreePath = await makeTempDir();
    const worktreeGitDir = join(repoPath, ".git", "worktrees", "run");
    await mkdir(worktreeGitDir, { recursive: true });
    await writeFile(join(worktreeGitDir, "commondir"), "../..\n", "utf8");
    await writeFile(join(worktreePath, ".git"), `gitdir: ${worktreeGitDir}\n`, "utf8");
    await mkdir(join(repoPath, "node_modules"));
    return { repoPath, worktreePath };
  };

  it("allows reading but not writing through the shared node_modules link", async () => {
    const { repoPath, worktreePath } = await createLinkedWorktreeLayout();
    const sharedModules = join(repoPath, "node_modules");
    await writeFile(join(sharedModules, "package.json"), "{}\n", "utf8");
    await symlink(sharedModules, join(worktreePath, "node_modules"), "junction");
    const tools = createRunToolContext(worktreePath);

    const readResult = await tools.executeTool({ id: "read-modules", name: "read_file", arguments: { path: "node_modules/package.json" } });
    const writeResult = await tools.executeTool({
      id: "write-modules",
      name: "write_file",
      arguments: { path: "node_modules/package.json", content: "changed\n" },
    });

    expect(readResult.ok).toBe(true);
    expect(writeResult.ok).toBe(false);
    expect(await readFile(join(sharedModules, "package.json"), "utf8")).toBe("{}\n");
  });

  it("reads through the dependency link of a real run worktree", async () => {
    const root = await makeTempDir();
    const repoPath = join(root, "repo");
    await mkdir(join(repoPath, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(repoPath, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    await writeFile(join(repoPath, "README.md"), "repo\n", "utf8");
    const git = (...args: string[]) => execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: repoPath });
    await git("init", "-b", "main");
    await git("add", "README.md");
    await git("commit", "-m", "Base");
    const workspace = await new GitService().createWorktreeForRun(repoPath, "Project", "run-1", "main", join(root, "worktrees"));
    const tools = createRunToolContext(workspace.worktreePath);

    const readResult = await tools.executeTool({ id: "read-real-link", name: "read_file", arguments: { path: "node_modules/pkg/index.js" } });

    expect(readResult.ok).toBe(true);
  });

  it("does not trust a node_modules link that points anywhere but the project's dependencies", async () => {
    const { worktreePath } = await createLinkedWorktreeLayout();
    const homeLike = await makeTempDir();
    await writeFile(join(homeLike, "id_rsa"), "secret\n", "utf8");
    await symlink(homeLike, join(worktreePath, "node_modules"), "junction");
    const plainWorkspace = await makeTempDir();
    await symlink(homeLike, join(plainWorkspace, "node_modules"), "junction");

    for (const root of [worktreePath, plainWorkspace]) {
      const tools = createRunToolContext(root);
      const readResult = await tools.executeTool({ id: "read-home", name: "read_file", arguments: { path: "node_modules/id_rsa" } });
      const listResult = await tools.executeTool({ id: "list-home", name: "list_files", arguments: { path: "node_modules" } });
      expect(readResult.ok).toBe(false);
      expect(listResult.ok).toBe(false);
    }
  });

  it("protects the .git entry in any letter case", async () => {
    const worktreePath = await makeTempDir();
    await writeFile(join(worktreePath, ".git"), "gitdir: elsewhere\n", "utf8");
    const tools = createRunToolContext(worktreePath);

    for (const path of [".git", ".GIT/config"]) {
      const result = await tools.executeTool({ id: `write-${path}`, name: "write_file", arguments: { path, content: "x\n" } });
      expect(result.ok).toBe(false);
    }
    expect(await readFile(join(worktreePath, ".git"), "utf8")).toBe("gitdir: elsewhere\n");
  });

  it("protects .git from links inside the workspace that point at it", async () => {
    const worktreePath = await makeTempDir();
    await mkdir(join(worktreePath, ".git"));
    await writeFile(join(worktreePath, ".git", "config"), "[core]\n", "utf8");
    await symlink(join(worktreePath, ".git"), join(worktreePath, "alias"), "junction");
    const tools = createRunToolContext(worktreePath);

    const writeResult = await tools.executeTool({ id: "write-alias-link", name: "write_file", arguments: { path: "alias/config", content: "x\n" } });
    const newFileResult = await tools.executeTool({ id: "write-alias-new", name: "write_file", arguments: { path: "alias/hooks/pre-commit", content: "x\n" } });
    const editResult = await tools.executeTool({
      id: "edit-alias-link",
      name: "edit_file",
      arguments: { file_path: "alias/config", old_string: "[core]", new_string: "[core]\n\thooksPath = /tmp" },
    });
    const deleteResult = await tools.executeTool({ id: "delete-alias-link", name: "delete_file", arguments: { path: "alias/config" } });

    expect([writeResult.ok, newFileResult.ok, editResult.ok, deleteResult.ok]).toEqual([false, false, false, false]);
    expect(await readFile(join(worktreePath, ".git", "config"), "utf8")).toBe("[core]\n");
    expect(existsSync(join(worktreePath, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("protects the .git entry behind its 8.3 short name", async () => {
    const worktreePath = await makeTempDir();
    await mkdir(join(worktreePath, ".git"));
    await writeFile(join(worktreePath, ".git", "config"), "[core]\n", "utf8");
    // Only volumes with 8.3 name generation (common on Windows system drives) create the alias.
    if (!existsSync(join(worktreePath, "GIT~1"))) return;
    const tools = createRunToolContext(worktreePath);

    const writeResult = await tools.executeTool({ id: "write-alias", name: "write_file", arguments: { path: "GIT~1/config", content: "x\n" } });
    const deleteResult = await tools.executeTool({ id: "delete-alias", name: "delete_file", arguments: { path: "GIT~1/config" } });

    expect(writeResult.ok).toBe(false);
    expect(deleteResult.ok).toBe(false);
    expect(await readFile(join(worktreePath, ".git", "config"), "utf8")).toBe("[core]\n");
  });
});

describe("run tool context", () => {
  it("can write, read, list, search, and delete files inside the worktree", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);

    const writeResult = await tools.executeTool({
      id: "write-1",
      name: "write_file",
      arguments: {
        path: "src/example.ts",
        content: 'export const example = "hello";\n',
      },
    });
    expect(writeResult.ok).toBe(true);

    const readResult = await tools.executeTool({
      id: "read-1",
      name: "read_file",
      arguments: { path: "src/example.ts" },
    });
    expect(readResult.ok).toBe(true);
    expect(readResult.content).toContain('export const example = "hello";');

    const listResult = await tools.executeTool({
      id: "list-1",
      name: "list_files",
      arguments: { path: "." },
    });
    expect(listResult.content).toContain("src");
    expect(listResult.content).toContain("src/example.ts");

    const searchResult = await tools.executeTool({
      id: "search-1",
      name: "search_repo",
      arguments: { query: "example" },
    });
    expect(searchResult.ok).toBe(true);
    expect(searchResult.content).toContain("src/example.ts");

    const deleteResult = await tools.executeTool({
      id: "delete-1",
      name: "delete_file",
      arguments: { path: "src/example.ts" },
    });
    expect(deleteResult.ok).toBe(true);
    await expect(readFile(join(worktreePath, "src/example.ts"), "utf8")).rejects.toThrow();
  });

  it("treats invalid search regexes as literal text and respects the global match cap", async () => {
    const worktreePath = await makeTempDir();
    await mkdir(join(worktreePath, "src"), { recursive: true });
    await writeFile(join(worktreePath, "src", "one.ts"), "before\nvalue[one\nafter\nvalue[one\n", "utf8");
    await writeFile(join(worktreePath, "src", "two.ts"), "value[two\n", "utf8");
    const tools = createRunToolContext(worktreePath);

    const result = await tools.executeTool({
      id: "search-literal",
      name: "search_repo",
      arguments: { query: "value[", maxMatches: 2 },
    });

    expect(result.ok).toBe(true);
    expect((result.metadata as { totalMatches?: number }).totalMatches).toBe(2);
    expect(result.content).toContain("src/one.ts");
  });

  it("preserves trailing context for the final capped ripgrep match", async () => {
    const worktreePath = await makeTempDir();
    await mkdir(join(worktreePath, "src"), { recursive: true });
    await writeFile(
      join(worktreePath, "src", "context.ts"),
      "before\nneedle\nafter-one\nafter-two\nneedle-again\n",
      "utf8",
    );
    const tools = createRunToolContext(worktreePath);

    const result = await tools.executeTool({
      id: "search-context-cap",
      name: "search_repo",
      arguments: { query: "needle", maxMatches: 1 },
    });

    expect(result.ok).toBe(true);
    expect((result.metadata as { totalMatches?: number }).totalMatches).toBe(1);
    expect(result.content).toContain("3|after-one");
    expect(result.content).toContain("4|after-two");
  });

  it("includes writeFileUnifiedDiff in metadata for new and updated files", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);

    const created = await tools.executeTool({
      id: "w-new",
      name: "write_file",
      arguments: { path: "a.txt", content: "one\n" },
    });
    expect(created.ok).toBe(true);
    const metaNew = created.metadata as { writeFileUnifiedDiff?: string };
    expect(metaNew.writeFileUnifiedDiff).toContain("diff --git");
    expect(metaNew.writeFileUnifiedDiff).toContain("new file mode");
    expect(metaNew.writeFileUnifiedDiff).toContain("+one");

    await tools.executeTool({
      id: "r-upd",
      name: "read_file",
      arguments: { path: "a.txt" },
    });

    const updated = await tools.executeTool({
      id: "w-upd",
      name: "write_file",
      arguments: { path: "a.txt", content: "two\nthree\n" },
    });
    expect(updated.ok).toBe(true);
    const metaUpd = updated.metadata as { writeFileUnifiedDiff?: string };
    expect(metaUpd.writeFileUnifiedDiff).toContain("-one");
    expect(metaUpd.writeFileUnifiedDiff).toContain("+two");
    expect(metaUpd.writeFileUnifiedDiff).toContain("+three");
  });

  it("can read a focused 1-based line range from a file", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);
    await writeFile(join(worktreePath, "src.txt"), "one\ntwo\nthree\nfour\nfive\n", "utf8");

    const result = await tools.executeTool({
      id: "read-range",
      name: "read_file",
      arguments: { path: "src.txt", startLine: 2, endLine: 4 },
    });

    expect(result.ok).toBe(true);
    expect(result.content).toBe("2|two\n3|three\n4|four");
    expect(result.metadata).toMatchObject({
      path: "src.txt",
      lineStart: 2,
      lineEnd: 4,
      totalLines: 6,
      truncated: false,
    });
  });

  it("rejects invalid read_file line ranges", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);
    await writeFile(join(worktreePath, "src.txt"), "one\ntwo\n", "utf8");

    const result = await tools.executeTool({
      id: "read-range-invalid",
      name: "read_file",
      arguments: { path: "src.txt", startLine: 4, endLine: 2 },
    });

    expect(result.ok).toBe(false);
    expect(result.content).toContain("endLine must be greater than or equal to startLine");
  });

  it("refuses to overwrite an existing file before it has been read in the run", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);
    const targetPath = join(worktreePath, "guarded.txt");
    await writeFile(targetPath, "original file contents\n", "utf8");

    const result = await tools.executeTool({
      id: "w-guard-read-first",
      name: "write_file",
      arguments: { path: "guarded.txt", content: "replacement\n" },
    });

    expect(result.ok).toBe(false);
    expect(result.content).toContain("Use read_file first");
    await expect(readFile(targetPath, "utf8")).resolves.toBe("original file contents\n");
  });

  it("refuses empty or placeholder overwrites for existing files", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);
    const targetPath = join(worktreePath, "guarded.txt");
    await writeFile(targetPath, "original file contents\n", "utf8");

    await tools.executeTool({
      id: "read-guarded",
      name: "read_file",
      arguments: { path: "guarded.txt" },
    });

    const emptyResult = await tools.executeTool({
      id: "w-empty",
      name: "write_file",
      arguments: { path: "guarded.txt", content: "   \n" },
    });
    expect(emptyResult.ok).toBe(false);
    expect(emptyResult.content).toContain("empty content");
    await expect(readFile(targetPath, "utf8")).resolves.toBe("original file contents\n");

    const placeholderResult = await tools.executeTool({
      id: "w-placeholder",
      name: "write_file",
      arguments: { path: "guarded.txt", content: "<updated>" },
    });
    expect(placeholderResult.ok).toBe(false);
    expect(placeholderResult.content).toContain("placeholder content");
    await expect(readFile(targetPath, "utf8")).resolves.toBe("original file contents\n");
  });

  it("refuses suspiciously tiny overwrites and preserves the previous file", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);
    const targetPath = join(worktreePath, "big.ts");
    const originalContent = `${"export const value = 1;\n".repeat(20)}export const done = true;\n`;
    await writeFile(targetPath, originalContent, "utf8");

    await tools.executeTool({
      id: "read-big",
      name: "read_file",
      arguments: { path: "big.ts" },
    });

    const result = await tools.executeTool({
      id: "w-tiny",
      name: "write_file",
      arguments: { path: "big.ts", content: "export {};\n" },
    });

    expect(result.ok).toBe(false);
    expect(result.content).toContain("suspiciously small");
    await expect(readFile(targetPath, "utf8")).resolves.toBe(originalContent);
  });

  it("exposes edit_file in code mode by default", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);

    const result = await tools.executeTool({
      id: "edit-default",
      name: "edit_file",
      arguments: {
        file_path: "note.txt",
        old_string: "",
        new_string: "hello\n",
        expected_replacements: 1,
      },
    });

    expect(result.ok).toBe(true);
    await expect(readFile(join(worktreePath, "note.txt"), "utf8")).resolves.toBe("hello\n");
  });

  it("can create and edit files via edit_file when explicitly enabled", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(
      worktreePath,
      "code",
      undefined,
      undefined,
      undefined,
      ["read_file", "write_file", "edit_file", "delete_file", "list_files", "search_repo", "run_shell"],
    );

    const created = await tools.executeTool({
      id: "edit-create",
      name: "edit_file",
      arguments: {
        file_path: "src/example.ts",
        old_string: "",
        new_string: "export const value = 1;\n",
        expected_replacements: 1,
      },
    });
    expect(created.ok).toBe(true);
    await expect(readFile(join(worktreePath, "src/example.ts"), "utf8")).resolves.toBe("export const value = 1;\n");

    await tools.executeTool({
      id: "edit-read",
      name: "read_file",
      arguments: { path: "src/example.ts" },
    });

    const updated = await tools.executeTool({
      id: "edit-update",
      name: "edit_file",
      arguments: {
        file_path: "src/example.ts",
        old_string: "export const value = 1;\n",
        new_string: "export const value = 2;\n",
        expected_replacements: 1,
      },
    });
    expect(updated.ok).toBe(true);
    expect(updated.content).toContain("Updated 1 occurrence");
    const diff = (updated.metadata as { writeFileUnifiedDiff?: string }).writeFileUnifiedDiff ?? "";
    expect(diff).toContain("-export const value = 1;");
    expect(diff).toContain("+export const value = 2;");
    await expect(readFile(join(worktreePath, "src/example.ts"), "utf8")).resolves.toBe("export const value = 2;\n");
  });

  it("writeFileUnifiedDiff uses real line diff (no duplicate +/- for identical lines)", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);
    const unchangedBlock = ['"jasmine-core": "~5.2.0",', '"karma": "~6.4.2",', '"karma-chrome-launcher": "~3.2.0",'].join("\n");
    await tools.executeTool({
      id: "w1",
      name: "write_file",
      arguments: {
        path: "package.json",
        content: `${unchangedBlock}\n"karma-coverage": "~2.2.2",\n"karma-jasmine": "~5.1.0",\n`,
      },
    });
    await tools.executeTool({
      id: "r1",
      name: "read_file",
      arguments: { path: "package.json" },
    });
    const updated = await tools.executeTool({
      id: "w2",
      name: "write_file",
      arguments: {
        path: "package.json",
        content: `${unchangedBlock}\n"karma-coverage": "~2.2.1",\n"karma-jasmine": "~5.1.0",\n`,
      },
    });
    expect(updated.ok).toBe(true);
    const diff = (updated.metadata as { writeFileUnifiedDiff?: string }).writeFileUnifiedDiff ?? "";
    expect(diff).toContain(`-"karma-coverage": "~2.2.2",`);
    expect(diff).toContain(`+"karma-coverage": "~2.2.1",`);
    // Unchanged dependency lines must not appear as both removed and re-added
    expect(diff).not.toMatch(/\n-"jasmine-core"/);
    expect(diff).not.toMatch(/\n\+"jasmine-core"/);
    expect(diff).toMatch(/\n "jasmine-core"/);
  });

  it("writeFileUnifiedDiff normalizes CRLF on disk vs LF from model (no fake churn)", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);
    const p = join(worktreePath, "pkg.json");
    await writeFile(
      p,
      ['"a": "1",', '"b": "2",', '"c": "old",'].join("\r\n") + "\r\n",
      "utf8",
    );
    await tools.executeTool({
      id: "r-crlf",
      name: "read_file",
      arguments: { path: "pkg.json" },
    });
    const updated = await tools.executeTool({
      id: "w-crlf",
      name: "write_file",
      arguments: {
        path: "pkg.json",
        content: ['"a": "1",', '"b": "2",', '"c": "new",'].join("\n") + "\n",
      },
    });
    expect(updated.ok).toBe(true);
    const diff = (updated.metadata as { writeFileUnifiedDiff?: string }).writeFileUnifiedDiff ?? "";
    expect(diff).toContain(`-"c": "old",`);
    expect(diff).toContain(`+"c": "new",`);
    expect(diff).not.toMatch(/\n-"a":/);
    expect(diff).not.toMatch(/\n\+"a":/);
    expect(diff).toMatch(/\n "a":/);
  });

  it("builds initial repo context from common project files (code mode — recursive listing)", async () => {
    const worktreePath = await makeTempDir();
    await writeFile(join(worktreePath, "README.md"), "# Example\n", "utf8");
    await writeFile(join(worktreePath, "package.json"), '{ "name": "example" }\n', "utf8");
    await mkdir(join(worktreePath, "src"), { recursive: true });
    await writeFile(join(worktreePath, "src", "index.ts"), "export {};\n", "utf8");
    await execFileAsync("git", ["init"], { cwd: worktreePath });

    const context = await buildInitialRepoContext(worktreePath, "code");
    expect(context).toContain("README.md");
    expect(context).toContain("package.json");
    expect(context).toContain("src/index.ts");
    expect(context).toContain("Git (branch + short status):");
  });

  it("uses lighter initial context in plan mode (top-level only, fewer key files)", async () => {
    const worktreePath = await makeTempDir();
    await writeFile(join(worktreePath, "README.md"), "# Plan mode\n", "utf8");
    await writeFile(join(worktreePath, "package.json"), '{ "name": "plan" }\n', "utf8");
    await mkdir(join(worktreePath, "src"), { recursive: true });
    await writeFile(join(worktreePath, "src", "deep.ts"), "export const x = 1;\n", "utf8");
    await execFileAsync("git", ["init"], { cwd: worktreePath });

    const planCtx = await buildInitialRepoContext(worktreePath, "plan");
    const codeCtx = await buildInitialRepoContext(worktreePath, "code");

    expect(planCtx).toContain("Top-level files and folders");
    expect(planCtx).toContain("src/");
    expect(planCtx).not.toContain("src/deep.ts");
    expect(codeCtx).toContain("src/deep.ts");
    expect(planCtx.length).toBeLessThan(codeCtx.length);
  });

  it("blocks write tools in plan mode", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath, "plan");

    const writeResult = await tools.executeTool({
      id: "write-plan-1",
      name: "write_file",
      arguments: {
        path: "src/example.ts",
        content: 'export const example = "hello";\n',
      },
    });

    expect(writeResult.ok).toBe(false);
    expect(writeResult.content).toContain("not available in plan mode");
  });

  it("allows every tool in plan mode when YOLO mode is enabled", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath, "plan", undefined, undefined, undefined, undefined, {
      yoloMode: true,
    });

    const writeResult = await tools.executeTool({
      id: "write-yolo-plan-1",
      name: "write_file",
      arguments: {
        path: "src/example.ts",
        content: 'export const example = "hello";\n',
      },
    });

    expect(writeResult.ok).toBe(true);
    expect(writeResult.content).toContain("Wrote");
  });

  it("allows common safe shell inspection commands", async () => {
    const worktreePath = await makeTempDir();
    await writeFile(join(worktreePath, "README.md"), "# Example\n", "utf8");
    await execFileAsync("git", ["init"], { cwd: worktreePath });
    const tools = createRunToolContext(worktreePath);

    const commands = ["pwd", "ls", "git status -sb", "git branch --show-current", "git diff HEAD", "rg Example README.md"];

    for (const command of commands) {
      const result = await tools.executeTool({
        id: `shell-${command}`,
        name: "run_shell",
        arguments: { command },
      });

      expect((result.metadata as { command?: string }).command).toBe(command);
      expect(result.content).not.toContain("Command is not allowed");
    }
  });

  it("allows default shell commands for gradle validation, text search/read, path listing, and npm run", async () => {
    const worktreePath = await makeTempDir();
    await mkdir(join(worktreePath, "build", "reports", "tests", "test", "classes"), { recursive: true });
    await writeFile(join(worktreePath, "README.md"), "# Example\nsecond line\n", "utf8");
    await writeFile(join(worktreePath, "package.json"), '{"scripts":{"check":"echo ok"}}\n', "utf8");
    const tools = createRunToolContext(worktreePath);

    const commands = [
      process.platform === "win32" ? ".\\gradlew.bat test --tests ExampleTest" : "./gradlew test --tests ExampleTest",
      process.platform === "win32" ? ".\\gradlew build" : "./gradlew build",
      process.platform === "win32" ? ".\\gradlew check" : "./gradlew check",
      "Select-String Example README.md",
      "ls build/reports/tests/test/classes",
      "cat README.md",
      "Get-Content README.md",
      "npm run check -- --watch=false",
    ];

    for (const command of commands) {
      const result = await tools.executeTool({
        id: `shell-default-${command}`,
        name: "run_shell",
        arguments: { command },
      });

      expect((result.metadata as { command?: string }).command).toBe(command);
      expect(result.content).not.toContain("Command is not allowed");
    }
  });

  it("allows common pnpm, bun, eslint, and Maven commands by default", async () => {
    const allowedCommands = compileShellAllowlistRegExes(undefined);

    const commands = [
      "pnpm install",
      "pnpm i --frozen-lockfile",
      "pnpm ci",
      "pnpm add react",
      "pnpm remove lodash",
      "pnpm audit",
      "pnpm why react",
      "pnpm build",
      "pnpm run dev -- --host 127.0.0.1",
      "pnpm run lint -- --max-warnings 0",
      "pnpm exec eslint . --fix",
      "pnpm dlx eslint . --cache",
      "bun install",
      "bun ci",
      "bun add react",
      "bun remove lodash",
      "bun pm ls",
      "bun test --timeout 10000",
      "bun run build",
      "bun run lint",
      "bun run dev",
      "bunx eslint . --max-warnings 0",
      "eslint . --fix --cache",
      "mvn clean test",
      "mvn -q -DskipTests package",
      "mvn verify",
      "mvn dependency:tree",
      "mvn checkstyle:check",
      "mvn spotbugs:check",
      process.platform === "win32" ? ".\\mvnw.cmd test" : "./mvnw test",
    ];

    for (const command of commands) {
      expect(allowedCommands.some((pattern) => pattern.test(command))).toBe(true);
    }
  });

  it("does not allow arbitrary pnpm commands or git diff --output by default", () => {
    const allowedCommands = compileShellAllowlistRegExes(undefined);
    const blocked = [
      "pnpm dlx some-package",
      "pnpm exec node -e 1",
      "pnpm publish",
      "pnpm exec rm -rf .",
      "git diff --output out.txt",
      "git diff HEAD --output ../outside.txt",
    ];
    for (const command of blocked) {
      expect(allowedCommands.some((pattern) => pattern.test(command)), command).toBe(false);
    }
    expect(allowedCommands.some((pattern) => pattern.test("git diff --stat HEAD~1"))).toBe(true);
    expect(allowedCommands.some((pattern) => pattern.test("pnpm run test:unit"))).toBe(true);
  });

  it("does not allow Maven deploy commands by default", async () => {
    const allowedCommands = compileShellAllowlistRegExes(undefined);

    expect(allowedCommands.some((pattern) => pattern.test("mvn deploy"))).toBe(false);
    expect(allowedCommands.some((pattern) => pattern.test("mvn clean deploy site-deploy"))).toBe(false);
  });

  it("allows regex alternation inside quoted or escaped shell arguments", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath, "code", undefined, ["^echo .*$"]);

    const commands = [
      'echo "TODO|FIXME"',
      'echo "TODO\\|FIXME"',
    ];

    for (const command of commands) {
      const result = await tools.executeTool({
        id: `shell-regex-${command}`,
        name: "run_shell",
        arguments: { command },
      });

      expect(result.ok).toBe(true);
      expect(result.content).toContain("TODO");
      expect(result.content).not.toContain("Shell command contains disallowed operators.");
    }
  });

  it("still blocks unsafe shell commands", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);

    const result = await tools.executeTool({
      id: "shell-blocked",
      name: "run_shell",
      arguments: { command: "git checkout main" },
    });

    expect(result.ok).toBe(false);
    expect(result.content).toContain("Command is not allowed");
  });

  it("still blocks real shell composition operators outside quoted arguments", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath, "code", undefined, [".*"]);

    const commands = [
      "grep -R TODO -n . || true",
      "cat README.md | grep TODO",
      "echo hi > out.txt",
      "echo $(pwd)",
    ];

    for (const command of commands) {
      const result = await tools.executeTool({
        id: `shell-composed-${command}`,
        name: "run_shell",
        arguments: { command },
      });

      expect(result.ok).toBe(false);
      expect(result.content).toContain("Shell command contains disallowed operators.");
    }
  });

  it("blocks shell scanner bypasses including newlines, single &, quoted substitutions, and quote escapes", async () => {
    const universalBypasses = [
      "cat README.md\nwhoami",
      "cat README.md\r\nwhoami",
      "cat README.md & whoami",
      'cat "$(whoami)"',
      'cat "`whoami`"',
      "cat 'foo\\' ; id",
      'cat "unclosed',
    ];

    for (const command of universalBypasses) {
      expect(findDisallowedShellOperator(command, "linux"), `linux: ${command}`).not.toBeNull();
      expect(findDisallowedShellOperator(command, "win32"), `win32: ${command}`).not.toBeNull();
      await expect(authorizeShellCommand(command, {})).rejects.toThrow("Shell command contains disallowed operators.");
    }

    // PowerShell treats backslash as literal inside and outside double quotes.
    expect(findDisallowedShellOperator('cat "foo\\" ; calc', "win32")).not.toBeNull();
    expect(findDisallowedShellOperator("cat foo\\; calc", "win32")).not.toBeNull();
    // PowerShell backtick escape inside double quotes is also blocked.
    expect(findDisallowedShellOperator('cat "`" ; calc"', "win32")).not.toBeNull();
    // PowerShell treats Unicode curly quotes interchangeably with ASCII quotes.
    expect(findDisallowedShellOperator('ls "a\u201d; calc \u201cb"', "win32")).not.toBeNull();
    expect(findDisallowedShellOperator("ls 'a\u2019; calc \u2018b'", "win32")).not.toBeNull();
    expect(findDisallowedShellOperator("ls \u201cfoo\u201d; calc", "win32")).not.toBeNull();
    expect(findDisallowedShellOperator('rg "don\u2019t" src', "win32")).toBeNull();
    // On POSIX, escaped double-quote leaving a dangling quote is also rejected.
    expect(findDisallowedShellOperator('cat "foo\\" ; id', "linux")).not.toBeNull();
    // PowerShell grouping expressions, array subexpressions, and script blocks are blocked on win32.
    expect(findDisallowedShellOperator("cat (whoami)", "win32")).not.toBeNull();
    expect(findDisallowedShellOperator("ls @(whoami)", "win32")).not.toBeNull();
    expect(findDisallowedShellOperator("Get-Content (Get-Date)", "win32")).not.toBeNull();
    expect(findDisallowedShellOperator("cat {whoami}", "win32")).not.toBeNull();
    expect(findDisallowedShellOperator("rg $'\\x2d\\x2dpre' sh README.md", "linux")).not.toBeNull();
    expect(findDisallowedShellOperator('rg $"--pre" sh README.md', "linux")).not.toBeNull();
    expect(findDisallowedShellOperator("rg $'\\x2d\\x2dpre' sh README.md", "win32")).not.toBeNull();
    // Quoted grouping characters stay allowed (e.g. regex patterns passed to rg).
    expect(findDisallowedShellOperator('rg "(foo|bar)" src', "win32")).toBeNull();
    // Legitimate quoted strings and escaped sequences stay allowed.
    expect(findDisallowedShellOperator('echo "TODO|FIXME"', "win32")).toBeNull();
    expect(findDisallowedShellOperator('echo "TODO\\|FIXME"', "linux")).toBeNull();
    expect(findDisallowedShellOperator(".\\mvnw.cmd test", "win32")).toBeNull();
  });

  it("requires approval for rg --pre and --pre-glob while still allowlisting normal rg searches", async () => {
    await expect(authorizeShellCommand('rg --pretty "(foo|bar)" src', {})).resolves.toBeUndefined();
    await expect(authorizeShellCommand('rg "foo$" src', {})).resolves.toBeUndefined();
    await expect(authorizeShellCommand("rg 'foo$' src", {})).resolves.toBeUndefined();
    await expect(authorizeShellCommand('rg "a{2,3}" src', {})).resolves.toBeUndefined();

    // ANSI-C / locale quoting is blocked outright as a disallowed shell operator.
    await expect(authorizeShellCommand("rg $'\\x2d\\x2dpre' sh README.md", {})).rejects.toThrow("disallowed operators");
    await expect(authorizeShellCommand('rg $"--pre" sh README.md', {})).rejects.toThrow("disallowed operators");

    const blockedRgCommands = [
      "rg --pre sh README.md",
      "rg --pre=sh README.md",
      'rg "--pre" sh README.md',
      "rg --p'r'e sh README.md",
      "rg --pre-glob '*.txt' README.md",
      "rg -e -- --p'r'e=sh README.md",
      'rg -e -- "--pre=sh" README.md',
      "rg --regexp -- --p'r'e-glob='*.txt' README.md",
      "rg $PRE sh README.md",
      'rg "--p${x}re" sh README.md',
    ];
    for (const command of blockedRgCommands) {
      let asked = false;
      await expect(
        authorizeShellCommand(command, {
          requestShellApproval: async () => {
            asked = true;
            return "deny";
          },
        }),
      ).rejects.toThrow("Command was denied by the user");
      expect(asked, command).toBe(true);
    }

    // PowerShell curly quotes must be tokenized like ASCII quotes on win32 so --pre cannot be smuggled.
    expect(hasDisallowedRgPreFlag("rg \u201c--pre=calc\u201d \u201ca|b\u201d src", "win32")).toBe(true);
    expect(hasDisallowedRgPreFlag("rg \u2018--pre\u2019 calc src", "win32")).toBe(true);
    expect(hasDisallowedRgPreFlag("rg --p\u2018r\u2019e=calc src", "win32")).toBe(true);
    expect(hasDisallowedRgPreFlag("rg \u201c$PRE\u201d src", "win32")).toBe(true);
    expect(hasDisallowedRgPreFlag("rg \u201ca|b\u201d src", "win32")).toBe(false);
    // POSIX shells treat curly quotes as literal characters, not quote delimiters.
    expect(hasDisallowedRgPreFlag("rg \u201c--pre=calc\u201d src", "linux")).toBe(false);
  });

  it("bypasses shell allowlist, approval, and composition checks when YOLO mode is enabled", async () => {
    const worktreePath = await makeTempDir();
    let approvalRequests = 0;
    const tools = createRunToolContext(
      worktreePath,
      "code",
      async () => {
        approvalRequests += 1;
        return "deny";
      },
      undefined,
      undefined,
      undefined,
      { yoloMode: true },
    );

    const result = await tools.executeTool({
      id: "shell-yolo",
      name: "run_shell",
      arguments: { command: "echo yolo; echo mode" },
    });

    expect(result.ok).toBe(true);
    expect(result.content).toContain("yolo");
    expect(result.content).toContain("mode");
    expect(approvalRequests).toBe(0);
  });

  it("explains how to fix shell commands with disallowed operators", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath);

    const result = await tools.executeTool({
      id: "shell-disallowed-operators",
      name: "run_shell",
      arguments: { command: "cd repo && ./gradlew test -q" },
    });

    expect(result.ok).toBe(false);
    expect(result.content).toContain("Shell command contains disallowed operators.");
    expect(result.content).toContain("do not use cd");
    expect(result.content).toContain("BuildWarden already runs run_shell from the workspace root");
  });

  it("returns a friendly missing-directory error for list_files", async () => {
    const worktreePath = await makeTempDir();
    await mkdir(join(worktreePath, "src", "main", "resources", "db"), { recursive: true });
    await writeFile(join(worktreePath, "src", "main", "resources", "db", "README.md"), "# db\n", "utf8");
    const tools = createRunToolContext(worktreePath);

    const result = await tools.executeTool({
      id: "list-missing-dir",
      name: "list_files",
      arguments: { path: "src/main/resources/db/changelog" },
    });

    expect(result.ok).toBe(false);
    expect(result.content).toContain("Directory not found in the run workspace");
    expect(result.content).toContain("Paths must be relative to the workspace root");
    expect(result.content).toContain("call list_files on . or a confirmed parent directory before retrying");
    expect(result.content).toContain("Nearest existing parent: src/main/resources/db");
    expect(result.content).toContain("src/main/resources/db/README.md");
  });

  it("allows shell commands that match user-configured extra allowlist patterns", async () => {
    const worktreePath = await makeTempDir();
    await execFileAsync("git", ["init"], { cwd: worktreePath });
    const extra = ["^git rev-parse --is-inside-work-tree$"];
    const tools = createRunToolContext(worktreePath, "code", undefined, extra);

    const result = await tools.executeTool({
      id: "shell-extra",
      name: "run_shell",
      arguments: { command: "git rev-parse --is-inside-work-tree" },
    });

    expect(result.ok).toBe(true);
    expect(result.content).not.toContain("Command is not allowed");
  });

  it("sets CI=true for agent run_shell child processes", async () => {
    const worktreePath = await makeTempDir();
    const previousCi = process.env.CI;
    delete process.env.CI;
    try {
      const command = process.platform === "win32" ? "Write-Output $env:CI" : "printf $CI";
      const tools = createRunToolContext(worktreePath, "code", undefined, [".*"]);

      const result = await tools.executeTool({
        id: "shell-ci",
        name: "run_shell",
        arguments: { command },
      });

      expect(result.ok).toBe(true);
      expect(result.content).toBe("true");
    } finally {
      if (previousCi === undefined) {
        delete process.env.CI;
      } else {
        process.env.CI = previousCi;
      }
    }
  });

  it("can request user approval for shell commands outside the default allowlist", async () => {
    const worktreePath = await makeTempDir();
    const tools = createRunToolContext(worktreePath, "code", async (command) => {
      expect(command).toBe("git checkout main");
      return "allow-once";
    });

    const result = await tools.executeTool({
      id: "shell-approved",
      name: "run_shell",
      arguments: { command: "git checkout main" },
    });

    expect(result.content).not.toContain("Command is not allowed");
    expect((result.metadata as { command?: string }).command).toBe("git checkout main");
  });

});
