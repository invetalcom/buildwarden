import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mermaidLayoutSubsetPlugin, removeMermaidElkLayouts } from "./mermaid-layout-subset";

const mermaidCoreDirectory = () =>
  join(realpathSync(fileURLToPath(new URL("../node_modules/mermaid", import.meta.url))), "dist", "chunks", "mermaid.core");

describe("removeMermaidElkLayouts", () => {
  it("leaves ELK out of Mermaid's layout registry and keeps dagre", () => {
    const directory = mermaidCoreDirectory();
    const registries = readdirSync(directory)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => readFileSync(join(directory, name), "utf8"))
      .filter((code) => code.includes("registerDefaultLayoutLoaders"));
    expect(registries).toHaveLength(1);
    const restricted = removeMermaidElkLayouts(registries[0]!);
    expect(restricted).not.toBeNull();
    // The loader function stays defined; nothing registers or imports it any more.
    expect(restricted).not.toContain("elkLayoutLoaders()");
    expect(restricted).toContain('name: "dagre"');
    expect(restricted).toMatch(/var LAST_RESORT_LAYOUT = "dagre"/);
  });

  it("fails the build when Mermaid loaded but its registry no longer matches", () => {
    const plugin = mermaidLayoutSubsetPlugin();
    plugin.buildStart();
    expect(plugin.transform("export const x = 1;", "/repo/node_modules/mermaid/dist/chunks/mermaid.core/chunk-X.mjs")).toBeNull();
    expect(() => plugin.buildEnd()).toThrow(/ELK layouts/);
    plugin.buildStart();
    expect(() => plugin.buildEnd()).not.toThrow();
  });
});
