import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DIFF_THEMES, HIGHLIGHTED_SHIKI_LANGUAGES, PIERRE_DIFFS_IMPORT_STUBS, restrictShikiLanguages, stubPierreDiffsImports } from "./shiki-language-subset";

const readShikiLanguageMap = (): string => {
  // Shiki is a dependency of @pierre/diffs, whose exports are import-only, so resolve from its real directory.
  const pierreDirectory = realpathSync(fileURLToPath(new URL("../node_modules/@pierre/diffs", import.meta.url)));
  const shikiPackage = createRequire(join(pierreDirectory, "package.json")).resolve("shiki/package.json");
  const distDirectory = join(dirname(shikiPackage), "dist");
  const moduleName = readdirSync(distDirectory).find((name) => /^langs-bundle-full-.+\.mjs$/.test(name));
  if (!moduleName) throw new Error("Shiki language map module not found.");
  return readFileSync(join(distDirectory, moduleName), "utf8");
};

describe("restrictShikiLanguages", () => {
  it("keeps real grammars only for highlighted languages in Shiki's language map", () => {
    const restricted = restrictShikiLanguages(readShikiLanguageMap(), HIGHLIGHTED_SHIKI_LANGUAGES);
    const imported = [...restricted.matchAll(/import\("@shikijs\/langs\/([^"]+)"\)/g)].map((match) => match[1]);

    expect(new Set(imported)).toEqual(HIGHLIGHTED_SHIKI_LANGUAGES);
    expect(restricted).toContain('"id": "emacs-lisp"');
  });

  it("resolves other languages and their aliases to a plain-text grammar", async () => {
    const source = `const bundledLanguagesInfo = [
\t{
\t\t"id": "actionscript-3",
\t\t"name": "ActionScript",
\t\t"aliases": ["actionscript", "as3"],
\t\t"import": (() => import("@shikijs/langs/actionscript-3"))
\t},
\t{
\t\t"id": "go",
\t\t"name": "Go",
\t\t"import": (() => import("@shikijs/langs/go"))
\t}
];`;
    const restricted = restrictShikiLanguages(source, new Set(["go"]));
    const plainLoader = /"import": (\(\(\) => Promise\.resolve\(.+\)\))/.exec(restricted)?.[1];

    expect(restricted).toContain('import("@shikijs/langs/go")');
    expect(restricted).not.toContain("@shikijs/langs/actionscript-3");
    const loaded = await (new Function(`return ${plainLoader ?? ""}`)() as () => Promise<{ default: unknown }>)();
    expect(loaded.default).toEqual([
      { name: "actionscript-3", aliases: ["actionscript", "as3"], scopeName: "text.plain.actionscript-3", patterns: [] },
    ]);
  });

  it("fails when the module layout no longer matches", () => {
    expect(() => restrictShikiLanguages("export const bundledLanguages = {};", new Set(["go"]))).toThrow(/no language entries matched/);
    expect(() => restrictShikiLanguages(readShikiLanguageMap(), new Set(["go", "not-a-language"]))).toThrow(/unknown: not-a-language/);
  });
});

describe("stubPierreDiffsImports", () => {
  const pierreDirectory = realpathSync(fileURLToPath(new URL("../node_modules/@pierre/diffs", import.meta.url)));
  const themingDirectory = realpathSync(join(pierreDirectory, "..", "theming"));
  const files = [
    join(pierreDirectory, "dist", "highlighter", "shared_highlighter.js"),
    join(pierreDirectory, "dist", "highlighter", "backends", "shiki.js"),
    join(pierreDirectory, "dist", "highlighter", "themes", "themeResolver.js"),
    join(themingDirectory, "dist", "collections", "shiki.js"),
    join(themingDirectory, "dist", "collections", "pierre.js"),
  ];

  it("keeps only the shiki-js engine and the two Pierre themes the diff viewer uses", () => {
    const stubbed = files.map((file) => {
      const code = stubPierreDiffsImports(readFileSync(file, "utf8"), file);
      expect(code, file).not.toBeNull();
      return code ?? "";
    });
    expect(stubbed.every((code) => PIERRE_DIFFS_IMPORT_STUBS.length === files.length && code.length > 0)).toBe(true);
    const remaining = stubbed.join("\n");
    expect(remaining).not.toMatch(/import\("(\.\/backends\/highlights\.js|shiki\/wasm|shiki\/engine\/oniguruma|@pierre\/highlights[^"]*|@shikijs\/themes\/[^"]+)"\)/);
    expect(remaining).toContain('import("shiki/engine/javascript")');
    expect([...remaining.matchAll(/import\("@pierre\/theme\/([^"]+)"\)/g)].map((match) => match[1]).sort()).toEqual([...DIFF_THEMES].sort());
    expect(remaining).toContain('Theme \\"github-dark\\" is not bundled with BuildWarden');
  });

  it("leaves other modules alone and fails when a covered module changed", () => {
    expect(stubPierreDiffsImports("import(\"x\")", "/repo/src/app.ts")).toBeNull();
    expect(() => stubPierreDiffsImports("export {};", files[0]!)).toThrow(/Could not restrict @pierre\/diffs/);
    expect(() => stubPierreDiffsImports('import("@pierre/theme/pierre-dark-soft")', files[4]!)).toThrow(/kept 0/);
  });
});
