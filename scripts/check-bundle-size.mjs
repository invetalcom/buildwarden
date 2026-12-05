// Usage: node scripts/check-bundle-size.mjs [--update]
// Checks the built desktop app against the size limits in scripts/bundle-size-limits.json, after
// `electron-vite build` (and, for app.asar, electron-builder). --update rewrites the limits to the
// current sizes plus headroom, for a change that grows the app on purpose.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = join(root, "apps/desktop");
const limitsFile = join(root, "scripts/bundle-size-limits.json");
const HEADROOM = 1.05;

const filesIn = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? filesIn(join(dir, entry.name)) : [join(dir, entry.name)]);
const totalSize = (files) => files.reduce((sum, file) => sum + statSync(file).size, 0);

/** The renderer entry chunk and every chunk it imports statically: the JavaScript that loads before the first page shows. */
const startupChunks = (assets) => {
  const entry = readdirSync(assets).find((file) => /^index-[\w-]+\.js$/.test(file));
  if (!entry) throw new Error(`No renderer entry chunk in ${assets}.`);
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const code = readFileSync(join(assets, file), "utf8");
    // Static imports and re-exports only; `import("…")` loads later.
    for (const match of code.matchAll(/(?:^|[;\n}])\s*(?:import|export)\s*(?:[\w*{}\s,$]+from\s*)?["']\.\/([^"']+\.js)["']/g)) visit(match[1]);
  };
  visit(entry);
  return [...seen].map((file) => join(assets, file));
};

// electron-builder names each output folder after its target: win-unpacked, linux-arm64-unpacked, mac-arm64…
const TARGET_PLATFORMS = [["win", "win32"], ["linux", "linux"], ["mac", "darwin"]];

/** Every packaged app.asar under release/, with the platform it was packaged for (not the one running this). */
const packagedArchives = () => {
  const release = join(desktop, "release");
  if (!existsSync(release)) return [];
  return readdirSync(release).flatMap((dir) => {
    const platform = TARGET_PLATFORMS.find(([prefix]) => dir.startsWith(prefix))?.[1];
    const candidates = [join(release, dir, "resources/app.asar"), join(release, dir, "BuildWarden.app/Contents/Resources/app.asar")];
    const file = candidates.find((candidate) => existsSync(candidate));
    return platform && file ? [{ platform, file }] : [];
  });
};

const out = join(desktop, "out");
if (!existsSync(out)) throw new Error("Build the desktop app first (electron-vite build).");
const assets = join(out, "renderer/assets");
const measured = {
  main: totalSize(filesIn(join(out, "main"))),
  preload: totalSize(filesIn(join(out, "preload"))),
  rendererStartupJs: totalSize(startupChunks(assets)),
  rendererCss: totalSize(readdirSync(assets).filter((file) => file.endsWith(".css")).map((file) => join(assets, file))),
};
// The archive holds the native modules of one platform, so each target platform has its own limit;
// a Windows package built on Linux is still checked against the Windows limit. With several
// architectures of one platform, the largest archive counts.
for (const { platform, file } of packagedArchives()) {
  const key = `appAsar-${platform}`;
  measured[key] = Math.max(measured[key] ?? 0, statSync(file).size);
}

const format = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
const limits = existsSync(limitsFile) ? JSON.parse(readFileSync(limitsFile, "utf8")) : {};

const withHeadroom = (bytes) => Math.ceil(bytes * HEADROOM / 1024) * 1024;

if (process.argv.includes("--update")) {
  const next = Object.fromEntries(Object.entries(measured).map(([key, bytes]) => [key, withHeadroom(bytes)]));
  writeFileSync(limitsFile, `${JSON.stringify({ ...limits, ...next }, null, 2)}\n`);
  console.log(`Updated ${relative(root, limitsFile)}.`);
}

const current = existsSync(limitsFile) ? JSON.parse(readFileSync(limitsFile, "utf8")) : {};
const over = {};
for (const [key, bytes] of Object.entries(measured)) {
  const limit = current[key];
  if (typeof limit === "number" && bytes > limit) over[key] = withHeadroom(bytes);
  console.log(`${key in over ? "OVER " : "ok   "} ${key.padEnd(18)} ${format(bytes).padStart(9)}${typeof limit === "number" ? ` of ${format(limit)}` : " (no limit)"}`);
}
if (Object.keys(over).length) {
  // Spelled out, so a limit of a platform that cannot be packaged locally can be copied from the CI log.
  console.error(`\nThe app grew past its size limit. Find what grew, or, if the growth is intended, run \`node scripts/check-bundle-size.mjs --update\` or set these limits in ${relative(root, limitsFile)}:\n${JSON.stringify(over, null, 2)}`);
  process.exit(1);
}
