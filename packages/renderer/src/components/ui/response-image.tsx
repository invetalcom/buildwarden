import { Children, cloneElement, createContext, isValidElement, memo, useContext, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { safeResponseImageUrl } from "./response-markdown";
import { ImageLightbox } from "./image-lightbox";

export interface MarkdownImage {
  src?: string;
  alt?: string;
  title?: string;
  width?: number | string;
  height?: number | string;
}

type LinkProps = ComponentProps<"a">;
const ImageLink = createContext<LinkProps | null>(null);

/** Return null for an ordinary link so its entire label stays in a single anchor. */
const splitImageLink = (children: ReactNode, props: LinkProps): ReactNode => {
  let hasImage = false;
  const parts = Children.map(children, (child) => {
    if (isValidElement<{ node?: { tagName?: string }; children?: ReactNode }>(child)) {
      if (child.props.node?.tagName === "img") {
        hasImage = true;
        return <ImageLink value={props}>{child}</ImageLink>;
      }
      const nested = splitImageLink(child.props.children, props);
      if (nested) {
        hasImage = true;
        return cloneElement(child, undefined, nested);
      }
    }
    return <a {...props}>{child}</a>;
  });
  return hasImage ? parts : null;
};

/** Let each badge apply the link only after approval. Keep adjacent link text clickable. */
export const MarkdownAnchor = ({ children, ...props }: LinkProps) => {
  return splitImageLink(children, props) ?? <a {...props}>{children}</a>;
};

export const ResponseImage = memo(function ResponseImage({
  src, alt = "", title, width, height, forgeRequest = false, requireApproval = false,
}: MarkdownImage & { forgeRequest?: boolean; requireApproval?: boolean }) {
  const link = useContext(ImageLink);
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [approvedSource, setApprovedSource] = useState<string | null>(null);
  const url = useMemo(() => safeResponseImageUrl(src ?? ""), [src]);
  if (!url || failedSource === url) return <span className={url && !forgeRequest ? "response-image-button response-image-unavailable" : "response-image-unavailable"} role="img" aria-label={alt || "Image unavailable"}>{alt ? `${alt} — image unavailable` : "Image unavailable"}</span>;
  // Only PR/MR content opts into direct HTTPS previews. Model output still needs
  // approval for each exact external URL, including after streamed edits.
  const automatic = forgeRequest && !requireApproval && /^https:/i.test(url);
  if (!automatic && /^https?:/i.test(url) && approvedSource !== url) return (
    <button type="button" className="response-image-button response-image-unavailable" onClick={() => setApprovedSource(url)} aria-label={`Load external image from ${new URL(url).host}`}>
      <span>{alt || title || "External image"}<br />Load image from {new URL(url).host}</span>
    </button>
  );
  // Tailwind sets height:auto. Honor height-only badge sizes while keeping wider screenshots responsive.
  const badgeHeight = forgeRequest && !width && Number(height) > 0 ? Number(height) : undefined;
  const image = (
    <img src={url} alt={alt} title={title} className={forgeRequest ? "forge-request-image" : undefined}
      width={forgeRequest ? width : undefined} height={forgeRequest ? height : undefined} style={badgeHeight ? { height: badgeHeight } : undefined}
      loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedSource(url)} />
  );
  if (link) return <a {...link}>{image}</a>;
  return <>
    <button type="button" className={forgeRequest ? "forge-request-zoom" : "response-image-button"} onClick={() => setOpen(true)} aria-label={`Enlarge ${alt || "image"}`}>
      {image}
    </button>
    {open ? <ImageLightbox imageUrl={url} downloadFileName="response-image" title={alt || title || "Image"} onClose={() => setOpen(false)} /> : null}
  </>;
});
