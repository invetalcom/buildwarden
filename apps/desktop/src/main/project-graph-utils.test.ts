import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readProjectSourceCandidates } from "@buildwarden/git-service";
import { buildDependencyGraphSnapshotForProjectGraph, gitGraphSources, listDependencySourceFilesForProjectGraph } from "./project-graph-utils";

const tempDirs: string[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" }).trim();

const makeTempDir = async () => {
  const path = await mkdtemp(join(tmpdir(), "buildwarden-project-graph-"));
  tempDirs.push(path);
  return path;
};

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const makeGitRepo = async () => {
  // Isolate fixture writes and the Git service's reads from the caller's checkout.
  for (const key of Object.keys(process.env)) {
    if (/^GIT_(DIR|COMMON_DIR|WORK_TREE|IMPLICIT_WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  const repo = await makeTempDir();
  git(repo, "init", "-q");
  return repo;
};

describe("project graph utils", () => {
  it("honors Git exclusions while including untracked sources", async () => {
    const repoPath = await makeGitRepo();
    await writeFile(join(repoPath, ".gitignore"), "ignored.ts\n");
    await writeFile(join(repoPath, "ignored.ts"), "");
    await writeFile(join(repoPath, "source.ts"), "");
    const sources = gitGraphSources(repoPath, await readProjectSourceCandidates(repoPath));
    expect(sources).toEqual(["source.ts"]);
    expect(buildDependencyGraphSnapshotForProjectGraph(repoPath, sources).modules).toHaveLength(1);
  });

  it("resolves imports into initialized submodules and skips empty checkouts", async () => {
    const repo = await makeGitRepo();
    const lib = join(repo, "lib");
    await mkdir(lib);
    git(lib, "init", "-q");
    await writeFile(join(lib, "dep.ts"), "export const dep = 1;");
    git(lib, "add", "dep.ts");
    git(lib, "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "Add dep");
    const hash = git(lib, "rev-parse", "HEAD");
    for (const path of ["lib", "empty"]) git(repo, "update-index", "--add", "--cacheinfo", `160000,${hash},${path}`);
    await mkdir(join(repo, "empty"));
    await writeFile(join(repo, "main.ts"), 'import { dep } from "./lib/dep";');
    await writeFile(join(lib, ".gitignore"), "ignored.ts\n");
    await writeFile(join(lib, "ignored.ts"), "");
    await writeFile(join(lib, "new file.ts"), "");

    const sources = gitGraphSources(repo, await readProjectSourceCandidates(repo));
    expect(sources).toEqual(["lib/dep.ts", "lib/new file.ts", "main.ts"]);
    const { modules } = buildDependencyGraphSnapshotForProjectGraph(repo, sources);
    expect(modules.find((module) => module.source === "main.ts")?.dependencies).toEqual([{ resolved: "lib/dep.ts" }]);
  });

  it("collects Java files and resolves package imports", async () => {
    const repoPath = await makeTempDir();
    await mkdir(join(repoPath, "src", "main", "java", "com", "example", "service"), { recursive: true });
    await writeFile(
      join(repoPath, "src", "main", "java", "com", "example", "Application.java"),
      "package com.example;\nimport com.example.service.UserService;\npublic class Application {}\n",
      "utf8",
    );
    await writeFile(
      join(repoPath, "src", "main", "java", "com", "example", "service", "UserService.java"),
      "package com.example.service;\npublic class UserService {}\n",
      "utf8",
    );

    const sourceFiles = listDependencySourceFilesForProjectGraph(repoPath);
    const snapshot = buildDependencyGraphSnapshotForProjectGraph(repoPath);

    expect(sourceFiles).toContain("src/main/java/com/example/Application.java");
    expect(sourceFiles).toContain("src/main/java/com/example/service/UserService.java");
    expect(snapshot.modules.find((module) => module.source.endsWith("Application.java"))?.dependencies).toContainEqual({
      resolved: "src/main/java/com/example/service/UserService.java",
    });
  });

  it("collects Go files and resolves local module imports", async () => {
    const repoPath = await makeTempDir();
    await mkdir(join(repoPath, "internal", "handler"), { recursive: true });
    await writeFile(join(repoPath, "go.mod"), "module example.com/demo\n\ngo 1.22\n", "utf8");
    await writeFile(
      join(repoPath, "main.go"),
      'package main\n\nimport "example.com/demo/internal/handler"\n\nfunc main() { handler.Handle() }\n',
      "utf8",
    );
    await writeFile(join(repoPath, "internal", "handler", "handler.go"), "package handler\n\nfunc Handle() {}\n", "utf8");

    const snapshot = buildDependencyGraphSnapshotForProjectGraph(repoPath);

    expect(snapshot.modules.find((module) => module.source === "main.go")?.dependencies).toContainEqual({
      resolved: "internal/handler/handler.go",
    });
  });

  it("collects Python files and resolves package imports from src layout", async () => {
    const repoPath = await makeTempDir();
    await mkdir(join(repoPath, "src", "app", "services"), { recursive: true });
    await writeFile(join(repoPath, "src", "app", "__init__.py"), "", "utf8");
    await writeFile(
      join(repoPath, "src", "app", "main.py"),
      "from app.services import worker\nworker.run()\n",
      "utf8",
    );
    await writeFile(join(repoPath, "src", "app", "services", "worker.py"), "def run():\n    return True\n", "utf8");

    const snapshot = buildDependencyGraphSnapshotForProjectGraph(repoPath);

    expect(snapshot.modules.find((module) => module.source === "src/app/main.py")?.dependencies).toContainEqual({
      resolved: "src/app/services/worker.py",
    });
  });

  it("collects Rust files and resolves module declarations and crate uses", async () => {
    const repoPath = await makeTempDir();
    await mkdir(join(repoPath, "src", "service"), { recursive: true });
    await writeFile(join(repoPath, "src", "main.rs"), "mod service;\nuse crate::service::worker;\nfn main() {}\n", "utf8");
    await writeFile(join(repoPath, "src", "service", "mod.rs"), "pub mod worker;\n", "utf8");
    await writeFile(join(repoPath, "src", "service", "worker.rs"), "pub fn run() {}\n", "utf8");

    const snapshot = buildDependencyGraphSnapshotForProjectGraph(repoPath);
    const mainModule = snapshot.modules.find((module) => module.source === "src/main.rs");

    expect(mainModule?.dependencies).toContainEqual({ resolved: "src/service/mod.rs" });
    expect(mainModule?.dependencies).toContainEqual({ resolved: "src/service/worker.rs" });
  });
});
