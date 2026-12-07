import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsMock = vi.hoisted(() => ({ rmdirError: null as NodeJS.ErrnoException | null }));

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...actual,
    rmdir: async (path: string) => {
      if (fsMock.rmdirError) throw fsMock.rmdirError;
      return actual.rmdir(path);
    },
  };
});

const { removeEmptyDirectoryIfPossible } = await import("@buildwarden/git-service");

const roots: string[] = [];
afterEach(() => {
  fsMock.rmdirError = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "buildwarden-empty-root-"));
  roots.push(root);
  return root;
};

const errno = (code: string) => Object.assign(new Error(`${code}: rmdir failed`), { code });

describe("removeEmptyDirectoryIfPossible", () => {
  it("skips a root that still holds another worktree when the parent is not writable", async () => {
    const root = tempRoot();
    mkdirSync(join(root, "other-worktree"));
    fsMock.rmdirError = errno("EACCES");
    await expect(removeEmptyDirectoryIfPossible(root)).resolves.toBe(false);
  });

  it("reports an empty root that cannot be removed", async () => {
    const root = tempRoot();
    fsMock.rmdirError = errno("EPERM");
    await expect(removeEmptyDirectoryIfPossible(root)).rejects.toThrow("EPERM");
  });

  it("leaves a symlinked root and its target alone", async () => {
    const root = tempRoot();
    const target = join(root, "target");
    mkdirSync(target);
    const link = join(root, "link");
    symlinkSync(target, link, "junction");
    // POSIX rmdir refuses a symlink with ENOTDIR; Windows reports a junction differently, so the
    // error is simulated there.
    if (process.platform === "win32") fsMock.rmdirError = errno("ENOTDIR");
    await expect(removeEmptyDirectoryIfPossible(link)).resolves.toBe(false);
    expect(existsSync(target)).toBe(true);
  });

  it("removes an empty root", async () => {
    const root = tempRoot();
    const empty = join(root, "empty");
    mkdirSync(empty);
    await expect(removeEmptyDirectoryIfPossible(empty)).resolves.toBe(true);
  });
});
