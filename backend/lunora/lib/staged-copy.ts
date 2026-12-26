/**
 * Move a staged upload (`lib/chat-upload-staging.ts`) into the content-addressed
 * chat file store without holding it in memory: the one streaming store that a
 * chat attachment (`lib/chat-upload.ts`) and a workflow's reference media
 * (`lib/reference-media-upload.ts`) both finish with.
 *
 * The Workers R2 binding has no server-side copy, and the destination key is
 * `agent-files/<sha256>/<uuid>` (`lib/chat-file-key.ts`), so the hash has to be
 * known first. One pass hashes the object through a counting stream; the object
 * is then written as an R2 multipart upload, one range per part, while a second
 * digest checks the bytes against the hash. Memory stays at one part, however
 * large the file. `ctx.storage.store` would cap a stream at 16 MiB and
 * `storeFile` buffers the whole object, so neither does this.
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
import { storageLogger } from "./logger";
import { signedReadUrl } from "./storage-read";

const MEGABYTE = 1024 * 1024;

export const tooLarge = (maxBytes: number): LunoraError =>
    new LunoraError("PAYLOAD_TOO_LARGE", `Files of this type can be at most ${String(Math.floor(maxBytes / MEGABYTE))} MB.`, {
        data: { code: CHAT_UPLOAD_TOO_LARGE, maxBytes },
    });

export const expired = (): LunoraError =>
    new LunoraError("NOT_FOUND", "The upload expired or was never completed. Please attach the file again.", { data: { code: CHAT_UPLOAD_EXPIRED } });

const hex = (buffer: ArrayBuffer): string => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** The object's bytes in `range`, as a buffer. A staging object is read a range at a time, never whole. */
export const readRange = async (ctx: Pick<ActionCtx, "storage">, key: string, offset: number, length: number): Promise<Uint8Array> => {
    const object = await ctx.storage.download(key, { range: { length, offset } });

    if (!object?.body) {
        throw expired();
    }

    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());

    if (bytes.byteLength !== length) {
        throw expired();
    }

    return bytes;
};

/**
 * SHA-256 of the whole staging object, streamed. Counts the bytes it reads too,
 * so a stored object that disagrees with its own metadata (or grows past its
 * cap) is refused rather than hashed.
 */
const digestOf = async (ctx: Pick<ActionCtx, "storage">, key: string, size: number, maxBytes: number): Promise<string> => {
    const object = await ctx.storage.download(key);

    if (!object?.body) {
        throw expired();
    }

    let seen = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            seen += chunk.byteLength;

            if (seen > maxBytes) {
                controller.error(tooLarge(maxBytes));

                return;
            }

            controller.enqueue(chunk);
        },
    });
    const digest = new crypto.DigestStream("SHA-256");

    await object.body.pipeThrough(counter).pipeTo(digest);

    if (seen !== size) {
        throw expired();
    }

    return hex(await digest.digest);
};

/**
 * Write `size` bytes from the staging object to `storageKey` as one multipart
 * upload, a range per part, while a second digest checks them against `hash`.
 * The upload is only completed when the bytes match, so the key never holds
 * bytes that differ from the hash it names; otherwise it is aborted.
 */
const storeVerified = async (
    ctx: ActionCtx,
    stagingKey: string,
    storageKey: string,
    { contentType, hash, size }: { contentType: string; hash: string; size: number },
): Promise<void> => {
    const upload = await ctx.storage.createMultipartUpload(storageKey, { contentType });

    try {
        const digest = new crypto.DigestStream("SHA-256");
        const writer = digest.getWriter();
        const parts: { etag: string; partNumber: number }[] = [];

        for (let offset = 0, partNumber = 1; offset < size; offset += R2_PART_SIZE, partNumber += 1) {
            const length = Math.min(R2_PART_SIZE, size - offset);
            const bytes = await readRange(ctx, stagingKey, offset, length);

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
 * Store `userId`'s staged object (`size` bytes at `stagingKey`, already checked
 * against its metadata) as a chat file with a grant for `userId`: hashed as a
 * stream (refused over `maxBytes`, or when the stream is not `size` bytes long),
 * deduplicated into an existing row for the same bytes, else copied under its
 * own key.
 */
export const storeStagedFile = async (
    ctx: ActionCtx,
    userId: string,
    { contentType, filename, maxBytes, size, stagingKey }: { contentType: string; filename: string; maxBytes: number; size: number; stagingKey: string },
): Promise<StoredStagedFile> => {
    const hash = await digestOf(ctx, stagingKey, size, maxBytes);
    // Recorded before the copy when no row is reused, as `storeFile` does: a copy whose row never lands is deleted by the sweep.
    const storageKey = newChatFileKey(hash);
    const reused = await ctx.runMutation(internal.agent.files.useExistingFile, { filename, hash, uploadKey: storageKey, userId });

    if (reused) {
        return { fileId: reused.fileId as Id<"chatFiles">, storageId: reused.storageId, url: await signedReadUrl(ctx.storage, reused.storageId) };
    }

    await storeVerified(ctx, stagingKey, storageKey, { contentType, hash, size });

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
