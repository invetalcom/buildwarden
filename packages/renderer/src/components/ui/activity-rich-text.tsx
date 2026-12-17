import { ResponseMarkdownBody } from "./response-markdown-body";
import { responseCitationStepId } from "../../lib/response-citation";
import { ResponseCitationLink } from "./response-citation-link";
import { MarkdownAnchor, ResponseImage, type MarkdownImage } from "./response-image";
import "./response-content.css";
import { memo, useMemo, type MouseEvent, type ReactNode } from "react";
import type { Components } from "react-markdown";
import { FileText } from "lucide-react";
import { isExternalRunWorkspaceHref, parseRunWorkspaceFileReference } from "@buildwarden/shared";
import { cn } from "../../lib/cn";
import { getOpenableInlineCodePath } from "./activity-file-links";
import { Button } from "./button";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import type { BuildWardenClient } from "../../lib/buildwarden-client-core";
import { deepLinkTargetFromHref } from "../../lib/deep-links";
import { DeepLinkAnchor } from "./deep-link-anchor";
import { ResponseAnchorLink } from "./response-anchor-link";
import { ResponseCodeBlock } from "./response-code-block";
import { codeBlockFromPre } from "../../lib/response-code";
import { isResponseAnchorHref } from "../../lib/response-anchors";

const MARKDOWN_LINK_CLASS_NAME = "break-all text-[color:var(--ec-accent)] underline decoration-[color:var(--ec-accent-ring)] underline-offset-2 hover:text-[color:var(--ec-accent-strong)]";


const markdownTableComponents = (compact: boolean): Components => ({
  pre: ({ children, node, ...props }) => {
    const className = cn(
      "app-scrollbar my-2 overflow-x-auto rounded-lg border border-[color:var(--ec-border)] bg-[color:var(--ec-input)] p-2.5 font-mono text-[color:var(--ec-text)]",
      compact ? "text-[11px] leading-relaxed" : "text-xs leading-relaxed",
    );
    const block = codeBlockFromPre(node);
    if (block) return <ResponseCodeBlock code={block.code} language={block.language} preClassName={className} />;
    return <pre className={className} {...props}>{children}</pre>;
  },
  table: ({ children, ...props }) => (
    <div className="app-scrollbar my-2 max-w-full overflow-x-auto rounded-lg border border-[color:var(--ec-border)]">
      <table className={cn("w-full border-collapse text-left text-[color:var(--ec-text)]", compact ? "text-[11px]" : "text-xs")} {...props}>
        {children}
      </table>
    </div>
  ),
  thead: ({ children, ...props }) => <thead className="border-b border-[color:var(--ec-border)] bg-[color:var(--ec-panel-soft)]" {...props}>{children}</thead>,
  tbody: ({ children, ...props }) => <tbody className="divide-y divide-[color:var(--ec-border)]" {...props}>{children}</tbody>,
  tr: ({ children, ...props }) => <tr {...props}>{children}</tr>,
  th: ({ children, ...props }) => <th className="px-2 py-1.5 font-medium text-[color:var(--ec-text)]" {...props}>{children}</th>,
  td: ({ children, ...props }) => <td className="px-2 py-1.5 text-[color:var(--ec-muted)]" {...props}>{children}</td>,
});


export type ActivityRichTextImage = MarkdownImage;

const mdComponents = (
  buildwarden: BuildWardenClient,
  compact: boolean,
  onOpenWorkspaceFile?: (path: string) => void,
  renderImage?: (image: ActivityRichTextImage) => ReactNode,
): Components => ({
  ...markdownTableComponents(compact),
  p: ({ children, ...props }) => (
    <p className={cn("mb-2 text-[color:var(--ec-text)] last:mb-0", compact ? "leading-snug" : "leading-relaxed")} {...props}>
      {children}
    </p>
  ),
  ul: ({ children, ...props }) => (
    <ul
      className={cn(
        "my-2 list-outside list-disc space-y-1 pl-5 text-[color:var(--ec-text)] marker:text-[color:var(--ec-accent)]",
        compact ? "text-[13px] leading-snug" : "text-sm leading-relaxed",
      )}
      {...props}
    >
      {children}
    </ul>
  ),
  ol: ({ children, ...props }) => (
    <ol
      className={cn(
        "my-2 list-outside list-decimal space-y-1 pl-5 text-[color:var(--ec-text)] marker:text-[color:var(--ec-accent)]",
        compact ? "text-[13px] leading-snug" : "text-sm leading-relaxed",
      )}
      {...props}
    >
      {children}
    </ol>
  ),
  li: ({ children, ...props }) => (
    <li className="pl-0.5 [&>p]:mb-1 [&>p]:last:mb-0" {...props}>
      {children}
    </li>
  ),
  strong: ({ children, ...props }) => (
    <strong className="font-semibold text-[color:var(--ec-text)]" {...props}>
      {children}
    </strong>
  ),
  em: ({ children, ...props }) => (
    <em className="italic text-[color:var(--ec-text)]" {...props}>
      {children}
    </em>
  ),
  a: ({ children, href, onClick, ...props }) => {
    const citationStepId = responseCitationStepId(href);
    if (citationStepId) return <ResponseCitationLink stepId={citationStepId}>{children}</ResponseCitationLink>;
    const appLinkTarget = deepLinkTargetFromHref(href);
    if (appLinkTarget && href) return <DeepLinkAnchor target={appLinkTarget} href={href} className={MARKDOWN_LINK_CLASS_NAME}>{children}</DeepLinkAnchor>;
    if (href && isResponseAnchorHref(href)) {
      return <ResponseAnchorLink {...props} href={href} className={MARKDOWN_LINK_CLASS_NAME} onClick={onClick}>{children}</ResponseAnchorLink>;
    }
    const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
      onClick?.(e);
      if (e.defaultPrevented) {
        return;
      }
      if (!href) {
        return;
      }
      // A protocol-relative link (`//host/path`) names a web page; the app's own scheme would not reach it.
      const trimmed = href.trim();
      const externalHref = /^\/\/[^/\\]/.test(trimmed) ? `https:${trimmed}` : href;
      if (!isExternalRunWorkspaceHref(externalHref.trim().toLowerCase())) {
        // A relative link has no page to open: following it would load the app's own address in a new window.
        e.preventDefault();
        if (onOpenWorkspaceFile && parseRunWorkspaceFileReference(href)) onOpenWorkspaceFile(href);
        return;
      }
      e.preventDefault();
      void buildwarden.openExternalUrl(externalHref);
    };
    return (
      <MarkdownAnchor
        href={href}
        className={MARKDOWN_LINK_CLASS_NAME}
        target="_blank"
        rel="noopener noreferrer"
        {...props}
        onClick={handleClick}
      >
        {children}
      </MarkdownAnchor>
    );
  },
  h1: ({ children, ...props }) => (
    <h1 className={cn("mb-2 mt-3 font-semibold text-[color:var(--ec-text)] first:mt-0", compact ? "text-base" : "text-lg")} {...props}>
      {children}
    </h1>
  ),
  h2: ({ children, ...props }) => (
    <h2 className={cn("mb-2 mt-3 font-semibold text-[color:var(--ec-text)] first:mt-0", compact ? "text-[15px]" : "text-base")} {...props}>
      {children}
    </h2>
  ),
  h3: ({ children, ...props }) => (
    <h3 className={cn("mb-1.5 mt-2 font-medium text-[color:var(--ec-text)] first:mt-0", compact ? "text-[14px]" : "text-[15px]")} {...props}>
      {children}
    </h3>
  ),
  // Without these, the base styles render h4–h6 exactly like body text.
  h4: ({ children, ...props }) => (
    <h4 className={cn("mb-1 mt-2 font-semibold text-[color:var(--ec-text)] first:mt-0", compact ? "text-[13px]" : "text-sm")} {...props}>
      {children}
    </h4>
  ),
  h5: ({ children, ...props }) => (
    <h5 className={cn("mb-1 mt-2 font-semibold text-[color:var(--ec-muted)] first:mt-0", compact ? "text-[12.5px]" : "text-[13px]")} {...props}>
      {children}
    </h5>
  ),
  h6: ({ children, ...props }) => (
    <h6 className={cn("mb-1 mt-2 font-semibold text-[color:var(--ec-muted)] first:mt-0", compact ? "text-[11px]" : "text-xs")} {...props}>
      {children}
    </h6>
  ),
  blockquote: ({ children, ...props }) => (
    <blockquote
      className="my-2 border-l-2 border-[color:var(--ec-border-strong)] bg-[color:var(--ec-panel-soft)] py-1 pl-3 text-[color:var(--ec-muted)] [&_p]:mb-1 [&_p]:last:mb-0"
      {...props}
    >
      {children}
    </blockquote>
  ),
  details: ({ children, ...props }) => (
    <details
      className="my-2 rounded-md border border-[color:var(--ec-border)] bg-[color:var(--ec-panel-soft)] px-2 py-1.5 text-[color:var(--ec-text)]"
      {...props}
    >
      {children}
    </details>
  ),
  summary: ({ children, ...props }) => (
    <summary
      className="cursor-pointer select-none list-inside rounded px-1 py-1 font-semibold text-[color:var(--ec-text)] hover:bg-[color:var(--ec-hover)]"
      {...props}
    >
      {children}
    </summary>
  ),
  sub: ({ children, ...props }) => (
    <sub className="text-[0.82em] leading-normal text-[color:var(--ec-muted)]" {...props}>
      {children}
    </sub>
  ),
  br: (props) => <br {...props} />,
  hr: (props) => <hr className="my-3 border-[color:var(--ec-border)]" {...props} />,
  img: ({ src, alt, title, width, height }) => {
    const image = { src: typeof src === "string" ? src : undefined, alt, title, width, height };
    return renderImage ? renderImage(image) : <ResponseImage {...image} />;
  },
  input: ({ type, checked, ...props }) => {
    if (type !== "checkbox") {
      return null;
    }
    return (
      <input
        type="checkbox"
        checked={Boolean(checked)}
        readOnly
        disabled
        className="mr-1.5 align-[-0.12em] accent-[color:var(--ec-accent)]"
        {...props}
      />
    );
  },
  code: ({ className, children, ...props }) => {
    const isBlock = /language-/.test(className ?? "");
    if (isBlock) {
      return (
        <code className={cn("font-mono text-[12px] text-[color:var(--ec-text)]", className)} {...props}>
          {children}
        </code>
      );
    }
    const openablePath = onOpenWorkspaceFile ? getOpenableInlineCodePath(children) : null;
    const inlineCode = (
      <code
        className={cn(
          "rounded bg-[color:var(--ec-control)] px-1 py-0.5 font-mono text-[0.92em] text-[color:var(--ec-text)]",
          compact ? "text-[12px]" : "text-[13px]",
        )}
        {...props}
      >
        {children}
      </code>
    );

    if (!openablePath) {
      return inlineCode;
    }

    const openInlineFile = (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      onOpenWorkspaceFile?.(openablePath);
    };

    return (
      <>
        {inlineCode}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="ml-1 h-4 w-4 rounded align-[-0.18em] p-0 text-[color:var(--ec-muted)] opacity-75 transition hover:bg-[color:var(--ec-hover)] hover:text-[color:var(--ec-accent)] hover:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[color:var(--ec-accent-ring)]"
          title={`Open ${openablePath}`}
          aria-label={`Open file ${openablePath}`}
          onClick={openInlineFile}
        >
          <FileText className="h-3 w-3" aria-hidden="true" />
        </Button>
      </>
    );
  },
});

export interface ActivityRichTextProps {
  content: string;
  /** Tighter typography for compact run activity panel */
  compact?: boolean;
  className?: string;
  onOpenWorkspaceFile?: (path: string) => void;
  /**
   * Replaces how images are shown, e.g. to load them through the host instead of asking before each one.
   * Pass a stable function; a new one re-renders the whole text.
   */
  renderImage?: (image: ActivityRichTextImage) => ReactNode;
}

/**
 * Renders agent/user messages as Markdown (lists, code, tables via GFM).
 * Do not pass git diffs here — handle those separately.
 */
export const ActivityRichText = memo(function ActivityRichText({ content, compact = false, className, onOpenWorkspaceFile, renderImage }: ActivityRichTextProps) {
  const buildwarden = useBuildWardenClient();
  const components = useMemo(() => mdComponents(buildwarden, compact, onOpenWorkspaceFile, renderImage), [buildwarden, compact, onOpenWorkspaceFile, renderImage]);
  if (!content.trim()) {
    return null;
  }

  return (
    <div data-ui="markdown" className={cn("response-markdown", compact ? "text-[13px]" : "text-sm", className)}>
      <ResponseMarkdownBody content={content} components={components} />
    </div>
  );
});
