/**
 * Shiki registers ~240 lazily imported grammars and Vite emits a chunk for each of them, in both the
 * desktop renderer and the embedded web build. Only the languages below keep their real grammar. Every
 * other id (and alias) still resolves, to an empty grammar that renders as plain text, because
 * @pierre/diffs throws for languages that are missing from Shiki's map.
 */
export const HIGHLIGHTED_SHIKI_LANGUAGES = new Set([
  "astro",
  "bat",
  "c",
  "clojure",
  "cmake",
  "cpp",
  "csharp",
  "css",
  "csv",
  "dart",
  "diff",
  "docker",
  "dotenv",
  "elixir",
  "erlang",
  "fsharp",
  "git-commit",
  "git-rebase",
  "go",
  "graphql",
  "groovy",
  "haskell",
  "hcl",
  "html",
  "http",
  "ini",
  "java",
  "javascript",
  "json",
  "json5",
  "jsonc",
  "jsonl",
  "jsx",
  "kotlin",
  "less",
  "log",
  "lua",
  "make",
  "markdown",
  "mdx",
  "nginx",
  "nix",
  "objective-c",
  "perl",
  "php",
  "powershell",
  "prisma",
  "proto",
  "python",
  "r",
  "ruby",
  "rust",
  "sass",
  "scala",
  "scss",
  "shellscript",
  "sql",
  "svelte",
  "swift",
  "terraform",
  "toml",
  "tsx",
  "typescript",
  "vue",
  "xml",
  "yaml",
  "zig",
]);

const SHIKI_LANGUAGE_MAP_MODULE = /[\\/]shiki[\\/]dist[\\/]langs-bundle-full-[^\\/]+\.mjs$/;
const LANGUAGE_ENTRY = /\{\s*"id": "([^"]+)",[^{}]*?"import": \(\(\) => import\("@shikijs\/langs\/\1"\)\)\s*\}/g;
const LANGUAGE_IMPORT = /"import": \(\(\) => import\("@shikijs\/langs\/[^"]+"\)\)/;
const LANGUAGE_ALIASES = /"aliases": (\[[^\]]*\])/;

export const restrictShikiLanguages = (code: string, highlighted: ReadonlySet<string>): string => {
  const seen = new Set<string>();
  const restricted = code.replace(LANGUAGE_ENTRY, (entry, id: string) => {
    seen.add(id);
    if (highlighted.has(id)) return entry;
    const aliases = JSON.parse(LANGUAGE_ALIASES.exec(entry)?.[1] ?? "[]") as string[];
    const plainGrammar = JSON.stringify([{ name: id, aliases, scopeName: `text.plain.${id}`, patterns: [] }]);
    return entry.replace(LANGUAGE_IMPORT, `"import": (() => Promise.resolve({ default: ${plainGrammar} }))`);
  });
  const missing = [...highlighted].filter((id) => !seen.has(id));
  if (seen.size === 0 || missing.length > 0) {
    // A Shiki upgrade changed the module layout or renamed a language: fail instead of silently shipping all grammars.
    throw new Error(`Could not restrict Shiki languages (${seen.size === 0 ? "no language entries matched" : `unknown: ${missing.join(", ")}`}).`);
  }
  return restricted;
};

/**
 * @pierre/diffs can also highlight with its own "highlights" engine or Shiki's WASM engine, and offers
 * ~75 TextMate and ~75 Zed themes. The diff viewer passes neither a highlighter nor a theme, so it
 * always uses Pierre's default: the "shiki-js" engine with `pierre-dark` / `pierre-light`. Each
 * module below keeps that path; every other one rejects with a clear error instead of shipping a
 * chunk that is never loaded.
 */
export const DIFF_THEMES = new Set(["pierre-dark", "pierre-light"]);

type DynamicImportStub = Readonly<{
  module: RegExp;
  /** Matches the dynamic imports to replace; the first group names what the import loads. */
  imports: RegExp;
  /** How many imports the module has to contain, so a changed layout fails the build. */
  expected: number | "some";
  keep?: (name: string) => boolean;
  error: (name: string) => string;
}>;

const modulePath = (...parts: string[]) => new RegExp(`[\\\\/]${parts.map((part) => part.replace(/[.]/g, "\\.")).join("[\\\\/]")}$`);

export const PIERRE_DIFFS_IMPORT_STUBS: readonly DynamicImportStub[] = [
  {
    module: modulePath("@pierre", "diffs", "dist", "highlighter", "shared_highlighter.js"),
    imports: /import\("(\.\/backends\/highlights\.js)"\)/g,
    expected: 1,
    error: () => "The \"highlights\" highlighter is not bundled with BuildWarden; use \"shiki-js\".",
  },
  {
    module: modulePath("@pierre", "diffs", "dist", "highlighter", "backends", "shiki.js"),
    imports: /import\("(shiki\/engine\/oniguruma|shiki\/wasm)"\)/g,
    expected: 2,
    error: () => "The \"shiki-wasm\" highlighter is not bundled with BuildWarden; use \"shiki-js\".",
  },
  {
    module: modulePath("@pierre", "diffs", "dist", "highlighter", "themes", "themeResolver.js"),
    imports: /import\("(@pierre\/highlights\/themes\/loader)"\)/g,
    expected: 1,
    error: () => "Zed themes for the \"highlights\" highlighter are not bundled with BuildWarden.",
  },
  {
    module: modulePath("@pierre", "theming", "dist", "collections", "shiki.js"),
    imports: /import\("@shikijs\/themes\/([^"]+)"\)/g,
    expected: "some",
    error: (name) => `Theme "${name}" is not bundled with BuildWarden; diffs use ${[...DIFF_THEMES].join(" and ")}.`,
  },
  {
    module: modulePath("@pierre", "theming", "dist", "collections", "pierre.js"),
    imports: /import\("@pierre\/theme\/([^"]+)"\)/g,
    expected: "some",
    keep: (name) => DIFF_THEMES.has(name),
    error: (name) => `Theme "${name}" is not bundled with BuildWarden; diffs use ${[...DIFF_THEMES].join(" and ")}.`,
  },
];

/** Replaces the dynamic imports a stub names with rejected promises; null when no stub covers `id`. */
export const stubPierreDiffsImports = (code: string, id: string, stubs: readonly DynamicImportStub[] = PIERRE_DIFFS_IMPORT_STUBS): string | null => {
  const stub = stubs.find((entry) => entry.module.test(id));
  if (!stub) return null;
  let found = 0;
  let kept = 0;
  const stubbed = code.replace(stub.imports, (entry, name: string) => {
    found += 1;
    if (stub.keep?.(name)) {
      kept += 1;
      return entry;
    }
    return `Promise.reject(new Error(${JSON.stringify(stub.error(name))}))`;
  });
  const keptAll = stub.keep ? kept === DIFF_THEMES.size : true;
  if ((stub.expected === "some" ? found === 0 : found !== stub.expected) || !keptAll) {
    // A @pierre/diffs upgrade changed the module layout: fail instead of silently shipping or losing code.
    throw new Error(`Could not restrict @pierre/diffs in ${id} (found ${String(found)} imports, kept ${String(kept)}).`);
  }
  return stubbed;
};

export const shikiLanguageSubsetPlugin = (highlighted: ReadonlySet<string> = HIGHLIGHTED_SHIKI_LANGUAGES) => ({
  name: "buildwarden:shiki-language-subset",
  apply: "build" as const,
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (SHIKI_LANGUAGE_MAP_MODULE.test(id)) return { code: restrictShikiLanguages(code, highlighted), map: null };
    const stubbed = stubPierreDiffsImports(code, id);
    return stubbed === null ? null : { code: stubbed, map: null };
  },
});
