import { createHash } from 'node:crypto';
import type { ImageContent } from '@earendil-works/pi-ai';
import { resizeImage, type ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { isImage, ref } from './core/images.ts';
import { isMime, type Store } from './core/store.ts';

/** Kept images fit 2048 px on the long side and ~1.5 MB (2 MB as base64), re-encoded as JPEG 85 only when they don't already. */
export const IMAGE_LIMITS = { maxWidth: 2048, maxHeight: 2048, maxBytes: 2 * 1024 * 1024, jpegQuality: 85 };

const hash = (image: ImageContent) => createHash('sha256').update(image.data).digest('hex').slice(0, 16);
/** How a message's image reads in memory: named by the image as the message holds it, before any shrinking, so it always gets the same name. */
export const imageRef = (image: ImageContent) => ref(hash(image));

/** Pi's resizer leaves small images alone and returns null if it can't decode. */
async function shrink(image: ImageContent) {
  const resized = await resizeImage(Buffer.from(image.data, 'base64'), image.mimeType, IMAGE_LIMITS);
  return resized?.wasResized ? { ...image, data: resized.data, mimeType: resized.mimeType } : image;
}

/** Apply the same limits before Pi saves a child's tool result in context and on disk. */
export async function shrinkToolImages(event: ToolResultEvent) {
  let content: ToolResultEvent['content'] | undefined;
  for (const [index, block] of event.content.entries()) {
    if (!isImage(block)) continue;
    const kept = await shrink(block);
    if (kept !== block) (content ??= event.content.slice())[index] = kept;
  }
  // Pi drops structured content when an extension replaces content alone.
  if (content) return { content, structuredContent: event.structuredContent };
}

/** Keeps each image of a message's content in the store, once per distinct image, shrunk to IMAGE_LIMITS. */
export async function saveImages(store: Store, content: unknown) {
  if (!Array.isArray(content)) return;
  for (const image of content.filter(isImage)) {
    const name = hash(image);
    if (await store.image(name)) continue;
    const kept = await shrink(image);
    if (isMime(kept.mimeType)) await store.putImage(name, kept.mimeType, Buffer.from(kept.data, 'base64'));
  }
}
