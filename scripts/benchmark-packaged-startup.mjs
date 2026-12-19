// Usage: node scripts/benchmark-packaged-startup.mjs [path/to/BuildWarden.exe] [--runs=N]
// Measures startup of the actual packaged archive with fresh profiles, from bootstrap to:
//   readyMs        Electron's `ready` event
//   windowMs       the main window's first paint (`ready-to-show`)
//   contentMs      the app shell with its first page, after the first snapshot
//   interactiveMs  the page answering within 50 ms, so typing is not held up by startup work
//   refreshMs      populated profile only, median of five snapshot reads after startup
// Inspector attachment time and OS process creation are excluded. No production files change.
// --runs=N repeats each scenario and prints the median.
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const runs = Math.max(1, Number(args.find((arg) => arg.startsWith("--runs="))?.slice(7) ?? 1));
const executable = resolve(args.find((arg) => !arg.startsWith("--")) ?? "apps/desktop/release/win-unpacked/BuildWarden.exe");
const root = mkdtempSync(join(tmpdir(), "bw-benchmark-"));
console.log(`Isolated profiles retained at ${root}`);

/** Runs inside the app's main process, before its bootstrap code. */
function instrument(executablePath, profilePath, measureRefresh) {
  const require = process.getBuiltinModule("module").createRequire(executablePath);
  const { app, BrowserWindow } = require("electron");
  app.setPath("userData", profilePath);
  // A benchmark copy must never take over the installed app's deep links.
  app.setAsDefaultProtocolClient = () => true;
  BrowserWindow.prototype.show = function () {};
  const started = performance.now();
  const since = () => Math.round(performance.now() - started);
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  let readyMs;
  let reported = false;
  app.once("ready", () => { readyMs = since(); });
  const report = (result) => {
    if (reported) return;
    reported = true;
    console.error(`BW_STARTUP_RESULT ${JSON.stringify({ readyMs, ...result, packaged: app.isPackaged })}`);
    app.quit();
  };
  // Older versions can open a hidden storage migration window. Only the app window counts.
  app.on("browser-window-created", (_event, window) => {
    window.webContents.setBackgroundThrottling(false);
    // Some already-visible native windows never emit ready-to-show. Track paint
    // independently so a missing paint observation cannot suppress page timing.
    let windowMs;
    window.once("ready-to-show", () => { windowMs ??= since(); });
    window.webContents.on("dom-ready", async () => {
      if (!/index\.html(?:$|[?#])/.test(window.webContents.getURL())) return;
      const run = (code) => window.webContents.executeJavaScript(code);
      try {
        let contentMs;
        for (let attempt = 0; attempt < 1500 && contentMs === undefined; attempt += 1) {
          if (await run("Boolean(document.querySelector('[data-startup-ready]'))")) {
            // Hidden windows can suppress animation frames. Time the committed
            // content here and report the first paint separately when available.
            contentMs = since();
          } else await wait(10);
        }
        if (windowMs === undefined) {
          const paint = await run("performance.getEntriesByName('first-paint')[0]?.startTime");
          if (typeof paint === "number") {
            const age = await run("performance.now()") - paint;
            windowMs = Math.round(since() - age);
          }
        }
        let interactiveMs;
        for (let attempt = 0; contentMs !== undefined && attempt < 1500 && interactiveMs === undefined; attempt += 1) {
          const sent = performance.now();
          const delay = await run("new Promise((done) => { const start = performance.now(); setTimeout(() => done(performance.now() - start), 0); })");
          if (delay < 50 && performance.now() - sent < 50) interactiveMs = since();
          else await wait(10);
        }
        if (contentMs === undefined) report({ windowMs, error: "The first page did not show within 15 s." });
        else if (interactiveMs === undefined) report({ windowMs, contentMs, error: "The page did not answer within 50 ms for 15 s." });
        else if (measureRefresh) {
          const refreshMs = await run(`(async () => {
            const samples = [];
            for (let i = 0; i < 5; i++) {
              const start = performance.now();
              const value = await window.buildwarden.refreshSnapshot();
              // Include decoding on newer builds and support the old object bridge for comparisons.
              const snapshot = typeof value === "string" ? JSON.parse(value) : value;
              if (snapshot.projects[0]?.runs.length !== 5000) throw new Error("Missing benchmark runs");
              samples.push(performance.now() - start);
            }
            return Math.round(samples.sort((a, b) => a - b)[2]);
          })()`);
          report({ windowMs, contentMs, interactiveMs, refreshMs });
        } else report({ windowMs, contentMs, interactiveMs });
      } catch (error) {
        report({ windowMs, error: String(error) });
      }
    });
  });
}

async function measure(profile, disabled, measureRefresh) {
  mkdirSync(profile, { recursive: true });
  const env = { ...process.env, APPDATA: profile, LOCALAPPDATA: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_COMPILE_CACHE;
  if (disabled) env.NODE_DISABLE_COMPILE_CACHE = "1";
  else delete env.NODE_DISABLE_COMPILE_CACHE;
  let child;
  try {
    child = spawn(executable, ["--inspect-brk=127.0.0.1:0"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    if (process.platform === "win32" && error?.code === "UNKNOWN") {
      throw new Error("Windows refused to start the executable. Smart App Control blocks new unsigned builds; "
        + "see docs/startup-performance.md for how to benchmark the package with Electron's own executable.", { cause: error });
    }
    throw error;
  }
  let socket;
  let output = "";
  let connecting = false;
  let result;
  let failure;
  const deadline = setTimeout(() => { failure = new Error(`Startup timed out: ${output.slice(-1500)}`); child.kill(); }, 60000);
  const exited = new Promise((done) => child.once("close", done));
  child.once("error", (error) => { failure = error; });
  child.stderr.on("data", async (chunk) => {
    output += chunk;
    const measured = output.match(/BW_STARTUP_RESULT (\{[^\r\n]+\})/);
    if (measured) result = JSON.parse(measured[1]);
    // Match the whole id: stderr can arrive in pieces, and a cut-off URL would never connect.
    const url = output.match(/ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
    if (!url || connecting) return;
    connecting = true;
    try {
      socket = new WebSocket(url);
      let sequence = 0;
      const pending = new Map();
      const send = (method, params = {}) => new Promise((done) => {
        pending.set(++sequence, done);
        socket.send(JSON.stringify({ id: sequence, method, params }));
      });
      // Pause before each script runs until the first module of the app's main process starts. V8 does not
      // pause for the entry module itself, only for the chunks it imports, and a line breakpoint would
      // depend on the minified layout of the bundle. The pause can also be --inspect-brk's "Break on start",
      // which then takes the place of the instrumentation pause, so any pause in an app script counts.
      const appScripts = new Set();
      let instrumentation;
      socket.onmessage = async ({ data }) => {
        const message = JSON.parse(data);
        if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id); return; }
        if (message.method === "Debugger.scriptParsed" && /[/\\]out[/\\]main[/\\]/.test(message.params.url)) {
          appScripts.add(message.params.scriptId);
          return;
        }
        if (message.method !== "Debugger.paused") return;
        const frame = message.params.callFrames[0];
        if (!appScripts.has(frame?.location.scriptId)) { await send("Debugger.resume"); return; }
        const setup = await send("Debugger.evaluateOnCallFrame", {
          callFrameId: frame.callFrameId,
          expression: `(${instrument.toString()})(${JSON.stringify(executable)}, ${JSON.stringify(profile)}, ${measureRefresh})`,
        });
        if (setup.error || setup.result?.exceptionDetails) {
          failure = new Error(JSON.stringify(setup)); child.kill(); return;
        }
        await send("Debugger.removeBreakpoint", { breakpointId: instrumentation });
        await send("Debugger.resume");
        socket.close();
      };
      await new Promise((done, reject) => { socket.onopen = done; socket.onerror = reject; });
      await send("Debugger.enable");
      instrumentation = (await send("Debugger.setInstrumentationBreakpoint", { instrumentation: "beforeScriptExecution" })).result?.breakpointId;
      await send("Runtime.runIfWaitingForDebugger");
    } catch (error) { failure = error; child.kill(); }
  });
  const code = await exited;
  clearTimeout(deadline);
  socket?.close();
  if (failure) throw failure;
  if (code !== 0 || !result) throw new Error(`No startup result (${code}): ${output.slice(-2000)}`);
  if (result.error) throw new Error(`Could not read the page: ${result.error}`);
  return result;
}

const median = (values) => {
  const sorted = values.filter((value) => typeof value === "number").sort((left, right) => left - right);
  if (!sorted.length) return undefined;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};

// Only seed the disposable profile just initialized by this package. No user database is copied.
const populate = (profile) => {
  const db = new DatabaseSync(join(profile, "data", "buildwarden.sqlite"));
  try {
    db.exec(`
      begin;
      insert into projects (id,name,repo_path,default_branch,created_at,updated_at)
        values ('bench','Benchmark','benchmark','main',datetime('now'),datetime('now'));
      insert into provider_accounts (id,provider_type,label,api_key_ref,created_at,updated_at)
        values ('bench','codex-cli','Benchmark','',datetime('now'),datetime('now'));
      insert into models (id,provider_account_id,model_id,display_name,created_at,updated_at)
        values ('bench','bench','default','Default',datetime('now'),datetime('now'));
      with recursive ids(i) as (values(1) union all select i+1 from ids where i<5000)
      insert into runs (id,project_id,provider_account_id,model_id,harness_type,prompt,status,branch_name,worktree_path,workspace_type,created_at,updated_at)
        select 'run-'||i,'bench','bench','bench','codex-app-server','Task '||i,'completed','main','benchmark','local',datetime('now'),datetime('now') from ids;
      insert into chats (id,provider_account_id,model_id,prompt,status,created_at,updated_at)
        select id,'bench','bench',prompt,'completed',created_at,updated_at from runs limit 2000;
      commit;
    `);
  } finally {
    db.close();
  }
};

// Each scenario starts from its own profile: the first run of "cold" fills the compile cache that "warm" reuses.
const scenarios = [
  { label: "disabled", profile: "disabled", disabled: true },
  { label: "disabled-warm-profile", profile: "disabled", disabled: true },
  { label: "cold", profile: "cached", disabled: false },
  { label: "warm", profile: "cached", disabled: false },
  { label: "populated", profile: "cached", disabled: false },
];
const samples = new Map(scenarios.map(({ label }) => [label, []]));
for (let index = 0; index < runs; index += 1) {
  for (const { label, profile, disabled } of scenarios) {
    const path = join(root, `${profile}-${index}`);
    if (label === "populated") populate(path);
    const result = await measure(path, disabled, label === "populated");
    samples.get(label).push(result);
    if (runs > 1) console.log(JSON.stringify({ label, run: index + 1, ...result }));
  }
}
for (const { label } of scenarios) {
  const results = samples.get(label);
  const summary = Object.fromEntries(["readyMs", "windowMs", "contentMs", "interactiveMs", "refreshMs"].map((key) => [key, median(results.map((result) => result[key]))]));
  console.log(JSON.stringify({ label, ...(runs > 1 ? { median: true, runs } : {}), ...summary, packaged: results[0].packaged }));
}
