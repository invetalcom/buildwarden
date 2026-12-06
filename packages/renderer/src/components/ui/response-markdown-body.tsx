import { Fragment, memo, useEffect, useMemo, useState, type ComponentProps } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import rehypeSlug from "rehype-slug";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { splitResponseMarkdownBlocks } from "./response-markdown-blocks";
import { prepareResponseMarkdown } from "./response-markdown-preparation";
import { responseAlerts } from "./response-alerts";
import { markdownSanitizeSchema, responseMediaLayout, responseUrlTransform } from "./response-markdown";

type RemarkPlugins = NonNullable<ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>;
// `$x$` is normalized to `$$x$$` beforehand only when it is clearly math; see `response-math.ts`.
const baseRemarkPlugins: RemarkPlugins = [remarkGfm, [remarkMath, { singleDollarTextMath: false }]];

/**
 * A plugin that only some responses need loads the first time one does; until then such a response
 * renders without it (shortcodes stay text, raw HTML stays out) and re-renders once it has loaded.
 */
const optionalPlugin = <Plugin,>(load: () => Promise<{ default: Plugin }>) => {
  let loaded: Plugin | null = null;
  let pending: Promise<Plugin> | null = null;
  return {
    current: () => loaded,
    load: (): Promise<Plugin> => (pending ??= load().then((module) => (loaded = module.default)).catch((error: unknown) => {
      pending = null;
      throw error;
    })),
  };
};
const useOptionalPlugin = <Plugin,>(plugin: ReturnType<typeof optionalPlugin<Plugin>>, needed: boolean): Plugin | null => {
  const [loaded, setLoaded] = useState<Plugin | null>(plugin.current);
  useEffect(() => {
    if (!needed || loaded) return;
    let active = true;
    void plugin.load().then((value) => {
      if (active) setLoaded(() => value);
    }, () => undefined);
    return () => {
      active = false;
    };
  }, [loaded, needed, plugin]);
  return needed ? loaded : null;
};
// remark-gemoji turns GitHub shortcodes (`:rocket:`) into emoji, outside code only. Its table is ~30 KB.
const gemojiPlugin = optionalPlugin(() => import("remark-gemoji"));
const SHORTCODE_SYNTAX = /:[a-z\d_+-]+:/i;
// rehype-raw parses HTML written in Markdown with a full HTML parser (~125 KB). Without it the
// sanitizer drops raw HTML, so any `<` that may start a tag, comment or declaration loads it.
const rawHtmlPlugin = optionalPlugin(() => import("rehype-raw"));
const HTML_SYNTAX = /<[a-z!?/]/i;
/** Loads the shortcode and raw HTML plugins; static rendering (tests) needs them loaded beforehand. */
// eslint-disable-next-line react-refresh/only-export-components
export const loadOptionalMarkdownPlugins = () => Promise.all([gemojiPlugin.load(), rawHtmlPlugin.load()]);

// After sanitizing: KaTeX output is generated, not model-written. `trust: false` disables \href,
// \url, \includegraphics and \html*; the limits stop formulas from blowing up layout or CPU.
const katexOptions = { throwOnError: false, strict: "ignore", trust: false, maxSize: 20, maxExpand: 300, output: "htmlAndMathml" } as const;

type RehypePlugins = NonNullable<ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>;
type RehypeKatex = typeof import("rehype-katex").default;
// KaTeX (about 0.25 MB plus its stylesheet) loads the first time a response contains math.
let rehypeKatex: RehypeKatex | null = null;
let rehypeKatexLoad: Promise<RehypeKatex> | null = null;
/** Loads the math renderer; responses that contain math render it once this settles. */
// eslint-disable-next-line react-refresh/only-export-components
export const loadMathRendering = (): Promise<RehypeKatex> =>
  (rehypeKatexLoad ??= Promise.all([import("rehype-katex"), import("katex/dist/katex.min.css")]).then(([module]) => {
    rehypeKatex = module.default;
    return module.default;
  }).catch((error: unknown) => {
    rehypeKatexLoad = null;
    throw error;
  }));
// Prepared Markdown writes all math as `$$…$$` or as a `math` code fence (see `response-math.ts`).
// Raw HTML can also carry the classes rehype-katex reads, which the sanitizer keeps on `code`.
const MATH_SYNTAX = /\$\$|(?:```|~~~)\s*math\b|\bmath-(?:inline|display)\b|\blanguage-math\b/;

/** The math plugin once it is loaded, or null while the content has no math or it is still loading. */
const useMathRendering = (markdown: string): RehypeKatex | null => {
  const needsMath = MATH_SYNTAX.test(markdown);
  const [loaded, setLoaded] = useState<RehypeKatex | null>(() => rehypeKatex);
  useEffect(() => {
    if (!needsMath || loaded) return;
    let active = true;
    void loadMathRendering().then((plugin) => {
      if (active) setLoaded(() => plugin);
    }, () => undefined);
    return () => {
      active = false;
    };
  }, [loaded, needsMath]);
  return needsMath ? loaded : null;
};

type MarkdownProps = {
  content: string;
  components: Components;
};

/** Renders the content as one Markdown document. */
export const ResponseMarkdownBlock = memo(function ResponseMarkdownBlock({ content, components }: MarkdownProps) {
  const prepared = useMemo(() => prepareResponseMarkdown(content), [content]);
  const mathPlugin = useMathRendering(prepared.markdown);
  const gemoji = useOptionalPlugin(gemojiPlugin, SHORTCODE_SYNTAX.test(prepared.markdown));
  const rehypeRaw = useOptionalPlugin(rawHtmlPlugin, HTML_SYNTAX.test(prepared.markdown));
  const remarkPlugins = useMemo<RemarkPlugins>(() => gemoji ? [...baseRemarkPlugins, gemoji] : baseRemarkPlugins, [gemoji]);
  const rehypePlugins = useMemo<RehypePlugins>(() => {
    // Slugs before sanitizing: it prefixes them with `user-content-`, which `response-anchors.ts` expects.
    const plugins: RehypePlugins = [prepared.rehypeRestoreImages, rehypeSlug, [rehypeSanitize, markdownSanitizeSchema]];
    if (rehypeRaw) plugins.unshift(rehypeRaw);
    if (mathPlugin) plugins.push([mathPlugin, katexOptions]);
    plugins.push(responseAlerts, responseMediaLayout);
    return plugins;
  }, [mathPlugin, prepared, rehypeRaw]);
  return <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins}
    urlTransform={responseUrlTransform} components={components}>{prepared.markdown}</ReactMarkdown>;
});

/**
 * Long responses render as independent top-level blocks. While a response
 * streams, earlier blocks keep their text and skip parsing; only the tail re-renders.
 */
export const ResponseMarkdownBody = memo(function ResponseMarkdownBody({ content, components }: MarkdownProps) {
  const blocks = useMemo(() => splitResponseMarkdownBlocks(content), [content]);
  if (!blocks) return <ResponseMarkdownBlock content={content} components={components} />;
  // Blocks only grow at the end, so an index identifies the same block across updates.
  // A whole document separates top-level elements with a newline text node; keep it.
  return blocks.map((block, index) => (
    <Fragment key={index}>
      {index > 0 ? "\n" : null}
      <ResponseMarkdownBlock content={block} components={components} />
    </Fragment>
  ));
});
