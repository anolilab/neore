/**
 * What happens to a staged upload (`lib/chat-upload-staging.ts`) once the
 * browser has sent its bytes: {@link takeStagedUpload} checks it and hands it to
 * the caller's finalize step, and {@link purgeStagedUploads} mops up what was
 * never finalized. Written against the narrow slice of an action context each
 * step needs, so it is testable without a Worker (`chat-upload.test.ts`).
 *
 * See `file.ts` for the chat attachment flow and `lib/upload-route.ts` for how
 * the bytes arrive.
 */
import { LunoraError } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_UNSUPPORTED_TYPE } from "./chat-upload-codes";
import { isUploadId, STAGING_TTL_MS, stagedPurposeIs, stagingKeyFor, stagingPrefixFor, uploadStatePrefixFor } from "./chat-upload-staging";
import { contentMatchesType, SNIFF_BYTES } from "./content-sniff";
import { chatAttachmentLimit, MAX_EXTRACTION_DOCUMENT_BYTES, VOICE_NOTE_MIME_TYPE } from "./document-limits";
import { storageLogger } from "./logger";
import { isServiceBound } from "./services";
import { expired, readRange, storeStagedFile, tooLarge } from "./staged-copy";
import { UPLOAD_ALLOWED_MIME } from "../vault/lib/file-constants";

/**
 * The most a chat finalize takes: the largest per-kind limit of any type the
 * chat allowlist accepts: documents, 25 MB (images are 20 MB, a voice note
 * 4 MB; other audio and video are not on that allowlist). The finalize streams
 * the object (`lib/staged-copy.ts`), so this is a size cap and no longer a
 * memory ceiling; only {@link takeStagedUpload}, which the vault and the
 * feedback form use, still reads the object whole. Reference video and audio
 * take `lib/reference-media-upload.ts`, whose caps are higher.
 */
export const FINALIZE_MAX_BYTES = MAX_EXTRACTION_DOCUMENT_BYTES;

/** Staging objects one housekeeping purge lists per page. */
const PURGE_LIST_LIMIT = 100;
/** Listing pages one purge walks; a backlog past that waits for the next sweep. */
const PURGE_MAX_PAGES = 10;

export const normalizeContentType = (contentType: string): string => contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";

/** What a chat takes: the shared list, and a voice note, which the vault and a workflow bundle do not. */
export const CHAT_UPLOAD_ALLOWED_MIME: ReadonlyArray<string> = [...UPLOAD_ALLOWED_MIME, VOICE_NOTE_MIME_TYPE];

/** The cap for `contentType`: its per-kind chat limit, never above {@link FINALIZE_MAX_BYTES}. */
export const uploadLimitFor = (contentType: string): number => Math.min(chatAttachmentLimit(contentType).maxBytes, FINALIZE_MAX_BYTES);

const unsupportedType = (): LunoraError =>
    new LunoraError("BAD_REQUEST", "This file type cannot be attached.", { data: { code: CHAT_UPLOAD_UNSUPPORTED_TYPE } });

const empty = (): LunoraError => new LunoraError("BAD_REQUEST", "The file is empty.");

/**
 * The checks on a staged object's metadata that need no bytes, in the order a
 * refusal should be reported: its purpose stamp (a reference-media object is
 * never a chat attachment, whatever its type says), the allowlist and the size
 * R2 reports against the cap. Returns the type it was stored with and its cap.
 */
const checkStagedObject = (
    object: { contentType: string | undefined; customMetadata: Record<string, string> | undefined; size: number },
    maxBytesFor: (contentType: string) => number,
    allowedTypes: ReadonlyArray<string>,
): { contentType: string; maxBytes: number } => {
    if (!stagedPurposeIs(object.customMetadata, "chat")) {
        throw unsupportedType();
    }

    const contentType = normalizeContentType(object.contentType ?? "");

    if (!allowedTypes.includes(contentType)) {
        throw unsupportedType();
    }

    const maxBytes = maxBytesFor(contentType);

    if (object.size > maxBytes) {
        throw tooLarge(maxBytes);
    }

    return { contentType, maxBytes };
};

const contentMismatch = (): LunoraError =>
    new LunoraError("BAD_REQUEST", "The file's contents do not match its type.", { data: { code: CHAT_UPLOAD_CONTENT_MISMATCH } });

/** A staged upload that passed every check, as {@link takeStagedUpload} hands it on. */
export interface StagedUpload {
    bytes: ArrayBuffer;
    contentType: string;
}

/**
 * Read what actually arrived under `userId`'s staging key for `uploadId`, check
 * its real size (`maxBytesFor` its stored type), its type against the
 * allowlist and its leading bytes, and hand it to `use`. The staging object is
 * deleted whatever the outcome, once it has been looked at.
 *
 * This reads the whole object into memory, for a caller that needs the bytes
 * (the vault, the feedback form). A chat attachment takes
 * {@link finalizeStagedUploadFile}, which streams.
 *
 * The size and type the upload route checked were the browser's DECLARATION;
 * this is the check on the bytes. Another user's upload is not addressable at
 * all — the key is rebuilt from `userId` — so it answers exactly like a missing
 * one.
 */
export const takeStagedUpload = async <T>(
    ctx: Pick<ActionCtx, "storage">,
    userId: string,
    uploadId: string,
    maxBytesFor: (contentType: string) => number,
    use: (upload: StagedUpload) => Promise<T>,
    /** The types this caller takes; a voice note belongs to a chat only. */
    allowedTypes: ReadonlyArray<string> = UPLOAD_ALLOWED_MIME,
): Promise<T> => {
    if (!isUploadId(uploadId)) {
        throw expired();
    }

    const key = stagingKeyFor(userId, uploadId);
    const object = await ctx.storage.download(key);

    if (!object) {
        throw expired();
    }

    try {
        let checked: ReturnType<typeof checkStagedObject>;

        try {
            checked = checkStagedObject(
                { contentType: object.httpMetadata?.contentType, customMetadata: object.customMetadata, size: object.size },
                maxBytesFor,
                allowedTypes,
            );
        } catch (error) {
            await object.body?.cancel();

            throw error;
        }

        const { contentType, maxBytes } = checked;

        const bytes = object.body ? await new Response(object.body).arrayBuffer() : new ArrayBuffer(0);

        // `size` is R2's word; the bytes are the truth.
        if (bytes.byteLength > maxBytes) {
            throw tooLarge(maxBytes);
        }

        if (bytes.byteLength === 0) {
            throw empty();
        }

        if (!contentMatchesType(new Uint8Array(bytes, 0, Math.min(SNIFF_BYTES, bytes.byteLength)), contentType)) {
            throw contentMismatch();
        }

        return await use({ bytes, contentType });
    } finally {
        await ctx.storage.delete(key).catch((error: unknown) => {
            storageLogger.warn(`Failed to delete staged upload ${key}`, error);
        });
    }
};

/**
 * What a chat-import file must be before anything reads it whole: a chat
 * upload (not reference media), `application/json`, within the chat document
 * cap. The import reads the object into memory, so this is its size gate too.
 * Metadata only, so a refused file is never read.
 */
export const assertStagedChatJson = async (ctx: Pick<ActionCtx, "storage">, key: string): Promise<void> => {
    const metadata = await ctx.storage.getMetadata(key);

    if (!metadata) {
        throw expired();
    }

    if (!stagedPurposeIs(metadata.customMetadata, "chat") || normalizeContentType(metadata.contentType ?? "") !== "application/json") {
        throw unsupportedType();
    }

    const { maxBytes } = chatAttachmentLimit("application/json");

    if (metadata.size > maxBytes) {
        throw tooLarge(maxBytes);
    }
};

/** A finalized chat file: its row, the key it is stored under (`lib/chat-file-key.ts`), the type it was stored with and a signed URL. */
export interface FinalizedChatFile {
    fileId: Id<"chatFiles">;
    mediaType: string;
    storageId: string;
    url: string;
}

/**
 * Turn `userId`'s staged `uploadId` into a chat file: stored under its own key
 * (or deduplicated into an existing row for the same bytes) with a grant for `userId`, and queued for text extraction.
 *
 * The object is never held in memory: its type is checked against its first
 * {@link SNIFF_BYTES} (a range read), and the copy is the streaming store of
 * `lib/staged-copy.ts`, which counts the bytes it reads against the cap. The
 * staging object is deleted whatever the outcome, once it has been looked at.
 */
export const finalizeStagedUploadFile = async (ctx: ActionCtx, userId: string, args: { filename: string; uploadId: string }): Promise<FinalizedChatFile> => {
    if (!isUploadId(args.uploadId)) {
        throw expired();
    }

    const key = stagingKeyFor(userId, args.uploadId);
    const metadata = await ctx.storage.getMetadata(key);

    if (!metadata) {
        throw expired();
    }

    try {
        const { contentType, maxBytes } = checkStagedObject(
            { contentType: metadata.contentType, customMetadata: metadata.customMetadata, size: metadata.size },
            uploadLimitFor,
            CHAT_UPLOAD_ALLOWED_MIME,
        );

        if (metadata.size === 0) {
            throw empty();
        }

        if (!contentMatchesType(await readRange(ctx, key, 0, Math.min(SNIFF_BYTES, metadata.size)), contentType)) {
            throw contentMismatch();
        }

        // `size` is R2's word; the stream counts the real bytes against the cap.
        const { fileId, storageId, url } = await storeStagedFile(ctx, userId, {
            contentType,
            filename: args.filename,
            maxBytes,
            size: metadata.size,
            stagingKey: key,
        });

        // Text extraction runs in the background via the document-parser Worker.
        if (isServiceBound(ctx, "documentParser")) {
            await ctx.scheduler.runAfter(0, internal.agent.extraction.extractDocumentText, { fileId, mediaType: contentType, storageId });
        }

        return { fileId, mediaType: contentType, storageId, url };
    } finally {
        await ctx.storage.delete(key).catch((error: unknown) => {
            storageLogger.warn(`Failed to delete staged upload ${key}`, error);
        });
    }
};

/** What the browser's finalize procedures answer: the file and its URL only, from {@link finalizeStagedUploadFile}. */
export const finalizeStagedUpload = async (
    ctx: ActionCtx,
    userId: string,
    args: { filename: string; uploadId: string },
): Promise<{ fileId: Id<"chatFiles">; url: string }> => {
    const { fileId, url } = await finalizeStagedUploadFile(ctx, userId, args);

    return { fileId, url };
};

/** The keys under `prefix` last written before `cutoff`, at most {@link PURGE_MAX_PAGES} pages of them. */
const staleKeys = async (storage: Pick<ActionCtx["storage"], "list">, prefix: string, cutoff: number): Promise<string[]> => {
    const stale: string[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < PURGE_MAX_PAGES; page += 1) {
        const listing = await storage.list(prefix, { limit: PURGE_LIST_LIMIT, ...(cursor && { cursor }) });

        // An object with no upload time counts as old: the per-key reap is the
        // precise path, this one only mops up.
        stale.push(...listing.objects.filter((object) => object.uploaded === undefined || object.uploaded.getTime() < cutoff).map((object) => object.key));

        if (!listing.truncated || !listing.cursor) {
            break;
        }

        cursor = listing.cursor;
    }

    return stale;
};

/**
 * Deletes `userId`'s staging objects uploaded before `now - STAGING_TTL_MS`,
 * and the state of uploads untouched for as long — abandoned midway, so they
 * never produced a staging object for the per-key reap to find. Every write to
 * an upload rewrites its state object, so a live upload is never that old.
 */
export const purgeStagedUploads = async (storage: Pick<ActionCtx["storage"], "delete" | "list">, userId: string, now: number): Promise<number> => {
    const cutoff = now - STAGING_TTL_MS;
    const stale = [...(await staleKeys(storage, stagingPrefixFor(userId), cutoff)), ...(await staleKeys(storage, uploadStatePrefixFor(userId), cutoff))];
    let deleted = 0;

    for (const key of stale) {
        try {
            await storage.delete(key);
            deleted += 1;
        } catch (error) {
            storageLogger.warn(`Failed to purge staged upload ${key}`, error);
        }
    }

    return deleted;
};
