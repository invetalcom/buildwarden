import { isAttachmentBlobReference, presentToolResult, type StoredChatAttachment, type StoredToolResultImage } from "@buildwarden/shared";
import { useOptionalBuildWardenClient } from "../../lib/buildwarden-client";
import { useStoredAttachmentPayloads } from "../../lib/stored-attachment-data";
import { Spinner } from "../ui/motion";

const isStoredImage = (value: unknown): value is StoredToolResultImage => {
  if (!value || typeof value !== "object") return false;
  const { mimeType, blobId, byteLength } = value as Partial<StoredToolResultImage>;
  return (mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/webp")
    && isAttachmentBlobReference(blobId) && typeof byteLength === "number" && byteLength > 0 && byteLength <= 2_250_000;
};

export const ToolResultImages = ({ images, expanded = true }: { images: unknown; expanded?: boolean }) => {
  const client = useOptionalBuildWardenClient();
  const files = (Array.isArray(images) ? images.slice(0, 100) : []).flatMap((image: unknown): StoredChatAttachment[] => {
    if (isStoredImage(image)) return [{ fileName: "screenshot", mimeType: image.mimeType, blobId: image.blobId, byteLength: image.byteLength }];
    if (!image || typeof image !== "object") return [];
    return presentToolResult({ ...image, type: "image" }).images.map(({ mimeType, data }) => ({ fileName: "screenshot", mimeType, dataBase64: data }));
  }).slice(0, 4);
  const safe = useStoredAttachmentPayloads(files, expanded ? client : null);
  if (!safe.length) return null;
  return <div className="flex flex-wrap gap-2 py-2">{safe.map((image, index) => {
    if (image.url) return <img key={index} src={image.url} alt={`Tool screenshot ${index + 1}`} loading="lazy" className="max-h-80 max-w-full rounded border border-[var(--ec-border)] object-contain" />;
    if (!expanded) return null;
    if (image.status === "loading") return (
      <span key={index} role="status" aria-busy="true" className="inline-flex items-center gap-1 text-[var(--ec-muted)]">
        <Spinner className="size-3" /> Loading screenshot…
      </span>
    );
    return image.status === "missing" ? <span key={index}>Screenshot unavailable</span> : null;
  })}</div>;
};
