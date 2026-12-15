import { join } from "node:path";
import { listProcesses, listProcessesFromWarmHost, prewarmProcessList, WindowsProcessListHost } from "@buildwarden/agent-runtime";
import { describe, expect, it } from "vitest";

const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

describe.runIf(process.platform === "win32")("Windows process list host", () => {
  it("answers repeated lists from one warm PowerShell", async () => {
    const host = new WindowsProcessListHost(powershell, "Write-Output ('pid=' + $PID)", 10_000);
    try {
      host.prewarm();
      const [first, second] = await Promise.all([host.list(), host.list()]);
      expect(first?.trim()).toMatch(/^pid=\d+$/);
      expect(second?.trim()).toBe(first?.trim());
    } finally {
      host.close();
    }
  }, 20_000);

  it("starts a fresh host after one was closed", async () => {
    const host = new WindowsProcessListHost(powershell, "Write-Output 'ok'", 10_000);
    try {
      expect((await host.list())?.trim()).toBe("ok");
      host.close();
      expect((await host.list())?.trim()).toBe("ok");
    } finally {
      host.close();
    }
  }, 20_000);

  it("lists this process through the shared host", async () => {
    prewarmProcessList();
    // The host alone, so a broken warm-up or reply cannot hide behind the one-shot fallback.
    const fromHost = await listProcessesFromWarmHost();
    expect(fromHost?.some((entry) => entry.pid === process.pid && entry.ppid > 0 && entry.name.length > 0)).toBe(true);
    const processes = await listProcesses();
    expect(processes?.some((entry) => entry.pid === process.pid && entry.ppid > 0)).toBe(true);
    const again = await listProcesses();
    expect(again?.some((entry) => entry.pid === process.pid)).toBe(true);
  }, 30_000);
});
