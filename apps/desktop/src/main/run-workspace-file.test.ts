import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRunWorkspaceFileReference } from "@buildwarden/shared";
import { isPathInsideRoot, readRunWorkspaceFileForPreview } from "./run-workspace-file";

const fsMocks = vi.hoisted(() => ({
  beforeOpen: null as null | ((path: string) => Promise<void>),
  /** The most bytes one read returns, as a network drive may do before the end of the file. */
  readChunkBytes: null as number | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const hook = fsMocks.beforeOpen;
      fsMocks.beforeOpen = null;
      if (hook) await hook(String(args[0]));
      const handle = await actual.open(...args);
      const chunk = fsMocks.readChunkBytes;
      if (chunk === null) return handle;
      const read = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => ReturnType<typeof handle.read>;
      return Object.assign(handle, {
        read: (buffer: Buffer, offset: number, length: number, position: number) => read(buffer, offset, Math.min(length, chunk), position),
      });
    },
  };
});

const tempDirs: string[] = [];

const makeTempDir = async () => {
  const path = await mkdtemp(join(tmpdir(), "buildwarden-run-file-"));
  tempDirs.push(path);
  return path;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("run workspace file references", () => {
  it("parses common line and column suffixes", () => {
    expect(parseRunWorkspaceFileReference("src/App.tsx:42")).toEqual({
      path: "src/App.tsx",
      line: 42,
      column: null,
    });
    expect(parseRunWorkspaceFileReference("src/App.tsx:42:7")).toEqual({
      path: "src/App.tsx",
      line: 42,
      column: 7,
    });
    expect(parseRunWorkspaceFileReference("src/App.tsx#L42C7")).toEqual({
      path: "src/App.tsx",
      line: 42,
      column: 7,
    });
  });

  it("keeps Windows drive letters as part of the path", () => {
    expect(parseRunWorkspaceFileReference("C:\\repo\\src\\App.tsx:42")).toEqual({
      path: "C:\\repo\\src\\App.tsx",
      line: 42,
      column: null,
    });
  });

  it("normalizes browser-style Windows absolute href paths", () => {
    expect(parseRunWorkspaceFileReference("/C:/repo/src/App.tsx:42")).toEqual({
      path: "C:/repo/src/App.tsx",
      line: 42,
      column: null,
    });
  });

  it("ignores external URLs", () => {
    expect(parseRunWorkspaceFileReference("https://example.com/src/App.tsx")).toBeNull();
    expect(parseRunWorkspaceFileReference("mailto:dev@example.com")).toBeNull();
  });
});

describe("run workspace file guard", () => {
  it("accepts paths inside the workspace and rejects parent traversal", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "example.ts"), "one\ntwo\n", "utf8");

    expect(isPathInsideRoot(root, join(root, "src", "example.ts"))).toBe(true);
    expect(isPathInsideRoot(root, resolve(root, "..", "outside.ts"))).toBe(false);

    const ok = await readRunWorkspaceFileForPreview({ workspacePath: root, requestedPath: "src/example.ts:2" });
    expect(ok.unavailableReason).toBeUndefined();
    expect(ok.path).toBe("src/example.ts");
    expect(ok.content).toBe("one\ntwo\n");
    expect(ok.line).toBe(2);

    if (/^[A-Za-z]:[\\/]/.test(root)) {
      const browserStyleAbsolute = `/${join(root, "src", "example.ts").replace(/\\/g, "/")}:2`;
      const absoluteOk = await readRunWorkspaceFileForPreview({ workspacePath: root, requestedPath: browserStyleAbsolute });
      expect(absoluteOk.unavailableReason).toBeUndefined();
      expect(absoluteOk.path).toBe("src/example.ts");
      expect(absoluteOk.content).toBe("one\ntwo\n");
      expect(absoluteOk.line).toBe(2);
    }

    const outside = await readRunWorkspaceFileForPreview({ workspacePath: root, requestedPath: "../outside.ts" });
    expect(outside.unavailableReason).toBe("outside-workspace");
    expect(outside.content).toBeNull();
  });

  it("shows only the bytes read when the file shrinks after its size was taken", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "log.txt"), "a much longer first version\n", "utf8");
    fsMocks.beforeOpen = (path) => writeFile(path, "short\n", "utf8");

    const result = await readRunWorkspaceFileForPreview({ workspacePath: root, requestedPath: "log.txt" });

    expect(result.unavailableReason).toBeUndefined();
    expect(result.content).toBe("short\n");
    expect(result.sizeBytes).toBe(6);
    expect(result.truncated).toBe(false);
  });

  it("reads on when one read returns fewer bytes before the end of the file", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "notes.txt"), "first line\nsecond line\n", "utf8");
    fsMocks.readChunkBytes = 5;

    try {
      const result = await readRunWorkspaceFileForPreview({ workspacePath: root, requestedPath: "notes.txt" });

      expect(result.content).toBe("first line\nsecond line\n");
      expect(result.sizeBytes).toBe(23);
      expect(result.truncated).toBe(false);
    } finally {
      fsMocks.readChunkBytes = null;
    }
  });

  it("returns structured unavailable reasons", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, "src"), { recursive: true });

    const missing = await readRunWorkspaceFileForPreview({ workspacePath: root, requestedPath: "src/missing.ts" });
    expect(missing.unavailableReason).toBe("not-found");

    const directory = await readRunWorkspaceFileForPreview({ workspacePath: root, requestedPath: "src" });
    expect(directory.unavailableReason).toBe("directory");

    const missingWorkspace = await readRunWorkspaceFileForPreview({
      workspacePath: join(root, "missing-workspace"),
      requestedPath: "src/missing.ts",
    });
    expect(missingWorkspace.unavailableReason).toBe("workspace-unavailable");

    await writeFile(join(root, "src", "binary.bin"), Buffer.from([0x62, 0x00, 0x69, 0x6e]));
    const binary = await readRunWorkspaceFileForPreview({ workspacePath: root, requestedPath: "src/binary.bin" });
    expect(binary.unavailableReason).toBe("binary");
  });
});
