import { isAttachmentBlobId, RESPONSE_IMAGE_REFERENCE_PREFIX } from "@buildwarden/shared";
import { attachmentBlobIdOf, INLINE_ATTACHMENT_MAX_BASE64_CHARS, type AttachmentBlobStore } from "./attachment-blob-store";

/**
 * Images inside a response are Markdown images with a data URL, so the text of one step could hold
 * megabytes. The database keeps a short reference in the text instead, the file in the attachment
 * store, and the files a step refers to in its metadata. Readers of steps get the data URL back.
 */

/** A file that the text of a step shows, as its metadata lists it. */
interface ResponseImage {
  blobId: string;
  /**
   * As written in the data URL, so the text reads back exactly as it was. A text has one type per file: the
   * same bytes under another type stay in the text.
   */
  mimeType: string;
}

const METADATA_KEY = "responseImages";
export const RESPONSE_IMAGE_MARKER = "](data:image/";
/** Exact in case apart from the type: reading back writes `;base64,`, and the marker fixes `data:image/`. */
const DATA_URL_HEAD = /^data:(image\/[A-Za-z\d.+-]+);base64,/;
/** Longer than any head that matches above. */
const DATA_URL_HEAD_MAX_CHARS = 100;
/** The data of a data URL. Matched from a position, so it reads no further than the data itself. */
const BASE64_RUN = /[A-Za-z\d+/=]*/y;
const WHITESPACE = /\s/;
const REFERENCE = new RegExp(`${RESPONSE_IMAGE_REFERENCE_PREFIX}([a-f0-9]{64})`, "g");

export const mayHaveInlineResponseImage = (content: string): boolean =>
  content.length > INLINE_ATTACHMENT_MAX_BASE64_CHARS && content.includes(RESPONSE_IMAGE_MARKER);

const mayListResponseImages = (metadataJson: string): boolean => metadataJson.includes(`"${METADATA_KEY}"`);

const listedImages = (metadata: Record<string, unknown>): ResponseImage[] => {
  const value = metadata[METADATA_KEY];
  return Array.isArray(value)
    ? value.filter((image): image is ResponseImage => isAttachmentBlobId((image as ResponseImage | null)?.blobId)
      && typeof (image as ResponseImage).mimeType === "string")
    : [];
};

/**
 * Moves the large images of a text into the store. Anything that would not read back the same stays in the text.
 * Agents write this text, so the scan reads each character a bounded number of times whatever it contains.
 */
const externalizeImages = (
  content: string,
  store: AttachmentBlobStore,
  listed: ResponseImage[],
): { content: string; images: ResponseImage[] } => {
  const images: ResponseImage[] = [];
  const mimeTypes = new Map(listed.map((image) => [image.blobId, image.mimeType]));
  // Reading back replaces every reference to a listed file, and the listing cannot tell one occurrence from
  // another. So an image whose reference the text already shows stays inline: quoted text, or a reference
  // left where its file was missing, would come back as the image once the file exists again.
  const referenced = new Set(content.includes(RESPONSE_IMAGE_REFERENCE_PREFIX)
    ? [...content.matchAll(REFERENCE)].map((match) => match[1]!)
    : []);
  const parts: string[] = [];
  let copiedUpTo = 0;
  // The first ")" after the current image. Images before it share it, so it is searched for once.
  let close = -1;
  for (let found = content.indexOf(RESPONSE_IMAGE_MARKER); found >= 0; found = content.indexOf(RESPONSE_IMAGE_MARKER, found + 1)) {
    const start = found + 2;
    if (close < start) {
      close = content.indexOf(")", start);
      // A reply that is still streaming may end inside an image, and no later image is complete either.
      if (close < 0) break;
    }
    const head = DATA_URL_HEAD.exec(content.slice(start, start + DATA_URL_HEAD_MAX_CHARS));
    if (!head) continue;
    const dataStart = start + head[0].length;
    BASE64_RUN.lastIndex = dataStart;
    BASE64_RUN.exec(content);
    const dataEnd = BASE64_RUN.lastIndex;
    // A title may follow the URL. Any other character makes it something this does not read back the same.
    if (dataEnd !== close && !WHITESPACE.test(content[dataEnd] ?? "")) continue;
    const data = content.slice(dataStart, dataEnd);
    if (data.length <= INLINE_ATTACHMENT_MAX_BASE64_CHARS) continue;
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) continue;
    const image = { blobId: attachmentBlobIdOf(bytes), mimeType: head[1]! };
    if (referenced.has(image.blobId) || (mimeTypes.get(image.blobId) ?? image.mimeType) !== image.mimeType) continue;
    mimeTypes.set(image.blobId, image.mimeType);
    store.put(bytes);
    images.push(image);
    parts.push(content.slice(copiedUpTo, start), RESPONSE_IMAGE_REFERENCE_PREFIX, image.blobId);
    copiedUpTo = dataEnd;
    // The data holds no marker, so the search goes on after it.
    found = dataEnd - 1;
  }
  return images.length === 0 ? { content, images } : { content: parts.join("") + content.slice(copiedUpTo), images };
};

/** The metadata of a step whose stored text refers to these images; a file that one of two texts still shows is kept. */
const withListedImages = (metadata: Record<string, unknown>, images: ResponseImage[]): Record<string, unknown> => {
  const { [METADATA_KEY]: _previous, ...rest } = metadata;
  const unique = [...new Map(images.map((image) => [`${image.blobId} ${image.mimeType}`, image])).values()];
  return unique.length > 0 ? { ...rest, [METADATA_KEY]: unique } : rest;
};

const parseMetadata = (metadataJson: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(metadataJson || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

/**
 * The text and metadata to store for a step. Both are returned as they are when there is nothing to move.
 * The text is as readers see it, unless `stored` says it comes straight from the database.
 */
export const storeResponseImages = <T extends { content: string; metadataJson: string }>(
  step: T,
  store: AttachmentBlobStore,
  options: { stored?: boolean } = {},
): T => {
  const lists = mayListResponseImages(step.metadataJson);
  if (!lists && !mayHaveInlineResponseImage(step.content)) return step;
  const metadata = parseMetadata(step.metadataJson);
  // Without a place to list the files, cleanup would remove them.
  if (!metadata) return step;
  // Text as readers see it holds a reference of this step only where its file was missing on reading; any
  // other text that reads like one is the text's own. Text from the database holds only references of the step.
  const kept = listedImages(metadata).filter((image) => step.content.includes(RESPONSE_IMAGE_REFERENCE_PREFIX + image.blobId)
    && (options.stored || !store.has(image.blobId)));
  const { content, images } = externalizeImages(step.content, store, kept);
  if (!lists && images.length === 0) return step;
  return { ...step, content, metadataJson: JSON.stringify(withListedImages(metadata, [...images, ...kept])) };
};

/** Lists the files of `previous` metadata in new metadata, for a step whose text stays as it is. */
export const keepResponseImages = (metadataJson: string, previousMetadataJson: string): string => {
  const images = listedImages(parseMetadata(previousMetadataJson) ?? {});
  const metadata = images.length > 0 ? parseMetadata(metadataJson) : null;
  return metadata ? JSON.stringify(withListedImages(metadata, images)) : metadataJson;
};

const MAX_CACHED_DATA_URLS = 32;
const MAX_CACHED_DATA_URL_BYTES = 24 * 1024 * 1024;
const restoredImageCacheByStore = new WeakMap<AttachmentBlobStore, { entries: Map<string, string>; bytes: number }>();

const readRestoredImageDataUrl = (store: AttachmentBlobStore, blobId: string, mimeType: string): string | null => {
  let cache = restoredImageCacheByStore.get(store);
  if (!cache) {
    cache = { entries: new Map(), bytes: 0 };
    restoredImageCacheByStore.set(store, cache);
  }
  const key = `${blobId}\0${mimeType}`;
  const cached = cache.entries.get(key);
  if (cached !== undefined) {
    // Keep recently viewed images warm while verifying the backing blob still exists.
    if (store.has(blobId)) {
      cache.entries.delete(key);
      cache.entries.set(key, cached);
      return cached;
    }
    cache.entries.delete(key);
    cache.bytes -= cached.length;
    return null;
  }
  const bytes = store.read(blobId);
  if (!bytes) return null;
  const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
  if (dataUrl.length <= MAX_CACHED_DATA_URL_BYTES) {
    while (cache.entries.size >= MAX_CACHED_DATA_URLS || cache.bytes + dataUrl.length > MAX_CACHED_DATA_URL_BYTES) {
      const oldest = cache.entries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = cache.entries.get(oldest);
      cache.entries.delete(oldest);
      if (evicted) cache.bytes -= evicted.length;
    }
    cache.entries.set(key, dataUrl);
    cache.bytes += dataUrl.length;
  }
  return dataUrl;
};

/** The step with its images back in the text. A file that is gone leaves its reference. */
export const restoreResponseImages = <T extends { content: string; metadataJson: string }>(step: T, store: AttachmentBlobStore): T => {
  if (!mayListResponseImages(step.metadataJson) || !step.content.includes(RESPONSE_IMAGE_REFERENCE_PREFIX)) return step;
  const listed = new Map(listedImages(parseMetadata(step.metadataJson) ?? {}).map((image) => [image.blobId, image]));
  const content = step.content.replace(REFERENCE, (reference, blobId: string) => {
    const image = listed.get(blobId);
    const dataUrl = image && readRestoredImageDataUrl(store, blobId, image.mimeType);
    return dataUrl ?? reference;
  });
  return content === step.content ? step : { ...step, content };
};
