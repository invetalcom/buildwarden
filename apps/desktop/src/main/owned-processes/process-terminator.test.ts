import { execFile } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { createPlatformProcessTerminator } from "./process-terminator";

vi.mock("node:child_process", () => ({
  execFile: vi.fn((_file: string, _args: string[], _options: unknown, callback: (error: Error | null) => void) => callback(null)),
}));

describe("createPlatformProcessTerminator", () => {
  it("ends the children of a process on Windows unless only that process should end", async () => {
    const terminator = createPlatformProcessTerminator("win32");
    await terminator.forceExit([100, 200]);
    await terminator.forceExit([100], { onlyThese: true });

    const args = vi.mocked(execFile).mock.calls.map((call) => call[1]);
    expect(args).toEqual([["/F", "/T", "/PID", "100", "/PID", "200"], ["/F", "/PID", "100"]]);
  });
});
