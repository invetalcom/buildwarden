import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("clipboard", () => {
  it("copies only through writeClipboardText", () => {
    const offenders: string[] = [];
    const collect = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) { if (entry !== "node_modules") collect(full); continue; }
        if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry) || full.endsWith(join("lib", "clipboard.ts"))) continue;
        if (/navigator\.clipboard\??\.writeText/.test(readFileSync(full, "utf8"))) offenders.push(full);
      }
    };
    collect(join(__dirname, ".."));
    collect(join(__dirname, "..", "..", "..", "..", "apps", "web", "src"));
    // Plain-HTTP pages (the web version on a Tailscale address) have no async clipboard API;
    // the helper falls back to the legacy copy command there.
    expect(offenders).toEqual([]);
  });
});
