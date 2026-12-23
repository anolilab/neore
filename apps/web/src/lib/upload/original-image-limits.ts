/**
 * What an image may be when it is sent as the person attached it, with resizing switched off (`resizesImageAttachments`).
 * Nothing shrinks it then, so a file a model provider would refuse is refused here, by name and by limit, instead of
 * as a provider error in the middle of a send.
 *
 * Bytes: Amazon Bedrock takes 5 MB of base64 per image, which is {@link ORIGINAL_IMAGE_MAX_BYTES} of file; Anthropic's own API
 * takes 10 MB. Bedrock is a route here, so it sets the number (the same one an answer to a question may carry,
 * `ASK_USER_IMAGE_MAX_BYTES`). The server's own cap (20 MB) and the gateway's per-request limits are far above it.
 *
 * Pixels: Anthropic refuses an image over 8000 px on a side. A request that holds more than 20 images, earlier turns
 * included, gets a stricter side limit there; nothing here counts a chat's images, so an original near the limit can
 * still be refused by the provider in a chat with that many.
 * (https://platform.claude.com/docs/en/build-with-claude/vision)
 */

import { ASK_USER_IMAGE_MAX_BYTES } from "@neore/backend/ask-user-limits";

import { canBeResized, readImageSize } from "./image-downscale";

/** The most an original image may weigh, in bytes: Bedrock's 5 MB of base64. */
export const ORIGINAL_IMAGE_MAX_BYTES = ASK_USER_IMAGE_MAX_BYTES;

/** The longest side an original image may have, in pixels: Anthropic's hard limit. */
export const ORIGINAL_IMAGE_MAX_EDGE = 8000;

/**
 * Which limit an image is over, and the limit's value. `resizable` says whether switching resizing back on would shrink this very
 * file: false for a type the resizer never re-encodes (GIF, a PNG or WebP with transparency or animation), one under its
 * 3.4 MB threshold, or one with too many pixels to decode.
 */
export type OriginalImageRefusal = { limit: "bytes"; maxBytes: number; resizable: boolean } | { limit: "edge"; maxEdge: number; resizable: boolean };

/**
 * The limit `file` is over as it stands, or `undefined` when it may be sent. The weight is judged first, since it
 * needs no read; the sides come from the header, so an image whose header cannot be read is not refused for them
 * (the server and the provider still judge it, as they do for a resized one).
 */
export const originalImageRefusal = async (file: File): Promise<OriginalImageRefusal | undefined> => {
    if (file.size > ORIGINAL_IMAGE_MAX_BYTES) {
        return { limit: "bytes", maxBytes: ORIGINAL_IMAGE_MAX_BYTES, resizable: await canBeResized(file) };
    }

    const size = await readImageSize(file);

    if (size && Math.max(size.width, size.height) > ORIGINAL_IMAGE_MAX_EDGE) {
        return { limit: "edge", maxEdge: ORIGINAL_IMAGE_MAX_EDGE, resizable: await canBeResized(file) };
    }

    return undefined;
};

/** A weight limit in megabytes as the person reads it: 3.75, not the floor of it. */
export const originalImageMegabytes = (maxBytes: number): string => String(Math.round((maxBytes / (1024 * 1024)) * 100) / 100);
