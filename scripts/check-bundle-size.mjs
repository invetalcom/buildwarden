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

const packagedArchive = () => {
  const release = join(desktop, "release");
  if (!existsSync(release)) return null;
  for (const dir of readdirSync(release)) {
    const candidates = [join(release, dir, "resources/app.asar"), join(release, dir, "BuildWarden.app/Contents/Resources/app.asar")];
    const found = candidates.find((file) => existsSync(file));
    if (found) return found;
  }
  return null;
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
const archive = packagedArchive();
// The archive holds the native modules of one platform, so each platform has its own limit.
if (archive) measured[`appAsar-${process.platform}`] = statSync(archive).size;

const format = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
const limits = existsSync(limitsFile) ? JSON.parse(readFileSync(limitsFile, "utf8")) : {};

if (process.argv.includes("--update")) {
  const next = Object.fromEntries(Object.entries(measured).map(([key, bytes]) => [key, Math.ceil(bytes * HEADROOM / 1024) * 1024]));
  writeFileSync(limitsFile, `${JSON.stringify({ ...limits, ...next }, null, 2)}\n`);
  console.log(`Updated ${relative(root, limitsFile)}.`);
}

const current = existsSync(limitsFile) ? JSON.parse(readFileSync(limitsFile, "utf8")) : {};
let failed = false;
for (const [key, bytes] of Object.entries(measured)) {
  const limit = current[key];
  const over = typeof limit === "number" && bytes > limit;
  failed ||= over;
  console.log(`${over ? "OVER " : "ok   "} ${key.padEnd(18)} ${format(bytes).padStart(9)}${typeof limit === "number" ? ` of ${format(limit)}` : " (no limit)"}`);
}
if (failed) {
  console.error("\nThe app grew past its size limit. Find what grew, or run `node scripts/check-bundle-size.mjs --update` if the growth is intended.");
  process.exit(1);
}
