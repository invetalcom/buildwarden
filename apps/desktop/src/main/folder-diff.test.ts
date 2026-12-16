import { mkdtemp, mkdir, readFile, writeFile, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { createFolderSnapshot, deleteFolderSnapshot, diffFolderAgainstSnapshot, summarizeFolderAgainstSnapshot } from "./folder-diff";

const tempDirs: string[] = [];

const makeTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "buildwarden-folder-diff-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("folder diff snapshots", () => {
  it("reports changed, created, and deleted text files", async () => {
    const workspacePath = await makeTempDir();
    const snapshotsRoot = await makeTempDir();
    await mkdir(join(workspacePath, "src"), { recursive: true });
    await writeFile(join(workspacePath, "README.md"), "hello\n", "utf8");
    await writeFile(join(workspacePath, "binary.bin"), Buffer.from([0, 1, 2]));
    await writeFile(join(workspacePath, "src", "old.ts"), "export const oldValue = 1;\n", "utf8");

    await createFolderSnapshot({ runId: "run-1", workspacePath, snapshotsRoot });
    await writeFile(join(workspacePath, "README.md"), "hello\nworld\n", "utf8");
    await writeFile(join(workspacePath, "binary.bin"), Buffer.from([0, 1, 3]));
    await writeFile(join(workspacePath, "src", "new.ts"), "export const newValue = 2;\n", "utf8");
    await rm(join(workspacePath, "src", "old.ts"));

    const result = await diffFolderAgainstSnapshot({ runId: "run-1", workspacePath, snapshotsRoot });

    expect(result.missingSnapshot).toBe(false);
    expect(result.diff).toContain("README.md");
    expect(result.diff).toContain("+world");
    expect(result.diff).toContain("src/new.ts");
    expect(result.diff).toContain("src/old.ts");
    expect(result.diff).toContain("-export const oldValue = 1;");

    const summary = await summarizeFolderAgainstSnapshot({ runId: "run-1", workspacePath, snapshotsRoot });
    expect(summary.missingSnapshot).toBe(false);
    expect(summary.summary.files.map((file) => file.path)).toEqual(["binary.bin", "README.md", "src/new.ts", "src/old.ts"]);
    expect(summary.summary.files.find((file) => file.path === "binary.bin")).toEqual({
      path: "binary.bin",
      additions: null,
      deletions: null,
    });
    expect(summary.summary.totalAdditions).toBe(2);
    expect(summary.summary.totalDeletions).toBe(1);
  });

  it("trusts the snapshot for files whose size and modification time are unchanged", async () => {
    const workspacePath = await makeTempDir();
    const snapshotsRoot = await makeTempDir();
    const stamped = join(workspacePath, "stamped.txt");
    const touched = join(workspacePath, "touched.txt");
    await writeFile(stamped, "aaaa\n", "utf8");
    await writeFile(touched, "cccc\n", "utf8");
    await utimes(stamped, 1_700_000_000, 1_700_000_000);
    await utimes(touched, 1_700_000_000, 1_700_000_000);

    await createFolderSnapshot({ runId: "run-3", workspacePath, snapshotsRoot });
    // Same size and the same stamp: the scan does not read the file again, like Git's stat check.
    await writeFile(stamped, "bbbb\n", "utf8");
    await utimes(stamped, 1_700_000_000, 1_700_000_000);
    await writeFile(touched, "dddd\n", "utf8");
    await utimes(touched, 1_700_000_100, 1_700_000_100);

    const result = await diffFolderAgainstSnapshot({ runId: "run-3", workspacePath, snapshotsRoot });
    expect(result.diff).not.toContain("stamped.txt");
    expect(result.diff).toContain("+dddd");
    const summary = await summarizeFolderAgainstSnapshot({ runId: "run-3", workspacePath, snapshotsRoot });
    expect(summary.summary.files).toEqual([{ path: "touched.txt", additions: 1, deletions: 1 }]);
  });

  it("returns a missing-snapshot result after snapshot cleanup", async () => {
    const workspacePath = await makeTempDir();
    const snapshotsRoot = await makeTempDir();
    await writeFile(join(workspacePath, "README.md"), "hello\n", "utf8");

    await createFolderSnapshot({ runId: "run-2", workspacePath, snapshotsRoot });
    await deleteFolderSnapshot(snapshotsRoot, "run-2");

    await expect(readFile(join(snapshotsRoot, "run-2", "manifest.json"), "utf8")).rejects.toThrow();
    const result = await diffFolderAgainstSnapshot({ runId: "run-2", workspacePath, snapshotsRoot });
    expect(result).toEqual({ diff: "", missingSnapshot: true });
    const summary = await summarizeFolderAgainstSnapshot({ runId: "run-2", workspacePath, snapshotsRoot });
    expect(summary).toEqual({
      summary: { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0 },
      missingSnapshot: true,
    });
  });
});
