import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MIN_SPLIT_MARKDOWN_LENGTH, splitResponseMarkdownBlocks } from "./response-markdown-blocks";
import { ResponseMarkdownBlock, ResponseMarkdownBody } from "./response-markdown-body";

const fill = (text: string) => `${"Padding paragraph with **bold** and `code`.\n\n".repeat(Math.ceil(MIN_SPLIT_MARKDOWN_LENGTH / 40))}${text}`;

const FIXTURES: Record<string, string> = {
  mixed: [
    "# Summary", "",
    "Intro paragraph with a [link](https://example.com), `inline <div>` code and <https://example.org>.", "",
    "```tsx", "const view = <div className=\"x\" />;", "", "", "export default view;", "```", "",
    "- tight one", "- tight two", "  - nested", "", "- loose after blank", "",
    "1. first", "", "   continued paragraph in the first item", "", "2. second", "",
    "Paragraph between lists.", "", "3. third starts a new list", "",
    "| a | b |", "|---|---|", "| 1 | 2 |", "",
    "> quote one", "", "> quote two", "",
    "---", "",
    "- [ ] task", "- [x] done", "",
    "Setext heading", "==============", "",
    "    indented code", "", "    more indented code", "",
    "~~~", "```", "", "still code", "~~~", "",
    "Final ~~strike~~ text.",
  ].join("\n"),
  longFence: ["Text before.", "", "````md", "```js", "", "inner();", "```", "", "````", "", "After the fence."].join("\n"),
  unclosedFence: ["Streaming text.", "", "```python", "def f():", "", "    return 1"].join("\n"),
  orderedAfterParagraph: ["Steps:", "", "4. four", "", "Note.", "", "5. five", "", "Done."].join("\n"),
  displayMath: ["Text before.", "", "$$", "a = 1", "", "b = 2", "$$", "", "After $x$ and \\(y^2\\).", "", "$$$", "c", "", "$$$", "", "Done."].join("\n"),
  responseFormats: [
    "> [!NOTE]", "> Keep this.", "",
    "```mermaid", "graph TD", "", "  A --> B", "```", "",
    "#### Small heading", "",
    "Done :rocket: with \\[x_1\\].",
  ].join("\n"),
  distinctHeadings: ["Contents: [two](#two)", "", "## One", "", "Text.", "", "Two", "---", "", "More."].join("\n"),
};

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

describe("response Markdown blocks", () => {
  it("keeps short responses whole", () => {
    expect(splitResponseMarkdownBlocks("One.\n\nTwo.")).toBeNull();
  });

  it.each(Object.entries(FIXTURES))("splits %s losslessly and renders it exactly as one document", (_name, fixture) => {
    const content = fill(fixture);
    const blocks = splitResponseMarkdownBlocks(content);
    expect(blocks?.length).toBeGreaterThan(3);
    expect(blocks?.join("")).toBe(content);
    expect(render(<ResponseMarkdownBody content={content} components={{}} />))
      .toBe(render(<ResponseMarkdownBlock content={content} components={{}} />));
  });

  it.each([
    ["ATX headings", "## Example\n\nOne.\n\n## Example!\n\nTwo."],
    ["a setext and an ATX heading", "Example\n-------\n\nOne.\n\n# example\n\nTwo."],
  ])("keeps responses with repeated %s whole, so numbered heading ids stay unique", (_name, text) => {
    const content = fill(`Contents: [second](#example-1)\n\n${text}`);
    expect(splitResponseMarkdownBlocks(content)).toBeNull();
    const html = render(<ResponseMarkdownBody content={content} components={{}} />);
    expect(html).toContain('id="user-content-example"');
    expect(html).toContain('id="user-content-example-1"');
  });

  it("does not cut inside fences, lists, or indented content", () => {
    const blocks = splitResponseMarkdownBlocks(fill(FIXTURES.mixed)) ?? [];
    const blockWith = (text: string) => blocks.find((block) => block.includes(text));
    expect(blockWith("```tsx")).toContain("export default view;\n```");
    expect(blockWith("- tight one")).toContain("- loose after blank");
    expect(blockWith("1. first")).toContain("2. second");
    expect(blockWith("    indented code")).toContain("more indented code");
    expect(blockWith("~~~")).toContain("still code\n~~~");
  });

  it.each([
    ["a link reference definition", "See [docs][d].\n\n[d]: https://example.com"],
    ["a link reference definition in a block quote", "See [docs][d].\n\n> [d]: https://example.com"],
    ["a link reference definition in a list item", "See [docs][d].\n\n- [d]: https://example.com"],
    ["a link reference definition with a wrapped label", "See [docs\nlabel][].\n\n[docs\nlabel]: https://example.com"],
    ["a footnote", "Claim.[^1]\n\n[^1]: Source."],
    ["an image", "### Title\n\n![Preview](https://example.com/a.png)"],
    ["raw HTML", "<details>\n\n**Hidden**\n\n</details>"],
    ["inline HTML", "Text <b>bold\n\nstill bold</b>"],
    ["an open code span before a link reference definition", "See [docs][d] and `code\n\n[d]: https://example.com"],
    ["an open code span before a repeated heading", "## Example\n\nOne `open\n\n## Example\n\nTwo."],
    ["an open code span before a repeated raw HTML heading", "## Example\n\nOne `open\n\n<h2>Example</h2>\n\nTwo."],
  ])("renders text with %s as one document", (_name, fixture) => {
    const content = fill(fixture);
    expect(splitResponseMarkdownBlocks(content)).toBeNull();
    expect(render(<ResponseMarkdownBody content={content} components={{}} />))
      .toBe(render(<ResponseMarkdownBlock content={content} components={{}} />));
  });

  it.each([
    ["raw HTML after an escaped backtick", "\\`<details>`\n\nHidden content."],
    ["a code span that may wrap lines", "Starts `code\nends` <details>\n\nHidden content."],
    ["raw HTML after a URI autolink with a backtick", "<https://example.com/`><details>`\n\nHidden content."],
    ["raw HTML after an email autolink with a backtick", "<a`b@example.com><details>`\n\nHidden content."],
    ["raw HTML after a code span that contains an autolink", "`<https://example.com/>` <details>`\n\nHidden content."],
    ["a streamed code span that has not closed yet", "Run `pnpm test"],
  ])("keeps the blocks before %s split and renders the rest as one block", (_name, fixture) => {
    const content = fill(fixture);
    const blocks = splitResponseMarkdownBlocks(content);
    expect(blocks?.length).toBeGreaterThan(3);
    expect(blocks?.join("")).toBe(content);
    expect(blocks?.at(-1)).toBe(fixture);
    expect(render(<ResponseMarkdownBody content={content} components={{}} />))
      .toBe(render(<ResponseMarkdownBlock content={content} components={{}} />));
  });

  it("splits text with Windows line endings like plain ones", () => {
    const content = fill(FIXTURES.mixed).replace(/\n/g, "\r\n");
    const blocks = splitResponseMarkdownBlocks(content);
    expect(blocks?.length).toBeGreaterThan(3);
    expect(blocks?.join("")).toBe(content);
    expect(blocks?.every((block) => !block.startsWith("\n"))).toBe(true);
    expect(render(<ResponseMarkdownBody content={content} components={{}} />))
      .toBe(render(<ResponseMarkdownBlock content={content} components={{}} />));
  });

  it.each([
    ["a definition-like colon in code", "Type `Record<string, number>` as `{ [key: string]: number }`.\n\n```ts\nconst map: { [key: string]: number } = {};\n```\n\nDone."],
    ["HTML inside a code span with inner backticks", "``a` <details> `b``\n\nNot hidden."],
    ["an escaped backslash before a code span", "\\\\`<details>`\n\nNot hidden."],
    ["an autolink with a backtick", "See <https://example.com/a`b> and `code`.\n\nNext paragraph."],
  ])("still splits text with %s", (_name, fixture) => {
    const content = fill(fixture);
    expect(splitResponseMarkdownBlocks(content)).not.toBeNull();
    expect(render(<ResponseMarkdownBody content={content} components={{}} />))
      .toBe(render(<ResponseMarkdownBlock content={content} components={{}} />));
  });
});
