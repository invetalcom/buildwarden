import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HarnessToolContext, RunUserInputAnswers, RunUserInputRequest } from "@buildwarden/shared";
import {
  buildClaudeCodeArgs,
  buildClaudeCanUseTool,
  buildClaudeOrchestrationMcpServer,
  buildClaudePrompt,
  buildClaudeSdkPrompt,
  buildClaudeResumeDialogHandler,
  claudeCodeSpawnOptions,
  ClaudeCodeProviderAdapter,
  ClaudeCodeShims,
  ClaudeModelUsageBreakdown,
  claudeTurnAggregateUsage,
  claudeTurnModelUsage,
  readClaudeSessionModelUsage,
  ClaudeSubagentTracker,
  getClaudeCodeAvailableModelsForVersion,
  mergeClaudeUsageUpdate,
  normalizeClaudeCodeModelId,
  parseClaudeCodeSupportedModels,
  parseClaudeCodeVersion,
  parseClaudeCodeStreamEvent,
  resolveClaudeCodeProcessLaunch,
  splitLaunchArgs,
  stopClaudeCodeShim,
} from "../../../../packages/provider-claude-code/src";

describe("ClaudeCodeProviderAdapter", () => {
  it.each(["WebFetch", "WebSearch", "mcp__external__lookup"])("asks before using %s in a chat", async (toolName) => {
    let answer!: (answers: RunUserInputAnswers) => void;
    const requestUserInput = vi.fn<(request: RunUserInputRequest) => Promise<RunUserInputAnswers>>(
      () => new Promise((resolve) => { answer = resolve; }),
    );
    const signal = new AbortController().signal;
    const canUseTool = buildClaudeCanUseTool({
      runId: "chat", cwd: ".", prompt: "Style", modelId: "sonnet", inputMode: "ask", isChat: true, signal, requestUserInput,
    });
    const input = { url: "https://example.com" };
    const result = canUseTool(toolName, input, { signal, suggestions: [], toolUseID: "tool", requestId: "request" });
    await vi.waitFor(() => expect(requestUserInput).toHaveBeenCalledOnce());
    expect(requestUserInput.mock.calls[0]?.[0].questions?.[0].question).toContain("https://example.com");
    answer({ approval: "Allow once" });
    await expect(result).resolves.toEqual({ behavior: "allow", updatedInput: input });
  });

  it.each(["Deny", "cancel"])("does not grant Claude web access after %s", async (answer) => {
    const controller = new AbortController();
    const canUseTool = buildClaudeCanUseTool({
      runId: "chat", cwd: ".", prompt: "Style", modelId: "sonnet", inputMode: "ask", isChat: true, signal: controller.signal,
      requestUserInput: async () => {
        if (answer === "cancel") controller.abort();
        return { approval: answer === "cancel" ? "Allow once" : answer };
      },
    });
    await expect(canUseTool("WebFetch", { url: "https://example.com" }, {
      signal: controller.signal, suggestions: [], toolUseID: "tool", requestId: "request",
    })).resolves.toMatchObject({ behavior: "deny" });
  });
  it("allows only advertised host tools on the owned MCP server in ask mode", async () => {
    const signal = new AbortController().signal;
    const canUseTool = buildClaudeCanUseTool({ runId: "r", cwd: ".", prompt: "inspect", modelId: "sonnet", inputMode: "ask", signal,
      toolContext: { tools: [{ name: "buildwarden_tasks_delegate", description: "Delegate", inputSchema: { type: "object" } }], executeTool: vi.fn() },
    });
    const options = { signal, suggestions: [], toolUseID: "call", requestId: "request" };
    await expect(canUseTool("mcp__buildwarden__buildwarden_tasks_delegate", {}, options)).resolves.toMatchObject({ behavior: "allow" });
    await expect(canUseTool("mcp__other__buildwarden_tasks_delegate", {}, options)).resolves.toMatchObject({ behavior: "deny" });
    await expect(canUseTool("mcp__buildwarden__buildwarden_unknown", {}, options)).resolves.toMatchObject({ behavior: "deny" });
  });
  it("denies Bash commands when no shell approval handler is supplied", async () => {
    const signal = new AbortController().signal;
    const canUseTool = buildClaudeCanUseTool({
      runId: "r", cwd: ".", prompt: "inspect", modelId: "sonnet", inputMode: "ask", isChat: true, signal,
    });
    const options = { signal, suggestions: [], toolUseID: "call-bash", requestId: "req-bash" };
    await expect(canUseTool("Bash", { command: "rm -rf /tmp/demo" }, options)).resolves.toMatchObject({ behavior: "deny" });
  });
  it("sends browser context and screenshots together as a structured SDK user message", async () => {
    const prompt = buildClaudeSdkPrompt({
      runId: "r", cwd: ".", prompt: "Fix this button", modelId: "sonnet", inputMode: "code", signal: new AbortController().signal,
      previousSessionId: "session-1",
      attachments: [{ fileName: "element.md", mimeType: "text/markdown", dataBase64: Buffer.from("Selected button: Save").toString("base64") }, { fileName: "element.jpg", mimeType: "image/jpeg", dataBase64: "aGVsbG8=" }],
    });
    expect(typeof prompt).not.toBe("string");
    if (typeof prompt === "string") throw new Error("Expected image input");
    const messages = [];
    for await (const message of prompt) messages.push(message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ session_id: "session-1", message: { role: "user", content: [{ type: "text", text: expect.stringContaining("Selected button: Save") }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "aGVsbG8=" } }] } });
  });
  it("rejects blank binary path overrides", () => {
    const adapter = new ClaudeCodeProviderAdapter();

    expect(() =>
      adapter.validateConfiguration({
        providerType: "claude-code",
        label: "Claude Code",
        apiKey: "",
        config: {
          claudeBinaryPath: "   ",
        },
      }),
    ).toThrow("Claude binary path cannot be blank when provided.");
  });

  it("accepts local CLI settings without an API key", () => {
    const adapter = new ClaudeCodeProviderAdapter();

    expect(() =>
      adapter.validateConfiguration({
        providerType: "claude-code",
        label: "Claude Code",
        apiKey: "",
        config: {
          claudeBinaryPath: "claude",
          claudeLaunchArgs: "--add-dir C:\\work\\shared",
        },
      }),
    ).not.toThrow();
  });

  it("launches Windows exe paths with spaces without routing them through cmd", () => {
    const binaryPath = "C:\\Program Files\\WindowsApps\\Claude_1.4758.0.0_x64__pzs8sxrjxfjjc\\app\\claude.exe";
    const launch = resolveClaudeCodeProcessLaunch(binaryPath, ["--version"]);

    if (process.platform === "win32") {
      expect(launch).toEqual({ command: binaryPath, args: ["--version"] });
    } else {
      expect(launch.command).toBe(binaryPath);
    }
  });

  it("routes Windows command shims through cmd with the full command quoted", () => {
    const binaryPath = "C:\\Program Files\\nodejs\\claude.cmd";
    const launch = resolveClaudeCodeProcessLaunch(binaryPath, ["--model", "claude-sonnet-4-5"]);

    if (process.platform === "win32") {
      expect(launch.command.toLowerCase()).toContain("cmd");
      expect(launch.args.at(-1)).toBe('""C:\\Program Files\\nodejs\\claude.cmd" "--model" "claude-sonnet-4-5""');
      expect(launch.windowsVerbatimArguments).toBe(true);
    } else {
      expect(launch.command).toBe(binaryPath);
    }
  });

  it.runIf(process.platform === "win32")("passes arguments with trailing backslashes and quotes intact through a shim", async () => {
    const dir = mkdtempSync(join(tmpdir(), "buildwarden-claude-shim-"));
    try {
      // A shim like npm's: it hands its arguments to node, which prints what it received.
      const script = join(dir, "print-args.js");
      writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));\n");
      const shim = join(dir, "claude.cmd");
      writeFileSync(shim, `@"${process.execPath}" "${script}" %*\r\n`);
      const args = ["--add-dir", "C:\\work dir\\", "--name", 'say "hi"\\', "--last"];
      const launch = resolveClaudeCodeProcessLaunch(shim, args);
      const output = await new Promise<string>((resolve, reject) => {
        execFile(launch.command, launch.args, { windowsVerbatimArguments: launch.windowsVerbatimArguments === true, windowsHide: true },
          (error, stdout) => (error ? reject(error) : resolve(stdout)));
      });
      expect(JSON.parse(output.trim())).toEqual(args);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("keeps %NAME% literal through a shim when NAME is set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "buildwarden-claude-shim-"));
    try {
      const script = join(dir, "print-args.js");
      writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));\n");
      const shim = join(dir, "claude.cmd");
      writeFileSync(shim, `@"${process.execPath}" "${script}" %*\r\n`);
      // The MCP configuration travels on the command line, headers included.
      const mcpConfig = JSON.stringify({ mcpServers: { review: { type: "http", url: "https://mcp.example", headers: { "X-Test": "%REVIEW_SENTINEL%", Quota: 'say "hi" 50%' } } } });
      const args = ["--mcp-config", mcpConfig, "%REVIEW_SENTINEL%", "C:\\dir\\%REVIEW_SENTINEL%", "100%", "%%", '%"%', "%PATH%"];
      const launch = resolveClaudeCodeProcessLaunch(shim, args);
      const output = await new Promise<string>((resolve, reject) => {
        execFile(launch.command, launch.args, {
          windowsVerbatimArguments: launch.windowsVerbatimArguments === true,
          windowsHide: true,
          env: { ...process.env, REVIEW_SENTINEL: "expanded" },
        }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
      });
      expect(JSON.parse(output.trim())).toEqual(args);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe.runIf(process.platform === "win32")("stopping a CLI started through a shim", () => {
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const waitFor = async (check: () => boolean, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!check()) {
        if (Date.now() > deadline) throw new Error("Timed out.");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    /** A CLI that ignores the end of its input and has started a dev server, as one may mid-tool-call. */
    const startShimCli = async (shims?: ClaudeCodeShims) => {
      const dir = mkdtempSync(join(tmpdir(), "buildwarden-claude-shim-stop-"));
      const pidFile = (name: string) => join(dir, `${name}.pid`);
      const readPid = (name: string) => Number(readFileSync(pidFile(name), "utf8"));
      writeFileSync(join(dir, "server.js"), `require("fs").writeFileSync(${JSON.stringify(pidFile("server"))}, String(process.pid)); setInterval(() => {}, 1000);\n`);
      writeFileSync(join(dir, "cli.js"), [
        // Detached: Node would otherwise end the server along with this process.
        `require("child_process").spawn(process.execPath, [${JSON.stringify(join(dir, "server.js"))}], { stdio: "ignore", detached: true, windowsHide: true });`,
        `require("fs").writeFileSync(${JSON.stringify(pidFile("cli"))}, String(process.pid));`,
        "process.stdin.resume();",
        "setInterval(() => {}, 1000);",
      ].join("\n"));
      const shim = join(dir, "claude.cmd");
      writeFileSync(shim, `@"${process.execPath}" "${join(dir, "cli.js")}" %*\r\n`);
      const abort = new AbortController();
      const child = claudeCodeSpawnOptions(shim, undefined, shims).spawnClaudeCodeProcess!({ command: shim, args: [], cwd: dir, env: { ...process.env }, signal: abort.signal });
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      try {
        await waitFor(() => existsSync(pidFile("cli")) && existsSync(pidFile("server")));
      } catch (error) {
        // The tests' own clean-up never runs when the start fails, so end what did start here.
        abort.abort();
        await cleanUp({ dir, pids: ["cli", "server"].filter((name) => existsSync(pidFile(name))).map(readPid) });
        throw error;
      }
      return { dir, abort, child, exited, cli: readPid("cli"), server: readPid("server") };
    };

    async function cleanUp(started: { dir: string; pids: number[] }) {
      for (const pid of started.pids) {
        if (isAlive(pid)) process.kill(pid);
      }
      // A process that is still exiting keeps the folder, its working directory, in use.
      await waitFor(() => !started.pids.some(isAlive));
      rmSync(started.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }

    it("ends the CLI but leaves its dev server running when a finished query stops it", async () => {
      const started = await startShimCli();
      try {
        started.child.stdin.end();
        // What the SDK does when the CLI has not exited after its input closed.
        started.child.kill("SIGKILL");
        await started.exited;
        await waitFor(() => !isAlive(started.cli));
        expect(isAlive(started.server)).toBe(true);
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.server, started.cli] });
      }
    }, 60_000);

    it("ends a CLI that a finished turn's query left running, but not its dev server", async () => {
      const shims = new ClaudeCodeShims();
      const started = await startShimCli(shims);
      try {
        // What closing the query does; the SDK's own kill would come seconds later, if at all.
        started.child.stdin.end();
        await shims.settle(new AbortController().signal, 200);
        await waitFor(() => !isAlive(started.cli), 5_000);
        expect(isAlive(started.server)).toBe(true);
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.server, started.cli] });
      }
    }, 60_000);

    it("ends a CLI that a cancelled turn's query left running, and everything it started", async () => {
      const shims = new ClaudeCodeShims();
      const started = await startShimCli(shims);
      try {
        started.child.stdin.end();
        await shims.settle(AbortSignal.abort(), 200);
        await waitFor(() => !isAlive(started.cli) && !isAlive(started.server), 5_000);
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.server, started.cli] });
      }
    }, 60_000);

    it("waits for a stop that the SDK started before the turn ended", async () => {
      const shims = new ClaudeCodeShims();
      const started = await startShimCli(shims);
      try {
        started.child.kill("SIGKILL");
        await shims.settle(new AbortController().signal, 0);
        // The stop that ran was the SDK's, which ends only the CLI.
        await waitFor(() => !isAlive(started.cli), 5_000);
        expect(isAlive(started.server)).toBe(true);
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.server, started.cli] });
      }
    }, 60_000);

    it("ends everything the CLI started when the turn is cancelled while its shim settles", async () => {
      const shims = new ClaudeCodeShims();
      const started = await startShimCli(shims);
      const cancel = new AbortController();
      try {
        started.child.stdin.end();
        const settled = shims.settle(cancel.signal, 10_000);
        await new Promise((resolve) => setTimeout(resolve, 200));
        cancel.abort();
        await settled;
        await waitFor(() => !isAlive(started.cli) && !isAlive(started.server), 5_000);
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.server, started.cli] });
      }
    }, 60_000);

    it("widens a stop under way for a finished query when the turn is cancelled", async () => {
      const shims = new ClaudeCodeShims();
      const started = await startShimCli(shims);
      const cancel = new AbortController();
      try {
        // The SDK's stop for a finished query, which would end only the CLI.
        started.child.kill("SIGKILL");
        const settled = shims.settle(cancel.signal, 0);
        cancel.abort();
        await settled;
        await waitFor(() => !isAlive(started.cli) && !isAlive(started.server), 5_000);
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.server, started.cli] });
      }
    }, 60_000);

    /** A stand-in shell and a CLI that is not its child, with a process list that links them. */
    const startStandIns = () => {
      const dir = mkdtempSync(join(tmpdir(), "buildwarden-claude-shim-stop-"));
      const script = join(dir, "idle.js");
      writeFileSync(script, "setInterval(() => {}, 1000);\n");
      const shell = spawn(process.execPath, [script], { stdio: "ignore", windowsHide: true });
      const cli = spawn(process.execPath, [script, "cli"], { stdio: "ignore", detached: true, windowsHide: true });
      const shellExited = new Promise<void>((resolve) => shell.once("exit", () => resolve()));
      const processes = [
        { pid: shell.pid!, ppid: process.pid, name: "cmd.exe", commandLine: "cmd.exe /d /s /c claude.cmd" },
        { pid: cli.pid!, ppid: shell.pid!, name: "node.exe", commandLine: `node ${script} cli` },
      ];
      return { dir, shell, shellExited, cli: cli.pid!, processes };
    };

    it("ends the CLI when ending only the agent ended its shell but left the CLI running", async () => {
      const started = startStandIns();
      try {
        await stopClaudeCodeShim(started.shell, started.shell.kill.bind(started.shell), "agent", {
          listProcesses: async () => started.processes,
          // As when taskkill ends cmd.exe but not the CLI.
          endAgent: async () => {
            started.shell.kill();
            await started.shellExited;
            return false;
          },
        });
        await waitFor(() => !isAlive(started.cli));
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.cli, started.shell.pid!] });
      }
    }, 60_000);

    it("ends the CLI, not only its shell, when taskkill fails on a cancelled query", async () => {
      const started = startStandIns();
      try {
        await stopClaudeCodeShim(started.shell, started.shell.kill.bind(started.shell), "tree", {
          listProcesses: async () => started.processes,
          runTaskkill: async () => {
            throw new Error("taskkill could not start.");
          },
        });
        await waitFor(() => !isAlive(started.cli) && !isAlive(started.shell.pid!));
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.cli, started.shell.pid!] });
      }
    }, 60_000);

    /** A list that is unavailable on the given calls, counted from 1, and otherwise the stand-ins'. */
    const listFailingOn = (processes: Array<{ pid: number; ppid: number; name: string; commandLine: string }>, failing: number[]) => {
      let calls = 0;
      return async () => (failing.includes(++calls) ? null : processes);
    };

    it("tries the process list again before it gives up on a CLI below an exited shell", async () => {
      const started = startStandIns();
      try {
        await stopClaudeCodeShim(started.shell, started.shell.kill.bind(started.shell), "agent", {
          listProcesses: listFailingOn(started.processes, [2]),
          endAgent: async () => {
            started.shell.kill();
            await started.shellExited;
            return false;
          },
        });
        await waitFor(() => !isAlive(started.cli));
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.cli, started.shell.pid!] });
      }
    }, 60_000);

    it("tries the process list again when taskkill fails and the first list is unavailable", async () => {
      const started = startStandIns();
      try {
        await stopClaudeCodeShim(started.shell, started.shell.kill.bind(started.shell), "tree", {
          // The list read before taskkill, then the fallback's first one.
          listProcesses: listFailingOn(started.processes, [1, 2]),
          runTaskkill: async () => {
            throw new Error("taskkill could not start.");
          },
        });
        await waitFor(() => !isAlive(started.cli) && !isAlive(started.shell.pid!));
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.cli, started.shell.pid!] });
      }
    }, 60_000);

    it("ends the CLI on a cancel when taskkill ended only the shell and then failed", async () => {
      const started = startStandIns();
      try {
        await stopClaudeCodeShim(started.shell, started.shell.kill.bind(started.shell), "tree", {
          listProcesses: async () => started.processes,
          runTaskkill: async () => {
            started.shell.kill();
            await started.shellExited;
            throw new Error("taskkill ended the shell, then failed.");
          },
        });
        await waitFor(() => !isAlive(started.cli));
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.cli, started.shell.pid!] });
      }
    }, 60_000);

    it("leaves the processes below a reused CLI PID alone when taskkill fails", async () => {
      const started = startStandIns();
      const other = spawn(process.execPath, [join(started.dir, "idle.js"), "other"], { stdio: "ignore", detached: true, windowsHide: true });
      // By the time taskkill has failed, the CLI's PID belongs to a process that started another.
      const reused = [
        { pid: started.cli, ppid: 4, name: "node.exe", commandLine: "node other-tool.js" },
        { pid: other.pid!, ppid: started.cli, name: "node.exe", commandLine: "node other-child.js" },
      ];
      let calls = 0;
      try {
        await stopClaudeCodeShim(started.shell, started.shell.kill.bind(started.shell), "agent", {
          listProcesses: async () => (++calls <= 2 ? started.processes : reused),
          endAgent: async () => {
            started.shell.kill();
            await started.shellExited;
            return false;
          },
          runTaskkill: async () => {
            throw new Error("taskkill could not start.");
          },
        });
        expect(calls).toBe(3);
        expect(isAlive(other.pid!)).toBe(true);
        expect(isAlive(started.cli)).toBe(true);
      } finally {
        await cleanUp({ dir: started.dir, pids: [other.pid!, started.cli, started.shell.pid!] });
      }
    }, 60_000);

    it("ends the dev server on a cancel when the shell and the CLI exited while the list was read", async () => {
      const started = startStandIns();
      const server = spawn(process.execPath, [join(started.dir, "idle.js"), "server"], { stdio: "ignore", detached: true, windowsHide: true });
      const processes = [
        ...started.processes,
        { pid: server.pid!, ppid: started.cli, name: "node.exe", commandLine: "node server.js" },
      ];
      let calls = 0;
      try {
        await stopClaudeCodeShim(started.shell, started.shell.kill.bind(started.shell), "tree", {
          listProcesses: async () => {
            if (++calls === 1) {
              // The CLI ended by itself, and its shell with it.
              process.kill(started.cli);
              started.shell.kill();
              await started.shellExited;
              await waitFor(() => !isAlive(started.cli));
            }
            return calls === 1 ? processes : processes.filter((entry) => entry.pid === server.pid);
          },
        });
        await waitFor(() => !isAlive(server.pid!));
      } finally {
        await cleanUp({ dir: started.dir, pids: [server.pid!, started.cli, started.shell.pid!] });
      }
    }, 60_000);

    it("leaves a CLI PID alone that another run of the same command took over", async () => {
      const started = startStandIns();
      const other = spawn(process.execPath, [join(started.dir, "idle.js"), "other"], { stdio: "ignore", detached: true, windowsHide: true });
      const [shell, cli] = started.processes as [typeof started.processes[0], typeof started.processes[0]];
      const before = [{ ...shell, createdAtMs: 1_000 }, { ...cli, createdAtMs: 2_000 }];
      // Same name and command line, but started later and below another parent.
      const reused = [
        { ...cli, ppid: 4, createdAtMs: 9_000 },
        { pid: other.pid!, ppid: started.cli, name: "node.exe", commandLine: "node other-child.js", createdAtMs: 9_500 },
      ];
      let calls = 0;
      const taskkills: string[][] = [];
      try {
        await stopClaudeCodeShim(started.shell, started.shell.kill.bind(started.shell), "agent", {
          listProcesses: async () => (++calls === 1 ? before : reused),
          endAgent: async () => {
            started.shell.kill();
            await started.shellExited;
            return false;
          },
          runTaskkill: async (args) => {
            taskkills.push(args);
            throw new Error("taskkill could not start.");
          },
        });
        expect(taskkills).toEqual([]);
        expect(isAlive(other.pid!)).toBe(true);
        expect(isAlive(started.cli)).toBe(true);
      } finally {
        await cleanUp({ dir: started.dir, pids: [other.pid!, started.cli, started.shell.pid!] });
      }
    }, 60_000);

    it("ends the CLI and everything it started when the query is cancelled", async () => {
      const started = await startShimCli();
      try {
        // On a cancelled query the SDK aborts the spawn signal right after its kill.
        started.child.kill("SIGKILL");
        started.abort.abort();
        await started.exited;
        await waitFor(() => !isAlive(started.cli) && !isAlive(started.server));
      } finally {
        await cleanUp({ dir: started.dir, pids: [started.server, started.cli] });
      }
    }, 60_000);
  });

  it("leaves bare Windows PATH commands unquoted when routing through cmd", () => {
    const launch = resolveClaudeCodeProcessLaunch("claude", ["--version"]);

    if (process.platform === "win32") {
      expect(launch.command.toLowerCase()).toContain("cmd");
      expect(launch.args.at(-1)).toBe('"claude "--version""');
      expect(launch.windowsVerbatimArguments).toBe(true);
    } else {
      expect(launch).toEqual({ command: "claude", args: ["--version"] });
    }
  });

  it("executes a Windows command shim in a spaced directory through cmd", async () => {
    if (process.platform !== "win32") return;
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { spawnSync } = await import("node:child_process");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "bw claude shim "));
    try {
      const shim = join(dir, "claude.cmd");
      writeFileSync(shim, "@echo off\r\necho ok %~1 %~2\r\n");
      const launch = resolveClaudeCodeProcessLaunch(shim, ["--model", "claude-sonnet-4-5"]);
      const result = spawnSync(launch.command, launch.args, {
        encoding: "utf8",
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("ok --model claude-sonnet-4-5");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves Windows path backslashes in configured launch args", () => {
    const args = splitLaunchArgs('--add-dir C:\\work\\shared --add-dir "C:\\Program Files\\Shared"');
    expect(args).toEqual(["--add-dir", "C:\\work\\shared", "--add-dir", "C:\\Program Files\\Shared"]);
  });

  it("maps old BuildWarden Claude model ids to current Claude Code model ids", () => {
    expect(normalizeClaudeCodeModelId("claude-sonnet-4.5")).toBe("claude-sonnet-4-6");
    expect(normalizeClaudeCodeModelId("claude-haiku-4.5")).toBe("claude-haiku-4-5");
    expect(normalizeClaudeCodeModelId("claude-opus-4-1")).toBe("claude-opus-4-7");
    expect(normalizeClaudeCodeModelId("sonnet")).toBe("sonnet");
  });

  it("parses Claude Code versions from CLI output", () => {
    expect(parseClaudeCodeVersion("Claude Code 2.1.111")).toBe("2.1.111");
    expect(parseClaudeCodeVersion("claude 2.2.0\n")).toBe("2.2.0");
    expect(parseClaudeCodeVersion("unknown")).toBeNull();
  });

  it("marks curated Claude models unavailable below known minimum CLI versions", () => {
    const olderModels = getClaudeCodeAvailableModelsForVersion("2.1.110");
    const opus47Models = getClaudeCodeAvailableModelsForVersion("2.1.111");
    const opus48Models = getClaudeCodeAvailableModelsForVersion("2.1.154");

    expect(olderModels.find((model) => model.modelId === "claude-opus-4-7")?.unavailableReason).toContain("v2.1.111");
    expect(opus47Models.find((model) => model.modelId === "claude-opus-4-7")?.unavailableReason).toBeUndefined();
    expect(opus47Models.find((model) => model.modelId === "claude-opus-4-8")?.unavailableReason).toContain("v2.1.154");
    expect(opus48Models.find((model) => model.modelId === "claude-opus-4-8")?.unavailableReason).toBeUndefined();
    expect(opus48Models.map((model) => model.modelId)).toContain("sonnet");
  });

  it("keeps the full curated Claude list when the version cannot be parsed", () => {
    const ids = getClaudeCodeAvailableModelsForVersion(null).map((model) => model.modelId);

    expect(ids).toContain("claude-opus-4-8");
    expect(ids).toContain("claude-opus-4-7");
    expect(ids).toContain("claude-haiku-4-5");
    expect(ids).toContain("fable");
    expect(ids).toContain("claude-fable-5");
  });

  it("maps SDK supported models to provider models and dedupes by id", () => {
    const models = parseClaudeCodeSupportedModels([
      { value: "fable", displayName: "Fable", description: "Most capable" },
      { value: "opus", displayName: "Opus", description: "" },
      { value: "Opus", displayName: "Opus duplicate", description: "" },
      { value: "  ", displayName: "Blank id", description: "" },
      { value: "sonnet", displayName: "", description: "" },
    ]);

    expect(models).toEqual([
      { modelId: "fable", displayName: "Fable", source: "provider" },
      { modelId: "opus", displayName: "Opus", source: "provider" },
      { modelId: "sonnet", displayName: "sonnet", source: "provider" },
    ]);
  });

  it("adds Claude resume arguments when a durable session id is available", () => {
    expect(
      buildClaudeCodeArgs({
        modelId: "sonnet",
        inputMode: "code",
        previousSessionId: "11111111-1111-4111-8111-111111111111",
        launchArgs: ["--add-dir", "C:\\work\\shared"],
      }),
    ).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "sonnet",
      "--permission-mode",
      "acceptEdits",
      "--resume",
      "11111111-1111-4111-8111-111111111111",
      "--add-dir",
      "C:\\work\\shared",
    ]);
  });

  it("passes the native compact command through without the BuildWarden prompt envelope", () => {
    expect(buildClaudePrompt({
      runId: "run-1",
      cwd: "C:\\repo",
      prompt: "/compact",
      modelId: "sonnet",
      inputMode: "code",
      nativeCommand: true,
      signal: new AbortController().signal,
    })).toBe("/compact");
  });

  it("maps Claude's resume safeguard dialog onto BuildWarden user input", async () => {
    const requests: unknown[] = [];
    const handler = buildClaudeResumeDialogHandler({
      signal: new AbortController().signal,
      requestUserInput: async (request) => {
        requests.push(request);
        return { claudeResumeAction: "Compact and continue" };
      },
    });

    await expect(handler(
      { dialogKind: "resume_return", payload: { sessionAgeMinutes: 92, estimatedTokens: 146_000 } },
      { signal: new AbortController().signal, requestId: "resume-dialog-1" },
    )).resolves.toEqual({ behavior: "completed", result: { action: "compact" } });
    expect(requests).toEqual([expect.objectContaining({
      requestId: "resume-dialog-1",
      title: "Resume Claude session",
      content: expect.stringContaining("146,000 tokens"),
      questions: [expect.objectContaining({
        id: "claudeResumeAction",
        options: expect.arrayContaining([
          expect.objectContaining({ label: "Compact and continue" }),
          expect.objectContaining({ label: "Keep full history" }),
          expect.objectContaining({ label: "Don't ask again" }),
        ]),
      })],
    })]);
  });

  it("chooses safe compaction for resumed chats without an interactive dialog bridge", async () => {
    const handler = buildClaudeResumeDialogHandler({ signal: new AbortController().signal });
    await expect(handler(
      { dialogKind: "resume_return", payload: { estimatedTokens: 180_000 } },
      { signal: new AbortController().signal, requestId: "chat-resume" },
    )).resolves.toEqual({ behavior: "completed", result: { action: "compact" } });
  });

  it("passes Claude Code bypass permissions flags when YOLO mode is enabled", () => {
    expect(
      buildClaudeCodeArgs({
        modelId: "sonnet",
        inputMode: "plan",
        yoloMode: true,
      }),
    ).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "sonnet",
      "--permission-mode",
      "bypassPermissions",
      "--dangerously-skip-permissions",
    ]);
  });

  it("preserves only the effort and fast-mode capabilities advertised by the Claude SDK", () => {
    const models = parseClaudeCodeSupportedModels([
      {
        value: "claude-opus-4-8",
        displayName: "Opus 4.8",
        description: "",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        supportsFastMode: true,
      },
      {
        value: "claude-sonnet-4-6",
        displayName: "Sonnet 4.6",
        description: "",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "max"],
        supportsFastMode: false,
      },
      {
        value: "provider-future-model",
        displayName: "Future",
        description: "",
        supportsEffort: true,
      },
    ]);
    const profile = (modelId: string) => (models.find((model) => model.modelId === modelId)?.config as {
      buildwardenExecutionProfile?: { controls: Array<{ id: string; options: Array<{ value: string }> }> };
    } | undefined)?.buildwardenExecutionProfile;

    expect(profile("claude-opus-4-8")?.controls.find((control) => control.id === "reasoningEffort")?.options.map((entry) => entry.value))
      .toEqual(["auto", "low", "medium", "high", "xhigh", "max"]);
    expect(profile("claude-opus-4-8")?.controls.map((control) => control.id)).toEqual(["reasoningEffort", "speed"]);
    expect(profile("claude-sonnet-4-6")?.controls.map((control) => control.id)).toEqual(["reasoningEffort"]);
    expect(profile("provider-future-model")?.controls).toEqual([]);
  });

  it("filters malformed and duplicate Claude SDK effort metadata", () => {
    const model = parseClaudeCodeSupportedModels([{
      value: "claude-runtime-model",
      displayName: "Runtime model",
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["", "auto", "low", "low", "xhigh", "future"],
    } as unknown as Parameters<typeof parseClaudeCodeSupportedModels>[0][number]])[0]!;
    const controls = (model.config as {
      buildwardenExecutionProfile: { controls: Array<{ options: Array<{ value: string; label: string }> }> };
    }).buildwardenExecutionProfile.controls;

    expect(controls[0]?.options).toEqual([
      { value: "auto", label: "Provider default" },
      { value: "low", label: "Low" },
      { value: "xhigh", label: "Extra high" },
    ]);
  });

  it("provides safe fallback controls for supported Claude Code aliases", () => {
    const models = getClaudeCodeAvailableModelsForVersion(null);
    const controls = (modelId: string) => ((models.find((model) => model.modelId === modelId)?.config as {
      buildwardenExecutionProfile: { controls: Array<{ id: string; options: Array<{ value: string }> }> };
    }).buildwardenExecutionProfile.controls);

    expect(controls("claude-opus-4-8").map((control) => control.id)).toEqual(["reasoningEffort", "speed"]);
    expect(controls("claude-opus-4-7").map((control) => control.id)).toEqual(["reasoningEffort"]);
    expect(controls("claude-sonnet-4-6")[0]?.options.map((entry) => entry.value)).toEqual(["auto", "low", "medium", "high", "max"]);
    expect(controls("sonnet")[0]?.options.map((entry) => entry.value)).toEqual([
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(controls("sonnet").map((control) => control.id)).toEqual(["reasoningEffort"]);
  });

  it("maps explicit Claude effort, ultracode, and per-session fast mode", () => {
    expect(buildClaudeCodeArgs({
      modelId: "claude-opus-4-8",
      inputMode: "code",
      providerOptions: { anthropicEffort: "xhigh", workflowMode: "ultracode", speed: "fast" },
    })).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "claude-opus-4-8",
      "--effort",
      "xhigh",
      "--settings",
      JSON.stringify({ ultracode: true, fastMode: true, fastModePerSessionOptIn: true }),
      "--permission-mode",
      "acceptEdits",
    ]);
  });

  it("returns Claude session permission updates for run-level shell approvals", async () => {
    const canUseTool = buildClaudeCanUseTool({
      runId: "run-1",
      cwd: "C:\\repo",
      prompt: "test",
      modelId: "sonnet",
      inputMode: "code",
      signal: new AbortController().signal,
      requestShellApproval: async () => "allow-for-run",
    });
    const suggestions = [
      {
        type: "addRules" as const,
        rules: [{ toolName: "Bash", ruleContent: "npm test" }],
        behavior: "allow" as const,
        destination: "session" as const,
      },
    ];

    await expect(
      canUseTool("Bash", { command: "npm test" }, { signal: new AbortController().signal, suggestions, toolUseID: "tool-1", requestId: "request-1" }),
    ).resolves.toEqual({
      behavior: "allow",
      updatedInput: { command: "npm test" },
      updatedPermissions: suggestions,
    });
  });

  it("returns Claude session permission updates for code-mode file edits", async () => {
    const canUseTool = buildClaudeCanUseTool({
      runId: "run-1",
      cwd: "C:\\repo",
      prompt: "test",
      modelId: "sonnet",
      inputMode: "code",
      signal: new AbortController().signal,
    });
    const suggestions = [
      {
        type: "addRules" as const,
        rules: [{ toolName: "Write", ruleContent: "src/App.tsx" }],
        behavior: "allow" as const,
        destination: "session" as const,
      },
    ];

    await expect(
      canUseTool("Write", { file_path: "src/App.tsx" }, { signal: new AbortController().signal, suggestions, toolUseID: "tool-1", requestId: "request-1" }),
    ).resolves.toEqual({
      behavior: "allow",
      updatedInput: { file_path: "src/App.tsx" },
      updatedPermissions: suggestions,
    });
  });

  it("emits a canonical user-input event for Claude user questions", async () => {
    const chunks: unknown[] = [];
    const canUseTool = buildClaudeCanUseTool({
      runId: "run-1",
      cwd: "C:\\repo",
      prompt: "test",
      modelId: "sonnet",
      inputMode: "ask",
      signal: new AbortController().signal,
      onChunk: (chunk) => chunks.push(chunk),
    });

    await expect(
      canUseTool("AskUserQuestion", { question: "Which API should I use?" }, { signal: new AbortController().signal, toolUseID: "tool-1", requestId: "request-1" }),
    ).resolves.toMatchObject({ behavior: "deny" });
    expect(chunks).toEqual([
      {
        type: "user-input-requested",
        title: "Claude question",
        value: "Which API should I use?",
        metadata: expect.objectContaining({
          provider: "claude-code",
          requestKind: "user-input",
          requestStatus: "opened",
          toolName: "AskUserQuestion",
          callId: "tool-1",
        }),
      },
    ]);
  });

  it("routes Claude structured user questions through BuildWarden user input", async () => {
    const requests: unknown[] = [];
    const canUseTool = buildClaudeCanUseTool({
      runId: "run-1",
      cwd: "C:\\repo",
      prompt: "test",
      modelId: "sonnet",
      inputMode: "plan",
      signal: new AbortController().signal,
      requestUserInput: async (request) => {
        requests.push(request);
        return { "Which framework?": "React" };
      },
    });
    const input = {
      questions: [
        {
          header: "Framework",
          question: "Which framework?",
          options: [
            { label: "React", description: "Use React" },
            { label: "Vue", description: "Use Vue" },
          ],
        },
      ],
    };

    await expect(
      canUseTool("AskUserQuestion", input, { signal: new AbortController().signal, toolUseID: "tool-ask-1", requestId: "request-ask-1" }),
    ).resolves.toEqual({
      behavior: "allow",
      updatedInput: {
        ...input,
        answers: { "Which framework?": "React" },
      },
    });
    expect(requests).toEqual([
      expect.objectContaining({
        requestId: "tool-ask-1",
        title: "Claude question",
        questions: [
          {
            id: "Which framework?",
            header: "Framework",
            question: "Which framework?",
            options: [
              { label: "React", description: "Use React" },
              { label: "Vue", description: "Use Vue" },
            ],
            multiSelect: false,
            allowCustomAnswer: false,
          },
        ],
      }),
    ]);
  });

  it("emits a canonical plan update event for Claude plan proposals", async () => {
    const chunks: unknown[] = [];
    const canUseTool = buildClaudeCanUseTool({
      runId: "run-1",
      cwd: "C:\\repo",
      prompt: "test",
      modelId: "sonnet",
      inputMode: "plan",
      signal: new AbortController().signal,
      onChunk: (chunk) => chunks.push(chunk),
    });

    await expect(
      canUseTool("ExitPlanMode", { plan: "1. Inspect files\n2. Patch component" }, { signal: new AbortController().signal, toolUseID: "tool-1", requestId: "request-1" }),
    ).resolves.toMatchObject({ behavior: "deny", interrupt: true });
    expect(chunks).toEqual([
      {
        type: "plan-updated",
        title: "Proposed plan",
        value: "1. Inspect files\n2. Patch component",
        metadata: expect.objectContaining({
          provider: "claude-code",
          planKind: "proposal",
          toolName: "ExitPlanMode",
          callId: "tool-1",
        }),
      },
    ]);
  });

  it("turns a plan proposal in a chat back to Claude instead of ending the turn", async () => {
    const chunks: unknown[] = [];
    const canUseTool = buildClaudeCanUseTool({
      runId: "chat-1", cwd: "C:\\chat", prompt: "Make the app warmer", modelId: "sonnet", inputMode: "ask", isChat: true,
      signal: new AbortController().signal, onChunk: (chunk) => chunks.push(chunk),
      toolContext: { tools: [{ name: "buildwarden_theme_set", description: "Restyle", inputSchema: { type: "object" } }], executeTool: () => Promise.reject(new Error("unused")) },
    });
    await expect(canUseTool("mcp__buildwarden__buildwarden_theme_set", { name: "Warm" }, { signal: new AbortController().signal, toolUseID: "tool-0", requestId: "request-0" }))
      .resolves.toMatchObject({ behavior: "allow" });
    const decision = await canUseTool("ExitPlanMode", { plan: "1. Change the theme" }, { signal: new AbortController().signal, toolUseID: "tool-1", requestId: "request-1" });
    expect(decision).toMatchObject({ behavior: "deny", message: expect.stringContaining("no plan approval") });
    expect(decision).not.toHaveProperty("interrupt", true);
    expect(chunks).toEqual([]);
    // Outside plan mode a chat still cannot edit files or enter plan mode itself.
    await expect(canUseTool("Edit", { file_path: "a.ts" }, { signal: new AbortController().signal, toolUseID: "tool-2", requestId: "request-2" }))
      .resolves.toMatchObject({ behavior: "deny" });
    await expect(canUseTool("EnterPlanMode", {}, { signal: new AbortController().signal, toolUseID: "tool-3", requestId: "request-3" }))
      .resolves.toMatchObject({ behavior: "deny" });
  });

  it("allows Claude TodoWrite and emits plan progress", async () => {
    const chunks: unknown[] = [];
    const canUseTool = buildClaudeCanUseTool({
      runId: "run-1",
      cwd: "C:\\repo",
      prompt: "test",
      modelId: "sonnet",
      inputMode: "plan",
      signal: new AbortController().signal,
      onChunk: (chunk) => chunks.push(chunk),
    });

    await expect(
      canUseTool(
        "TodoWrite",
        {
          todos: [
            { content: "Inspect contracts", status: "completed" },
            { content: "Patch header", status: "in_progress" },
            { content: "Run validation", status: "pending" },
          ],
        },
        { signal: new AbortController().signal, toolUseID: "todo-1", requestId: "request-todo-1" },
      ),
    ).resolves.toMatchObject({ behavior: "allow" });
    expect(chunks).toEqual([
      {
        type: "plan-progress",
        title: "Plan progress",
        value: "1. [x] Inspect contracts\n2. [-] Patch header\n3. [ ] Run validation",
        metadata: expect.objectContaining({
          provider: "claude-code",
          toolName: "TodoWrite",
          callId: "todo-1",
          streamId: "claude-plan-progress",
          replace: true,
          planProgress: {
            source: "claude",
            steps: [
              { title: "Inspect contracts", status: "completed" },
              { title: "Patch header", status: "inProgress" },
              { title: "Run validation", status: "pending" },
            ],
          },
        }),
      },
    ]);
  });

  it("parses Claude Code assistant text and tool use as separate timeline chunks", () => {
    const parsed = parseClaudeCodeStreamEvent({
      type: "assistant",
      session_id: "session-1",
      message: {
        content: [
          { type: "text", text: "I'll inspect the file." },
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "src/App.tsx" } },
        ],
      },
    });

    expect(parsed.sessionId).toBe("session-1");
    expect(parsed.assistantText).toBe("I'll inspect the file.");
    expect(parsed.chunks).toEqual([
      {
        type: "tool-call",
        title: "Tool call: read_file",
        value: "src/App.tsx",
        metadata: { toolName: "read_file", callId: "tool-1", rawToolName: "Read", provider: "claude-code", path: "src/App.tsx" },
      },
      {
        type: "message",
        title: "Agent output",
        value: "I'll inspect the file.",
        metadata: { assistantKind: "assistant" },
      },
    ]);
  });

  it("reports the model that wrote each top-level assistant message", () => {
    const executedModels = (event: Record<string, unknown>) =>
      parseClaudeCodeStreamEvent(event).chunks.flatMap((chunk) => typeof chunk.metadata?.executedModel === "string" ? [chunk.metadata.executedModel] : []);
    const message = (model: string) => ({ model, content: [{ type: "text", text: "Done." }] });

    // A fallback during the turn shows up here, not in the init event.
    expect(executedModels({ type: "assistant", message: message("claude-sonnet-5-5") })).toEqual(["claude-sonnet-5-5"]);
    // Messages the CLI makes up itself, and messages from inside a subagent, say nothing about the run's model.
    expect(executedModels({ type: "assistant", message: message("<synthetic>") })).toEqual([]);
    expect(executedModels({ type: "assistant", parent_tool_use_id: "agent-1", message: message("claude-haiku-5-5") })).toEqual([]);
    expect(executedModels({ type: "user", message: { model: "claude-sonnet-5-5", content: [] } })).toEqual([]);
  });

  it("parses Claude TodoWrite tool use as plan progress", () => {
    const parsed = parseClaudeCodeStreamEvent({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "todo-1",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "   ", status: "in_progress" },
                { content: "Ship it", status: "completed" },
              ],
            },
          },
        ],
      },
    });

    expect(parsed.chunks).toEqual([
      {
        type: "plan-progress",
        title: "Plan progress",
        value: "1. [-] Step 1\n2. [x] Ship it",
        metadata: {
          provider: "claude-code",
          toolName: "TodoWrite",
          rawToolName: "TodoWrite",
          callId: "todo-1",
          rawToolInput: {
            todos: [
              { content: "   ", status: "in_progress" },
              { content: "Ship it", status: "completed" },
            ],
          },
          planProgress: {
            source: "claude",
            steps: [
              { title: "Step 1", status: "inProgress" },
              { title: "Ship it", status: "completed" },
            ],
          },
          streamId: "claude-plan-progress",
          replace: true,
        },
      },
    ]);
  });

  it("caps Claude TodoWrite plan progress to the shared step limit", () => {
    const parsed = parseClaudeCodeStreamEvent({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "todo-1",
            name: "TodoWrite",
            input: {
              todos: Array.from({ length: 30 }, (_, index) => ({
                content: `Step ${String(index + 1)}`,
                status: "pending",
              })),
            },
          },
        ],
      },
    });

    expect(parsed.chunks).toHaveLength(1);
    const metadata = parsed.chunks[0]?.metadata as { planProgress?: { steps?: unknown[] } } | undefined;
    expect(metadata?.planProgress?.steps).toHaveLength(24);
  });

  it("parses Claude Code reasoning and tool results as distinct chunks", () => {
    const reasoning = parseClaudeCodeStreamEvent({
      type: "assistant",
      message: {
        content: [{ type: "thinking", thinking: "Need to compare both components." }],
      },
    });
    const toolResult = parseClaudeCodeStreamEvent({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "tool-1", content: "file contents" }],
      },
    });

    expect(reasoning.chunks).toEqual([
      {
        type: "message",
        title: "Reasoning",
        value: "Need to compare both components.",
        metadata: { assistantKind: "reasoning" },
      },
    ]);
    expect(toolResult.chunks).toEqual([
      {
        type: "tool-result",
        title: "Tool result",
        value: "file contents",
        metadata: { callId: "tool-1", ok: true, provider: "claude-code" },
      },
    ]);
  });

  it("counts Claude cache read and creation tokens in total input usage", () => {
    const parsed = parseClaudeCodeStreamEvent({
      type: "result",
      session_id: "session-1",
      result: "done",
      usage: {
        input_tokens: 40_000,
        output_tokens: 2_000,
        cache_read_input_tokens: 450_000,
        cache_creation_input_tokens: 10_000,
      },
    });

    expect(parsed.usage).toEqual({
      inputTokens: 500_000,
      outputTokens: 2_000,
      cachedInputTokens: 450_000,
      cacheCreationInputTokens: 10_000,
      totalTokens: 502_000,
      usedTokens: 502_000,
      totalProcessedTokens: 502_000,
      lastUsedTokens: 502_000,
      lastInputTokens: 500_000,
      lastCachedInputTokens: 450_000,
      lastOutputTokens: 2_000,
    });
  });

  it("parses Claude assistant message usage as a delta for mid-run updates", () => {
    const parsed = parseClaudeCodeStreamEvent({
      type: "assistant",
      session_id: "session-1",
      message: {
        id: "msg-usage-1",
        content: [{ type: "text", text: "I'll inspect the project." }],
        usage: {
          input_tokens: 1_200,
          output_tokens: 80,
          cache_read_input_tokens: 2_000,
        },
      },
    });

    expect(parsed.usageIsDelta).toBe(true);
    expect(parsed.usageKey).toBe("message:msg-usage-1");
    expect(parsed.usage).toEqual({
      inputTokens: 3_200,
      outputTokens: 80,
      cachedInputTokens: 2_000,
      totalTokens: 3_280,
    });
  });

  it("does not count repeated Claude assistant usage snapshots twice", () => {
    const first = parseClaudeCodeStreamEvent({
      type: "assistant",
      session_id: "session-1",
      requestId: "req-1",
      message: {
        id: "msg-usage-1",
        content: [{ type: "thinking", thinking: "Looking around." }],
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_read_input_tokens: 90,
        },
      },
    });
    const repeatedSnapshot = parseClaudeCodeStreamEvent({
      type: "assistant",
      session_id: "session-1",
      requestId: "req-1",
      message: {
        id: "msg-usage-1",
        content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "README.md" } }],
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_read_input_tokens: 90,
        },
      },
    });

    const counted = new Map();
    const initial = { inputTokens: 0, outputTokens: 0 };
    const afterFirst = mergeClaudeUsageUpdate(initial, counted, first);
    const afterRepeated = mergeClaudeUsageUpdate(afterFirst.usage, counted, repeatedSnapshot);

    expect(afterFirst.changed).toBe(true);
    expect(afterRepeated.changed).toBe(false);
    expect(afterRepeated.usage).toEqual({
      inputTokens: 100,
      outputTokens: 4,
      cachedInputTokens: 90,
      totalTokens: 104,
      totalProcessedTokens: 104,
      // Single API call, so its prompt + completion is also the context occupancy.
      usedTokens: 104,
      lastUsedTokens: 104,
      lastInputTokens: 100,
      lastOutputTokens: 4,
      lastCachedInputTokens: 90,
    });
  });

  it("adds only the positive difference when a repeated Claude usage snapshot grows", () => {
    const first = parseClaudeCodeStreamEvent({
      type: "assistant",
      requestId: "req-1",
      message: {
        id: "msg-usage-1",
        content: [{ type: "text", text: "Partial." }],
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_read_input_tokens: 90,
        },
      },
    });
    const updated = parseClaudeCodeStreamEvent({
      type: "assistant",
      requestId: "req-1",
      message: {
        id: "msg-usage-1",
        content: [{ type: "text", text: "Complete." }],
        usage: {
          input_tokens: 12,
          output_tokens: 7,
          cache_read_input_tokens: 90,
          cache_creation_input_tokens: 5,
        },
      },
    });

    const counted = new Map();
    const afterFirst = mergeClaudeUsageUpdate({ inputTokens: 0, outputTokens: 0 }, counted, first);
    const afterUpdated = mergeClaudeUsageUpdate(afterFirst.usage, counted, updated);

    expect(afterUpdated.changed).toBe(true);
    expect(afterUpdated.usage).toEqual({
      inputTokens: 107,
      outputTokens: 7,
      cachedInputTokens: 90,
      cacheCreationInputTokens: 5,
      totalTokens: 114,
      totalProcessedTokens: 114,
      usedTokens: 114,
      lastUsedTokens: 114,
      lastInputTokens: 107,
      lastOutputTokens: 7,
      lastCachedInputTokens: 90,
    });
  });

  it("prefers aggregate Claude modelUsage over final-message usage", () => {
    const parsed = parseClaudeCodeStreamEvent({
      type: "result",
      session_id: "session-1",
      result: "done",
      usage: {
        input_tokens: 5_000,
        output_tokens: 500,
      },
      modelUsage: {
        sonnet: {
          inputTokens: 40_000,
          outputTokens: 2_000,
          cacheReadInputTokens: 450_000,
          cacheCreationInputTokens: 10_000,
        },
      },
    });

    expect(parsed.usage).toEqual({
      inputTokens: 500_000,
      outputTokens: 2_000,
      cachedInputTokens: 450_000,
      cacheCreationInputTokens: 10_000,
      totalTokens: 502_000,
      usedTokens: 502_000,
      totalProcessedTokens: 502_000,
      lastUsedTokens: 502_000,
      lastInputTokens: 500_000,
      lastCachedInputTokens: 450_000,
      lastOutputTokens: 2_000,
    });
  });

  it("preserves Claude task-progress context usage when final usage is accumulated", () => {
    const progress = parseClaudeCodeStreamEvent({
      type: "task_progress",
      usage: {
        input_tokens: 185_000,
        output_tokens: 5_000,
      },
      modelUsage: {
        sonnet: {
          contextWindow: 200_000,
        },
      },
    });
    const final = parseClaudeCodeStreamEvent({
      type: "result",
      result: "done",
      usage: {
        input_tokens: 530_000,
        output_tokens: 5_000,
      },
      modelUsage: {
        sonnet: {
          contextWindow: 200_000,
        },
      },
    });

    const counted = new Map();
    const afterProgress = mergeClaudeUsageUpdate({ inputTokens: 0, outputTokens: 0 }, counted, progress);
    const afterFinal = mergeClaudeUsageUpdate(afterProgress.usage, counted, final);

    expect(progress.usageIsContextSnapshot).toBe(true);
    expect(afterFinal.usage.usedTokens).toBe(190_000);
    expect(afterFinal.usage.maxTokens).toBe(200_000);
    expect(afterFinal.usage.inputTokens).toBe(530_000);
    expect(afterFinal.usage.outputTokens).toBe(5_000);
    expect(afterFinal.usage.totalProcessedTokens).toBe(535_000);
  });

  it("reports the last API call as context used, not the accumulated run total", () => {
    // Shapes verified against claude-code stream-json: assistant `usage` is the raw
    // Anthropic per-call usage, task_progress `usage` is the subagent's cumulative
    // total, and result `modelUsage` is per-model cumulative plus the context window.
    const firstCall = parseClaudeCodeStreamEvent({
      type: "assistant",
      message: {
        id: "msg-1",
        content: [{ type: "text", text: "Working." }],
        usage: { input_tokens: 3_295, cache_creation_input_tokens: 6_247, cache_read_input_tokens: 22_844, output_tokens: 2 },
      },
    });
    const subagentProgress = parseClaudeCodeStreamEvent({
      type: "task_progress",
      task_id: "task-1",
      usage: { total_tokens: 22_324, tool_uses: 1, duration_ms: 4_333 },
    });
    const lastCall = parseClaudeCodeStreamEvent({
      type: "assistant",
      message: {
        id: "msg-2",
        content: [{ type: "text", text: "Done." }],
        usage: { input_tokens: 2, cache_creation_input_tokens: 3_469, cache_read_input_tokens: 29_091, output_tokens: 1 },
      },
    });
    const final = parseClaudeCodeStreamEvent({
      type: "result",
      result: "done",
      modelUsage: {
        "claude-haiku-4-5-20251001": { inputTokens: 533, outputTokens: 14, contextWindow: 200_000 },
        "claude-sonnet-5": {
          inputTokens: 3_297,
          outputTokens: 113,
          cacheReadInputTokens: 51_935,
          cacheCreationInputTokens: 9_716,
          contextWindow: 1_000_000,
        },
      },
    });

    const counted = new Map();
    let usage = mergeClaudeUsageUpdate({ inputTokens: 0, outputTokens: 0 }, counted, firstCall).usage;
    usage = mergeClaudeUsageUpdate(usage, counted, subagentProgress).usage;
    usage = mergeClaudeUsageUpdate(usage, counted, lastCall).usage;
    usage = mergeClaudeUsageUpdate(usage, counted, final).usage;

    // Context is the final call's prompt + completion, not the 65k the run processed.
    expect(usage.usedTokens).toBe(32_563);
    expect(usage.lastInputTokens).toBe(32_562);
    // The busiest model's window, not the largest one in modelUsage.
    expect(usage.maxTokens).toBe(1_000_000);
    expect(usage.totalProcessedTokens).toBe(65_608);
  });
});

describe("Claude in-process orchestration MCP", () => {
  it("presents named browser tool calls and image results without dumping base64", () => {
    const call = parseClaudeCodeStreamEvent({ type: "assistant", message: { content: [{ type: "tool_use", id: "browser-1", name: "mcp__buildwarden__buildwarden_browser", input: { action: "screenshot" } }] } });
    const result = parseClaudeCodeStreamEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "browser-1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }] }] } });
    expect(call.chunks[0].metadata).toMatchObject({ callId: "browser-1", isMcpTool: true, toolDisplayTitle: "Browser · screenshot" });
    expect(result.chunks[0]).toMatchObject({ value: "[Image]", metadata: { callId: "browser-1", ok: true, toolResultImages: [{ mimeType: "image/png", data: "aGVsbG8=" }] } });
  });
  it("creates a live SDK MCP server only when BuildWarden host tools are present", () => {
    const executeTool = vi.fn();
    const withoutOrchestration: HarnessToolContext = {
      tools: [{
        name: "read_file",
        description: "Read a file.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      }],
      executeTool,
    };
    expect(buildClaudeOrchestrationMcpServer(withoutOrchestration)).toBeNull();

    const withOrchestration: HarnessToolContext = {
      tools: [{
        name: "buildwarden_tasks_delegate",
        description: "Delegate durable tasks.",
        inputSchema: {
          type: "object",
          properties: { requestId: { type: "string" }, tasks: { type: "array", items: { type: "object" } } },
          required: ["requestId", "tasks"],
          additionalProperties: false,
        },
      }],
      executeTool,
    };
    expect(buildClaudeOrchestrationMcpServer(withOrchestration)).toMatchObject({
      type: "sdk",
      name: "buildwarden",
      instance: expect.any(Object),
    });
  });
});

describe("Claude Code subagents", () => {
  const spawnAgentEvent = {
    type: "assistant",
    session_id: "session-1",
    message: {
      content: [
        {
          type: "tool_use",
          id: "toolu_agent_1",
          name: "Agent",
          input: {
            description: "Count .txt files",
            subagent_type: "general-purpose",
            run_in_background: false,
            prompt: "Count all .txt files in the workspace.",
          },
        },
      ],
    },
  };

  it("maps Agent tool_use spawns to subagent lifecycle chunks", () => {
    const tracker = new ClaudeSubagentTracker();
    const parsed = parseClaudeCodeStreamEvent(spawnAgentEvent, tracker);

    expect(parsed.chunks).toHaveLength(1);
    const chunk = parsed.chunks[0]!;
    expect(chunk.type).toBe("tool-progress");
    expect(chunk.title).toBe("Subagent: general-purpose");
    expect(chunk.metadata?.toolName).toBe("subagent");
    expect(chunk.metadata?.streamId).toBe("subagent:toolu_agent_1");
    expect(chunk.metadata?.replace).toBe(true);
    expect(chunk.metadata?.subagent).toMatchObject({
      id: "toolu_agent_1",
      source: "claude-code",
      status: "pending",
      name: "general-purpose",
      description: "Count .txt files",
      isBackground: false,
    });
  });

  it("keeps emitting generic tool calls for Agent spawns without a tracker", () => {
    const parsed = parseClaudeCodeStreamEvent(spawnAgentEvent);
    expect(parsed.chunks[0]?.type).toBe("tool-call");
  });

  it("merges task_started and task_progress system events into the tracked subagent", () => {
    const tracker = new ClaudeSubagentTracker();
    parseClaudeCodeStreamEvent(spawnAgentEvent, tracker);

    const started = parseClaudeCodeStreamEvent(
      {
        type: "system",
        subtype: "task_started",
        task_id: "task-1",
        tool_use_id: "toolu_agent_1",
        description: "Count .txt files",
        subagent_type: "general-purpose",
        prompt: "Count all .txt files in the workspace.",
        session_id: "session-1",
      },
      tracker,
    );
    expect(started.chunks[0]?.metadata?.subagent).toMatchObject({
      id: "toolu_agent_1",
      status: "running",
      prompt: "Count all .txt files in the workspace.",
    });

    const progress = parseClaudeCodeStreamEvent(
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task-1",
        tool_use_id: "toolu_agent_1",
        description: "Finding *.txt",
        subagent_type: "general-purpose",
        usage: { total_tokens: 16_541, tool_uses: 1, duration_ms: 3_427 },
        last_tool_name: "Glob",
      },
      tracker,
    );
    expect(progress.chunks[0]?.metadata?.subagent).toMatchObject({
      status: "running",
      activity: "Finding *.txt",
      lastToolName: "Glob",
      usage: { totalTokens: 16_541, toolUses: 1, durationMs: 3_427 },
    });
  });

  it("resolves task_updated events through the task id when tool_use_id is missing", () => {
    const tracker = new ClaudeSubagentTracker();
    parseClaudeCodeStreamEvent(spawnAgentEvent, tracker);
    parseClaudeCodeStreamEvent(
      {
        type: "system",
        subtype: "task_started",
        task_id: "task-1",
        tool_use_id: "toolu_agent_1",
        subagent_type: "general-purpose",
      },
      tracker,
    );

    const updated = parseClaudeCodeStreamEvent(
      {
        type: "system",
        subtype: "task_updated",
        task_id: "task-1",
        patch: { status: "completed", end_time: 1_783_195_491_569 },
      },
      tracker,
    );
    expect(updated.chunks[0]?.type).toBe("tool-result");
    expect(updated.chunks[0]?.metadata?.subagent).toMatchObject({
      id: "toolu_agent_1",
      status: "completed",
      endedAtMs: 1_783_195_491_569,
    });
  });

  it("does not list background shell commands as subagents", () => {
    const tracker = new ClaudeSubagentTracker();
    const shell = { type: "system", task_id: "shell-1", tool_use_id: "toolu_bash_1" };
    for (const event of [
      { ...shell, subtype: "task_started", task_type: "local_bash", description: "npm ci", is_backgrounded: true },
      { type: "system", subtype: "task_updated", task_id: "shell-1", patch: { status: "running" } },
      { ...shell, subtype: "task_notification", status: "completed", summary: "Command completed" },
    ]) expect(parseClaudeCodeStreamEvent(event, tracker).chunks).toEqual([]);
    expect(tracker.listActive()).toEqual([]);
    expect(tracker.has("toolu_bash_1")).toBe(false);

    const agent = parseClaudeCodeStreamEvent(
      { type: "system", subtype: "task_started", task_id: "task-2", tool_use_id: "toolu_agent_2", task_type: "local_agent", description: "Review" },
      tracker,
    );
    expect(agent.chunks[0]?.metadata?.subagent).toMatchObject({ id: "toolu_agent_2", status: "running" });
  });

  it("stamps subagent-internal messages and keeps their text out of the parent transcript", () => {
    const tracker = new ClaudeSubagentTracker();
    parseClaudeCodeStreamEvent(spawnAgentEvent, tracker);

    const inner = parseClaudeCodeStreamEvent(
      {
        type: "assistant",
        parent_tool_use_id: "toolu_agent_1",
        message: {
          content: [
            { type: "text", text: "Searching for files." },
            { type: "tool_use", id: "toolu_glob_1", name: "Glob", input: { pattern: "*.txt" } },
          ],
        },
      },
      tracker,
    );

    expect(inner.assistantText).toBe("");
    expect(inner.chunks.length).toBeGreaterThan(0);
    for (const chunk of inner.chunks) {
      expect(chunk.metadata?.subagentId).toBe("toolu_agent_1");
    }
  });

  it("completes the subagent from the Agent tool result and strips the agentId trailer", () => {
    const tracker = new ClaudeSubagentTracker();
    parseClaudeCodeStreamEvent(spawnAgentEvent, tracker);

    const result = parseClaudeCodeStreamEvent(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_agent_1",
              content: [
                { type: "text", text: "**2**\n\nThere are 2 .txt files." },
                { type: "text", text: "agentId: a55c4b4a (use SendMessage to continue)\n<usage>subagent_tokens: 17424</usage>" },
              ],
            },
          ],
        },
      },
      tracker,
    );

    expect(result.chunks).toHaveLength(1);
    const chunk = result.chunks[0]!;
    expect(chunk.type).toBe("tool-result");
    expect(chunk.metadata?.ok).toBe(true);
    expect(chunk.metadata?.subagent).toMatchObject({
      id: "toolu_agent_1",
      status: "completed",
      summary: "**2**\n\nThere are 2 .txt files.",
    });
  });

  it("allows the Agent tool in plan mode so subagents can research", async () => {
    const canUseTool = buildClaudeCanUseTool({
      runId: "run-1",
      cwd: "C:\repo",
      prompt: "test",
      modelId: "sonnet",
      inputMode: "plan",
      signal: new AbortController().signal,
    });

    await expect(
      canUseTool(
        "Agent",
        { description: "explore", prompt: "look around", subagent_type: "Explore" },
        { signal: new AbortController().signal, suggestions: [], toolUseID: "toolu_agent_2", requestId: "request-agent-2" },
      ),
    ).resolves.toMatchObject({ behavior: "allow" });
  });
});

describe("Claude per-model usage attribution", () => {
  // Shapes captured from Claude Code 2.1.302 stream-json with `--model sonnet`.
  const events = [
    { type: "system", subtype: "init", session_id: "s1", model: "claude-sonnet-5-5" },
    {
      type: "assistant",
      session_id: "s1",
      message: {
        id: "msg-1",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 14_300, cache_creation_input_tokens: 10_602 },
      },
    },
    {
      type: "result",
      subtype: "success",
      session_id: "s1",
      result: "ok",
      usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 14_300, cache_creation_input_tokens: 10_602 },
      modelUsage: {
        "claude-haiku-5-5": { inputTokens: 1_172, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
        "claude-sonnet-5-5": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 14_300, cacheCreationInputTokens: 10_602, contextWindow: 1_000_000 },
      },
    },
  ];

  const replay = (input: readonly unknown[]) => {
    const breakdown = new ClaudeModelUsageBreakdown("sonnet");
    const previous = new Map();
    let usage = { inputTokens: 0, outputTokens: 0 };
    const snapshots: Array<Record<string, unknown> | undefined> = [];
    for (const event of input) {
      const parsed = parseClaudeCodeStreamEvent(event);
      const update = mergeClaudeUsageUpdate(usage, previous, parsed);
      breakdown.apply(parsed, update.appliedDelta);
      usage = update.usage;
      snapshots.push(breakdown.snapshot());
    }
    return snapshots;
  };

  it("attributes streamed usage to the concrete model instead of the configured alias", () => {
    const snapshots = replay(events.slice(0, 2));
    expect(snapshots.at(-1)).toEqual({
      "claude-sonnet-5-5": { inputTokens: 24_904, outputTokens: 4, cachedInputTokens: 14_300, cacheCreationInputTokens: 10_602 },
    });
  });

  it("adopts Claude Code's per-model totals, including helper models, from the result event", () => {
    expect(replay(events).at(-1)).toEqual({
      "claude-haiku-5-5": { inputTokens: 1_172, outputTokens: 20 },
      "claude-sonnet-5-5": { inputTokens: 24_904, outputTokens: 4, cachedInputTokens: 14_300, cacheCreationInputTokens: 10_602 },
    });
  });

  it("learns the actual main model without usage and keeps a later helper separate", () => {
    const breakdown = new ClaudeModelUsageBreakdown("sonnet");
    breakdown.apply(parseClaudeCodeStreamEvent({ type: "system", subtype: "init", model: "sonnet" }), undefined);
    breakdown.apply(parseClaudeCodeStreamEvent({ type: "assistant", message: { model: "opus", content: [] } }), undefined);
    const helper = parseClaudeCodeStreamEvent({ type: "assistant", parent_tool_use_id: "helper", message: { model: "sonnet", content: [], usage: { input_tokens: 30, output_tokens: 5 } } });
    breakdown.apply(helper, helper.usage);
    expect(breakdown.primaryModel()).toBe("opus");
    expect(breakdown.withMainUsage({ inputTokens: 100, outputTokens: 20 })).toEqual({
      opus: { inputTokens: 100, outputTokens: 20 }, sonnet: { inputTokens: 30, outputTokens: 5 },
    });
  });

  it("falls back to the session model, then the configured model, and ignores synthetic messages", () => {
    const withoutMessageModel = [events[0], { ...events[1], message: { ...events[1]!.message, model: undefined } }];
    expect(Object.keys(replay(withoutMessageModel).at(-1) ?? {})).toEqual(["claude-sonnet-5-5"]);

    const noInit = [{ ...events[1], message: { ...events[1]!.message, model: "<synthetic>" } }];
    expect(Object.keys(replay(noInit).at(-1) ?? {})).toEqual(["sonnet"]);
  });
});

describe("Claude resumed-session usage", () => {
  // Measured with Claude Code 2.1.302: on resume, `modelUsage` is cumulative for the session
  // (the helper's 1,172 tokens are restored, not new) while `usage` covers this turn only.
  const firstTurn = {
    "claude-haiku-5-5": { inputTokens: 1_172, outputTokens: 20 },
    "claude-sonnet-5-5": { inputTokens: 24_906, outputTokens: 4, cachedInputTokens: 14_300, cacheCreationInputTokens: 10_602 },
  };
  const resumedCumulative = {
    "claude-haiku-5-5": { inputTokens: 1_172, outputTokens: 20 },
    "claude-sonnet-5-5": { inputTokens: 50_298, outputTokens: 9, cachedInputTokens: 28_600, cacheCreationInputTokens: 21_694 },
  };
  const resultTurnUsage = { inputTokens: 25_394, outputTokens: 5, cachedInputTokens: 14_300, cacheCreationInputTokens: 11_092 };

  it("subtracts the previous turn's session totals from a resumed turn", () => {
    expect(claudeTurnModelUsage({
      cumulative: resumedCumulative,
      resumed: true,
      previous: firstTurn,
      resultTurnUsage,
      sessionModel: "claude-sonnet-5-5",
    })).toEqual({
      "claude-sonnet-5-5": { inputTokens: 25_392, outputTokens: 5, cachedInputTokens: 14_300, cacheCreationInputTokens: 11_092 },
    });
  });

  it("uses the totals as-is for a fresh session or a model whose total restarted", () => {
    expect(claudeTurnModelUsage({ cumulative: firstTurn, resumed: false, previous: undefined, resultTurnUsage, sessionModel: "x" })).toBe(firstTurn);
    expect(claudeTurnModelUsage({
      cumulative: firstTurn,
      resumed: true,
      previous: resumedCumulative,
      resultTurnUsage,
      sessionModel: "claude-sonnet-5-5",
    })).toEqual(firstTurn);
  });

  it("falls back to the result's per-turn usage when no baseline was stored", () => {
    expect(claudeTurnModelUsage({ cumulative: resumedCumulative, resumed: true, previous: undefined, resultTurnUsage, sessionModel: "claude-sonnet-5-5" }))
      .toEqual({ "claude-sonnet-5-5": resultTurnUsage });
  });

  it("reads the stored baseline from the provider session payload", () => {
    expect(readClaudeSessionModelUsage({ runtimePayload: { sessionModelUsage: firstTurn } } as never)).toEqual(firstTurn);
    expect(readClaudeSessionModelUsage({ runtimePayload: { previousResponseId: "s1" } } as never)).toBeUndefined();
    expect(readClaudeSessionModelUsage(null)).toBeUndefined();
  });
});

describe("Claude resumed-turn aggregate usage", () => {
  it("does not keep session-cumulative cache counts for categories this turn did not use", () => {
    // The result's own aggregate is built from session-cumulative `modelUsage`.
    const cumulativeResultUsage = {
      inputTokens: 51_470,
      outputTokens: 29,
      cachedInputTokens: 28_600,
      cacheCreationInputTokens: 21_694,
      reasoningTokens: 40,
      maxTokens: 1_000_000,
      usedTokens: 25_000,
    };
    // This resumed turn only read from the cache: no cache writes, no reasoning.
    const turnBreakdown = { "claude-sonnet-5-5": { inputTokens: 14_302, outputTokens: 5, cachedInputTokens: 14_300 } };

    expect(claudeTurnAggregateUsage(cumulativeResultUsage, turnBreakdown)).toEqual({
      inputTokens: 14_302,
      outputTokens: 5,
      cachedInputTokens: 14_300,
      cacheCreationInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 14_307,
      totalProcessedTokens: 14_307,
      // Context-window fields describe the session, so they are kept.
      maxTokens: 1_000_000,
      usedTokens: 25_000,
    });
  });

  it("sums several models and handles a turn with no result usage", () => {
    expect(claudeTurnAggregateUsage(undefined, {
      "claude-sonnet-5-5": { inputTokens: 100, outputTokens: 10, cacheCreationInputTokens: 60 },
      "claude-haiku-5-5": { inputTokens: 50, outputTokens: 5, reasoningTokens: 3 },
    })).toEqual({
      inputTokens: 150,
      outputTokens: 15,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 60,
      reasoningTokens: 3,
      totalTokens: 165,
      totalProcessedTokens: 165,
    });
  });
});
