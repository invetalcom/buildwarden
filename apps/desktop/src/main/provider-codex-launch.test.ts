import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCodexProcessLaunch } from "../../../../packages/provider-codex-cli/src/configuration";
import { spawnCodexProcess, terminateCodexProcess } from "../../../../packages/provider-codex-cli/src/process-scope";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Codex CLI launch", () => {
  it("starts the command directly outside Windows and for a Windows .exe", () => {
    expect(resolveCodexProcessLaunch("/opt/my tools/codex", ["app-server"], "linux"))
      .toEqual({ command: "/opt/my tools/codex", args: ["app-server"], windowsVerbatimArguments: false });
    expect(resolveCodexProcessLaunch("C:\\Program Files\\Codex\\codex.EXE", ["--version"], "win32"))
      .toEqual({ command: "C:\\Program Files\\Codex\\codex.EXE", args: ["--version"], windowsVerbatimArguments: false });
  });

  it("quotes a shim path with spaces and every argument on Windows", () => {
    expect(resolveCodexProcessLaunch("C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\codex.cmd", ["-c", "a=b", "app-server"], "win32", "cmd.exe"))
      .toEqual({
        command: "cmd.exe",
        args: ["/d", "/c", "call \"C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\codex.cmd\" \"-c\" \"a=b\" \"app-server\""],
        windowsVerbatimArguments: true,
      });
    expect(resolveCodexProcessLaunch("codex", ["--version"], "win32", "cmd.exe").args).toEqual(["/d", "/c", "call \"codex\" \"--version\""]);
  });

  it("refuses characters cmd would expand or end a quoted part on", () => {
    for (const command of ["C:\\a\"b\\codex.cmd", "C:\\%PATH%\\codex.cmd", "C:\\a!b\\codex.cmd", "codex\r\nother"]) {
      expect(() => resolveCodexProcessLaunch(command, [], "win32"), command).toThrow("cannot contain");
    }
  });

  it.runIf(process.platform === "win32")("runs a .cmd shim from a folder whose name has a space", async () => {
    const root = await mkdtemp(join(tmpdir(), "bw-codex-launch-"));
    directories.push(root);
    const folder = join(root, "Jane Doe");
    await mkdir(folder);
    const shim = join(folder, "codex.cmd");
    await writeFile(shim, "@echo started %*\r\n");

    const child = spawnCodexProcess(shim, ["-c", "shell_environment_policy.inherit=all", "--version"], { cwd: root });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
    await terminateCodexProcess(child);

    expect(exitCode).toBe(0);
    expect(output).toContain("started");
    expect(output).toContain("shell_environment_policy.inherit=all");
  });
});
