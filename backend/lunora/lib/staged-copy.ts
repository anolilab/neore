/**
 * Move a staged upload (`lib/chat-upload-staging.ts`) into the content-addressed
 * chat file store without holding it in memory: the one store that a chat
 * attachment (`lib/chat-upload.ts`) and a workflow's reference media
 * (`lib/reference-media-upload.ts`) both finish with.
 *
 * The Workers R2 binding has no server-side copy, and the destination key is
 * `agent-files/<sha256>/<uuid>` (`lib/chat-file-key.ts`), so the hash has to be
 * known first. The caller opens the staging object once; its body is the hashing
 * pass, and its etag pins every later read to the version that was hashed.
 *
 * - Up to one part (`R2_PART_SIZE`): the body is read into one buffer, hashed
 *   and written with a single `store`. Three R2 calls, as before streaming.
 * - Larger: the body is hashed as it streams (counting the bytes, and checking
 *   the first `SNIFF_BYTES` on the way), then written as an R2 multipart upload,
 *   one ranged read per part, while a second digest checks them against the
 *   hash. Memory stays at one part, however large the file. `ctx.storage.store`
 *   would cap a stream at 16 MiB.
 *
 * Identical bytes dedupe through `agent.files.useExistingFile` / `addFile`, and
 * the caller gets a `chatFileAccess` grant. The staging object is the caller's
 * to delete.
 */
import { R2_PART_SIZE } from "@lunora/storage/upload";
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { deleteStoredObjects } from "../agent/client/object-deletes";
import { newChatFileKey } from "./chat-file-key";
import { CHAT_UPLOAD_EXPIRED, CHAT_UPLOAD_TOO_LARGE } from "./chat-upload-codes";
import { SNIFF_BYTES } from "./content-sniff";
import { storageLogger } from "./logger";
import { signedReadUrl } from "./storage-read";

const MEGABYTE = 1024 * 1024;

export const tooLarge = (maxBytes: number): LunoraError =>
    new LunoraError("PAYLOAD_TOO_LARGE", `Files of this type can be at most ${String(Math.floor(maxBytes / MEGABYTE))} MB.`, {
        data: { code: CHAT_UPLOAD_TOO_LARGE, maxBytes },
    });

export const expired = (): LunoraError =>
    new LunoraError("NOT_FOUND", "The upload expired or was never completed. Please attach the file again.", { data: { code: CHAT_UPLOAD_EXPIRED } });

/** An open download of a staging object: its metadata, its etag and its body. */
export type StagedObject = NonNullable<Awaited<ReturnType<ActionCtx["storage"]["download"]>>>;

const hex = (buffer: ArrayBuffer): string => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The object's bytes in `range`, as a buffer. A staging object is read a range at a time, never whole.
 * With `etag`, the read is refused unless it came from that version of the object.
 */
export const readRange = async (ctx: Pick<ActionCtx, "storage">, key: string, offset: number, length: number, etag?: string): Promise<Uint8Array> => {
    const object = await ctx.storage.download(key, { range: { length, offset } });

    if (!object?.body || (etag !== undefined && object.etag !== etag)) {
        await object?.body?.cancel();

        throw expired();
    }

    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());

    if (bytes.byteLength !== length) {
        throw expired();
    }

    return bytes;
};

/**
 * All of `body`, which must be `size` bytes long, in one buffer of that size. A
 * body that runs past `size` is only counted from there on, so it is refused
 * (over `maxBytes`) or answered as expired without holding more than `size`.
 */
const readBounded = async (body: ReadableStream<Uint8Array>, size: number, maxBytes: number): Promise<Uint8Array> => {
    const reader = body.getReader();
    const bytes = new Uint8Array(size);
    let seen = 0;

    for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (seen < size) {
            bytes.set(next.value.subarray(0, size - seen), seen);
        }

        seen += next.value.byteLength;

        if (seen > maxBytes) {
            await reader.cancel();

            throw tooLarge(maxBytes);
        }
    }

    if (seen !== size) {
        throw expired();
    }

    return bytes;
};

/**
 * SHA-256 of `body`, streamed. Counts the bytes it reads too, so a stored
 * object that disagrees with its own metadata (or grows past its cap) is
 * refused rather than hashed. `sniff` is given the first `SNIFF_BYTES` as they
 * go by (or the whole body, when it is shorter) and throws to refuse them, which
 * stops the read there.
 */
const digestOf = async (body: ReadableStream<Uint8Array>, size: number, maxBytes: number, sniff?: (head: Uint8Array) => void): Promise<string> => {
    let seen = 0;
    let head = new Uint8Array(0);
    let sniffed = sniff === undefined;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
        flush() {
            if (!sniffed) {
                sniff?.(head);
            }
        },
        transform(chunk, controller) {
            seen += chunk.byteLength;

            if (seen > maxBytes) {
                controller.error(tooLarge(maxBytes));

                return;
            }

            if (!sniffed) {
                head = new Uint8Array([...head, ...chunk.subarray(0, SNIFF_BYTES - head.byteLength)]);

                if (head.byteLength === SNIFF_BYTES) {
                    sniffed = true;
                    sniff?.(head);
                }
            }

            controller.enqueue(chunk);
        },
    });
    const digest = new crypto.DigestStream("SHA-256");

    await body.pipeThrough(counter).pipeTo(digest);

    if (seen !== size) {
        throw expired();
    }

    return hex(await digest.digest);
};

/**
 * Write `size` bytes from the staging object to `storageKey` as one multipart
 * upload, a range per part, while a second digest checks them against `hash`.
 * Every range must come from the version `etag` names. The upload is only
 * completed when the bytes match, so the key never holds bytes that differ from
 * the hash it names; otherwise it is aborted.
 */
const storeVerified = async (
    ctx: ActionCtx,
    stagingKey: string,
    storageKey: string,
    { contentType, etag, hash, size }: { contentType: string; etag: string; hash: string; size: number },
): Promise<void> => {
    const upload = await ctx.storage.createMultipartUpload(storageKey, { contentType });

    try {
        const digest = new crypto.DigestStream("SHA-256");
        const writer = digest.getWriter();
        const parts: { etag: string; partNumber: number }[] = [];

        for (let offset = 0, partNumber = 1; offset < size; offset += R2_PART_SIZE, partNumber += 1) {
            const length = Math.min(R2_PART_SIZE, size - offset);
            const bytes = await readRange(ctx, stagingKey, offset, length, etag);

            await writer.write(bytes);
            parts.push(await upload.uploadPart(partNumber, bytes));
        }

        await writer.close();

        if (hex(await digest.digest) !== hash) {
            throw expired();
        }

        await upload.complete(parts);
    } catch (error) {
        await upload.abort().catch((abortError: unknown) => {
            storageLogger.warn(`Failed to abort multipart upload ${storageKey}`, abortError);
        });

        throw error;
    }
};

/** A staged object stored as a chat file: its row, the key it lives under and a signed URL. */
export interface StoredStagedFile {
    fileId: Id<"chatFiles">;
    storageId: string;
    url: string;
}

/**
 * Store `userId`'s staged object as a chat file with a grant for `userId`.
 * `object` is the open download of `stagingKey`, its metadata already checked by
 * the caller and its body unread: it is hashed (refused over `maxBytes`, or when
 * the body is not `object.size` bytes long), deduplicated into an existing row
 * for the same bytes, else written under its own key. `sniff` checks the leading
 * bytes on the way and throws to refuse them (see {@link digestOf}).
 */
export const storeStagedFile = async (
    ctx: ActionCtx,
    userId: string,
    {
        contentType,
        filename,
        maxBytes,
        object,
        sniff,
        stagingKey,
    }: { contentType: string; filename: string; maxBytes: number; object: StagedObject; sniff?: (head: Uint8Array) => void; stagingKey: string },
): Promise<StoredStagedFile> => {
    const { etag, size } = object;

    if (!object.body) {
        throw expired();
    }

    const whole = size <= R2_PART_SIZE ? await readBounded(object.body, size, maxBytes) : undefined;

    let hash: string;

    if (whole) {
        sniff?.(whole.subarray(0, SNIFF_BYTES));
        hash = hex(await crypto.subtle.digest("SHA-256", whole));
    } else {
        hash = await digestOf(object.body, size, maxBytes, sniff);
    }

    // Recorded before the copy when no row is reused, as `storeFile` does: a copy whose row never lands is deleted by the sweep.
    const storageKey = newChatFileKey(hash);
    const reused = await ctx.runMutation(internal.agent.files.useExistingFile, { filename, hash, uploadKey: storageKey, userId });

    if (reused) {
        return { fileId: reused.fileId as Id<"chatFiles">, storageId: reused.storageId, url: await signedReadUrl(ctx.storage, reused.storageId) };
    }

    if (whole) {
        await ctx.storage.store(storageKey, whole, { contentType, maxSize: maxBytes });
    } else {
        await storeVerified(ctx, stagingKey, storageKey, { contentType, etag, hash, size });
    }

    const { discardedUpload, fileId, storageId } = await ctx.runMutation(internal.agent.files.addFile, {
        filename,
        hash,
        mediaType: contentType,
        storageId: storageKey,
        userId,
    });

    // A racing store's row was reused: this copy is not needed.
    if (discardedUpload) {
        await deleteStoredObjects(ctx, [discardedUpload]);
    }

    return { fileId: fileId as Id<"chatFiles">, storageId, url: await signedReadUrl(ctx.storage, storageId) };
};
