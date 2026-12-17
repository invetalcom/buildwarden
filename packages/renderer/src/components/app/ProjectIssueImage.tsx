import { isForgeHostedImageUrl, type ProjectForgeProvider } from "@buildwarden/shared";
import { Spinner } from "../ui/motion";
import { useEffect, useState } from "react";
import { ResponseImage, type MarkdownImage } from "../ui/response-image";

export interface IssueImageHost {
  provider: ProjectForgeProvider;
  webBaseUrl: string;
  /** A null result explicitly allows a direct retry. */
  load: (url: string) => Promise<string | null>;
}

/**
 * Issues and requests share authenticated Git host downloads. Only requests opt
 * into automatic direct previews for external HTTPS images and host fallbacks.
 */
export const ProjectIssueImage = ({ host, ...image }: MarkdownImage & { host: IssueImageHost; forgeRequest?: boolean }) => {
  const { src, alt } = image;
  const { provider, webBaseUrl, load } = host;
  const hostedSrc = src !== undefined && isForgeHostedImageUrl(provider, webBaseUrl, src) ? src : null;
  const [loaded, setLoaded] = useState<{ src: string; dataUrl: string | null; rejected: boolean } | null>(null);

  useEffect(() => {
    if (hostedSrc === null) return;
    let cancelled = false;
    load(hostedSrc).then(
      (dataUrl) => {
        if (!cancelled) setLoaded({ src: hostedSrc, dataUrl, rejected: false });
      },
      () => {
        if (!cancelled) setLoaded({ src: hostedSrc, dataUrl: null, rejected: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hostedSrc, load]);

  if (hostedSrc === null) return <ResponseImage {...image} />;
  const current = loaded?.src === hostedSrc ? loaded : null;
  if (!current) {
    return (
      <span className="response-image-unavailable" role="status">
        <span className="flex items-center gap-1.5">
          <Spinner className="h-3 w-3 shrink-0" aria-hidden />
          Loading {alt?.trim() || "image"}…
        </span>
      </span>
    );
  }
  return <ResponseImage {...image} src={current.dataUrl ?? hostedSrc} requireApproval={current.rejected} />;
};
