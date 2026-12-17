import { MarkdownAnchor, ResponseImage, ResponseMarkdownBody, type MarkdownImage } from "@buildwarden/renderer/response-content";
import { responseCitationStepId, ResponseCitationLink, DeepLinkAnchor, deepLinkTargetFromHref } from "@buildwarden/renderer/response-content";
import { isResponseAnchorHref, ResponseAnchorLink } from "@buildwarden/renderer/response-content";
import { codeBlockFromPre, ResponseCodeBlock } from "@buildwarden/renderer/response-content";
import "@buildwarden/renderer/response-content.css";
import { memo, useMemo, type AnchorHTMLAttributes, type ReactNode } from "react";
import type { Components } from "react-markdown";
import { isExternalRunWorkspaceHref } from "@buildwarden/shared";
import { cn } from "../lib/cn";

/**
 * Renders agent and user messages as Markdown, with GFM (tables, task lists, strikethrough) and
 * sanitised raw HTML — the same pipeline the desktop UI uses, so a message reads the same on both.
 * Only the component markup is mobile-specific.
 *
 * Mobile rules that differ from the desktop renderer:
 * - Anything that can be wider than the screen (code blocks, tables) scrolls inside its own box.
 *   The page itself must never scroll horizontally.
 * - Long URLs and paths wrap rather than stretch their container.
 * - Links open in a new tab; workspace-relative references are not navigable from a browser, so
 *   they render as plain text instead of a link that would go nowhere.
 *
 * Do not pass git diffs here — `DiffViewer` handles those.
 */

const MOBILE_PRE_CLASS_NAME = "m-scroll-thin m-mono my-2 overflow-x-auto rounded-md border border-[var(--ec-border)] bg-[var(--ec-input)] px-2.5 py-2 text-[12px] leading-5";

const MOBILE_LINK_CLASS_NAME = "m-wrap-anywhere text-[var(--ec-accent)] underline decoration-[var(--ec-accent-ring)] underline-offset-2";

const MobileLink = ({ href, children, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) => {
  const stepId = responseCitationStepId(href);
  if (stepId) return <ResponseCitationLink stepId={stepId}>{children}</ResponseCitationLink>;
  // Links to runs, chats and projects open in this app rather than a new tab.
  const appLinkTarget = deepLinkTargetFromHref(href);
  if (appLinkTarget && href) {
    return <DeepLinkAnchor target={appLinkTarget} href={href} className={MOBILE_LINK_CLASS_NAME}>{children}</DeepLinkAnchor>;
  }
  // Footnotes and other links to a place in the same response scroll there.
  if (href && isResponseAnchorHref(href)) {
    return <ResponseAnchorLink href={href} id={props.id} aria-label={props["aria-label"]} className={MOBILE_LINK_CLASS_NAME}>{children}</ResponseAnchorLink>;
  }
  // Workspace file references ("src/index.ts", "file://…") mean nothing to a mobile browser.
  if (!href || !isExternalRunWorkspaceHref(href)) {
    return <span className="m-wrap-anywhere text-[var(--ec-muted)]">{children}</span>;
  }
  return (
    <MarkdownAnchor
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={MOBILE_LINK_CLASS_NAME}
      {...props}
    >
      {children}
    </MarkdownAnchor>
  );
};

const components: Components = {
  p: ({ children }) => <p className="m-wrap-anywhere my-1.5 leading-6 first:mt-0 last:mb-0">{children}</p>,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="text-[var(--ec-muted)] line-through">{children}</del>,
  a: MobileLink,

  // Headings keep their ids so links within the response can reach them.
  h1: ({ children, id }) => <h1 id={id} className="m-wrap-anywhere mb-1.5 mt-3 text-[16px] font-semibold first:mt-0">{children}</h1>,
  h2: ({ children, id }) => <h2 id={id} className="m-wrap-anywhere mb-1.5 mt-3 text-[15px] font-semibold first:mt-0">{children}</h2>,
  h3: ({ children, id }) => <h3 id={id} className="m-wrap-anywhere mb-1 mt-2.5 text-[14px] font-semibold first:mt-0">{children}</h3>,
  h4: ({ children, id }) => <h4 id={id} className="m-wrap-anywhere mb-1 mt-2 text-[13.5px] font-semibold first:mt-0">{children}</h4>,
  h5: ({ children, id }) => <h5 id={id} className="m-wrap-anywhere mb-1 mt-2 text-[13px] font-semibold first:mt-0">{children}</h5>,
  h6: ({ children, id }) => (
    <h6 id={id} className="m-wrap-anywhere mb-1 mt-2 text-[12px] font-semibold text-[var(--ec-muted)] first:mt-0">
      {children}
    </h6>
  ),

  ul: ({ children }) => (
    <ul className="my-1.5 list-outside list-disc space-y-1 pl-5 marker:text-[var(--ec-accent)]">{children}</ul>
  ),
  ol: ({ children, start }) => (
    <ol start={start} className="my-1.5 list-outside list-decimal space-y-1 pl-5 marker:text-[var(--ec-accent)]">{children}</ol>
  ),
  // Keep the id: footnote links point at it.
  li: ({ children, id }) => <li id={id} className="m-wrap-anywhere leading-6 [&>p]:my-0.5">{children}</li>,

  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-[var(--ec-border-strong)] bg-[var(--ec-panel-soft)] py-1 pl-3 text-[var(--ec-muted)] [&>p]:my-0.5">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-[var(--ec-border)]" />,

  // Fenced blocks own their horizontal scroll so a long line never widens the screen.
  pre: ({ children, node }) => {
    const block = codeBlockFromPre(node);
    if (block) return <ResponseCodeBlock code={block.code} language={block.language} preClassName={MOBILE_PRE_CLASS_NAME} />;
    return <pre className={MOBILE_PRE_CLASS_NAME}>{children}</pre>;
  },
  code: ({ className, children, ...props }) => {
    const isBlock = /language-/.test(className ?? "");
    if (isBlock) {
      return (
        <code className={cn("m-mono text-[12px]", className)} {...props}>
          {children}
        </code>
      );
    }
    return (
      <code className="m-mono m-wrap-anywhere rounded bg-[var(--ec-control)] px-1 py-0.5 text-[0.92em]" {...props}>
        {children}
      </code>
    );
  },

  table: ({ children }) => (
    <div className="m-scroll-thin my-2 max-w-full overflow-x-auto rounded-md border border-[var(--ec-border)]">
      <table className="w-full border-collapse text-left text-[12px]">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="border-b border-[var(--ec-border)] bg-[var(--ec-panel-soft)]">{children}</thead>,
  tbody: ({ children }) => <tbody className="divide-y divide-[var(--ec-border)]">{children}</tbody>,
  th: ({ children }) => <th className="whitespace-nowrap px-2 py-1.5 font-medium">{children}</th>,
  td: ({ children }) => <td className="px-2 py-1.5 align-top text-[var(--ec-muted)]">{children}</td>,

  img: ({ src, alt, title }) => <ResponseImage src={typeof src === "string" ? src : undefined} alt={alt} title={title} />,
  input: ({ type, checked }) =>
    type === "checkbox" ? (
      <input type="checkbox" checked={Boolean(checked)} readOnly disabled className="mr-1.5 align-[-0.12em] accent-[var(--ec-accent)]" />
    ) : null,

  details: ({ children }) => (
    <details className="my-2 rounded-md border border-[var(--ec-border)] bg-[var(--ec-panel-soft)] px-2 py-1.5">{children}</details>
  ),
  summary: ({ children }) => <summary className="m-tap select-none py-1 font-medium">{children}</summary>,
  sub: ({ children }) => <sub className="text-[0.82em] text-[var(--ec-muted)]">{children}</sub>,
};

export const RichText = memo(function RichText({ children, className, renderImage }: {
  children: string;
  className?: string;
  renderImage?: (image: MarkdownImage) => ReactNode;
}) {
  const renderers = useMemo<Components>(() => renderImage ? {
    ...components,
    img: ({ src, alt, title, width, height }) => renderImage({ src: typeof src === "string" ? src : undefined, alt, title, width, height }),
  } : components, [renderImage]);
  if (!children.trim()) return null;

  return (
    // min-w-0 lets the scrollable code/table boxes shrink inside a flex parent (e.g. chat bubbles).
    <div className={cn("response-markdown m-wrap-anywhere min-w-0 text-[13.5px]", className)}>
      <ResponseMarkdownBody content={children} components={renderers} />
    </div>
  );
});
