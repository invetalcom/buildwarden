import { brotliCompressSync, constants } from "node:zlib";
import type { Plugin } from "vite";

const CATALOG_FILE = "/packages/shared/src/integrated-skills-catalog.ts";
const CATALOG_START = /export const INTEGRATED_SKILLS_CATALOG: IntegratedSkillDefinition\[\] = /;
const CATALOG_END = /;\s*export const INTEGRATED_SKILLS_BY_ID\b/;

/**
 * The bundled skills catalog is ~3.7 MB of string literals in the main bundle. app.asar stores files
 * uncompressed, so this plugin ships the catalog as Brotli-compressed JSON instead and decompresses it
 * the first time a skill is listed or loaded (the module is already imported on demand).
 */
export const compressedSkillsCatalogPlugin = (): Plugin => ({
  name: "buildwarden:compressed-skills-catalog",
  enforce: "pre",
  transform(code, id) {
    if (!id.replace(/\\/g, "/").endsWith(CATALOG_FILE)) return null;
    const start = CATALOG_START.exec(code);
    const end = CATALOG_END.exec(code);
    if (!start || !end || end.index < start.index) {
      this.error("integrated-skills-catalog.ts no longer has the expected INTEGRATED_SKILLS_CATALOG literal.");
    }
    const literal = code.slice(start.index + start[0].length, end.index);
    // Parse to make sure the literal is plain JSON, then store it minified.
    const json = JSON.stringify(JSON.parse(literal));
    const compressed = brotliCompressSync(Buffer.from(json, "utf8"), {
      params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: json.length },
    }).toString("base64");
    return {
      code: [
        'import { brotliDecompressSync } from "node:zlib";',
        `export const INTEGRATED_SKILLS_CATALOG = JSON.parse(brotliDecompressSync(Buffer.from(${JSON.stringify(compressed)}, "base64")).toString("utf8"));`,
        "export const INTEGRATED_SKILLS_BY_ID = Object.fromEntries(INTEGRATED_SKILLS_CATALOG.map((skill) => [skill.id, skill]));",
      ].join("\n"),
      map: null,
    };
  },
});
