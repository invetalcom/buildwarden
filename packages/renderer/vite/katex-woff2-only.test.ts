import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { katexWoff2OnlyPlugin, keepOnlyWoff2Fonts } from "./katex-woff2-only";

const katexStylesheetPath = (): string => {
  const rendererDirectory = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
  return createRequire(`${rendererDirectory}/package.json`).resolve("katex/dist/katex.min.css");
};

describe("keepOnlyWoff2Fonts", () => {
  it("leaves only woff2 sources in KaTeX's stylesheet", () => {
    const css = readFileSync(katexStylesheetPath(), "utf8");
    const stripped = keepOnlyWoff2Fonts(css);

    expect(css).toMatch(/\.ttf\)/);
    expect(stripped).not.toMatch(/\.(woff|ttf)\)/);
    expect(stripped.match(/\.woff2\)/g)?.length).toBe(css.match(/\.woff2\)/g)?.length);
    expect(stripped.match(/@font-face/g)?.length).toBe(css.match(/@font-face/g)?.length);
  });

  it("only transforms the KaTeX stylesheet", () => {
    const plugin = katexWoff2OnlyPlugin();
    const css = 'src:url(a.woff2) format("woff2"),url(a.woff) format("woff")';

    expect(plugin.transform(css, "/x/node_modules/katex/dist/katex.min.css")?.code).toBe('src:url(a.woff2) format("woff2")');
    expect(plugin.transform(css, "/x/src/styles.css")).toBeNull();
  });
});
