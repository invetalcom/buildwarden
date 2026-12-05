const KATEX_STYLESHEET = /[\\/]katex[\\/]dist[\\/]katex(\.min)?\.css$/;
const LEGACY_FONT_SOURCE = /,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g;

/**
 * KaTeX's stylesheet lists every font as woff2, woff and ttf, so Vite copies all three (40 extra
 * files) into each build. Every browser and Electron version we support loads woff2, so the
 * fallbacks are dropped from the `src` lists and never emitted.
 */
export const keepOnlyWoff2Fonts = (css: string): string => css.replace(LEGACY_FONT_SOURCE, "");

export const katexWoff2OnlyPlugin = () => ({
  name: "buildwarden:katex-woff2-only",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    return KATEX_STYLESHEET.test(id.split("?")[0] ?? id) ? { code: keepOnlyWoff2Fonts(code), map: null } : null;
  },
});
