/**
 * What happens to a staged upload (`lib/chat-upload-staging.ts`) once the
 * browser has sent its bytes: {@link finalizeStagedUploadFile} checks it and
 * stores it as a chat file, {@link takeStagedUpload} checks it and hands its
 * bytes to a caller that needs them in memory, and {@link purgeStagedUploads}
 * mops up what was never finalized. Written against the narrow slice of an action context each
 * step needs, so it is testable without a Worker (`chat-upload.test.ts`).
 *
 * See `file.ts` for the chat attachment flow and `lib/upload-route.ts` for how
 * the bytes arrive.
 */
import { LunoraError } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { DOCUMENT_JOBS_SECRET } from "../env";
import { CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_UNSUPPORTED_TYPE } from "./chat-upload-codes";
import {
    isUploadId,
    LARGE_STAGING_TTL_MS,
    purposeOfStagingKey,
    STAGING_TTL_MS,
    stagedPurposeIs,
    stagingKeyFor,
    stagingPrefixFor,
    uploadStatePrefixFor,
} from "./chat-upload-staging";
import { contentMatchesType, SNIFF_BYTES } from "./content-sniff";
import { chatAttachmentLimit, chatUploadLimit, DOCUMENT_JOBS_FLAG, MAX_EXTRACTION_DOCUMENT_BYTES, VOICE_NOTE_MIME_TYPE } from "./document-limits";
import { isFeatureFlagEnabled } from "./feature-flag";
import { storageLogger } from "./logger";
import { isServiceBound } from "./services";
import type { StagedObject } from "./staged-copy";
import { expired, storeStagedFile, tooLarge } from "./staged-copy";
import { abortMultipartUploadOf } from "./storage-cleanup";
import { UPLOAD_ALLOWED_MIME } from "../vault/lib/file-constants";

/**
 * The most a chat finalize takes, a large document aside ({@link uploadLimitFor}): the largest per-kind limit of any type the
 * chat allowlist accepts: documents, 25 MB (images are 20 MB, a voice note
 * 4 MB; other audio and video are not on that allowlist). The finalize holds
 * at most one part of the object (`lib/staged-copy.ts`), so this is a size cap
 * and no longer a memory ceiling. The callers that read an object whole
 * ({@link takeStagedUpload} for the vault and the feedback form, and the chat
 * import) keep their own caps. Reference video and audio take
 * `lib/reference-media-upload.ts`, whose caps are higher.
 */
export const FINALIZE_MAX_BYTES = MAX_EXTRACTION_DOCUMENT_BYTES;

/** Staging objects one housekeeping purge lists per page. */
const PURGE_LIST_LIMIT = 100;
/** Listing pages one purge walks; a backlog past that waits for the next sweep. */
const PURGE_MAX_PAGES = 10;

export const normalizeContentType = (contentType: string): string => contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";

/** What a chat takes: the shared list, and a voice note, which the vault and a workflow bundle do not. */
export const CHAT_UPLOAD_ALLOWED_MIME: ReadonlyArray<string> = [...UPLOAD_ALLOWED_MIME, VOICE_NOTE_MIME_TYPE];

/**
 * The cap for `contentType`: its per-kind chat limit, never above {@link FINALIZE_MAX_BYTES} — except a document of someone whose
 * documents the container reader reads (`readsLargeDocuments`, {@link chatUploadLimit}).
 */
export const uploadLimitFor = (contentType: string, readsLargeDocuments = false): number => {
    const { isDocument, maxBytes } = chatUploadLimit(contentType, readsLargeDocuments);

    return isDocument ? maxBytes : Math.min(maxBytes, FINALIZE_MAX_BYTES);
};

/**
 * Whether a document over {@link MAX_EXTRACTION_DOCUMENT_BYTES} may become a chat file of `userId` now: the gate a document job
 * passes (`agent/extraction-jobs.ts`). The upload's create asked too (`lib/upload-route.ts`); the finalize asks again, so nothing is
 * stored that no reader would take.
 */
const readsLargeDocumentsNow = async (ctx: ActionCtx, userId: string): Promise<boolean> =>
    isServiceBound(ctx, "documentJobs") && DOCUMENT_JOBS_SECRET !== "" && (await isFeatureFlagEnabled(DOCUMENT_JOBS_FLAG, userId));

const unsupportedType = (): LunoraError =>
    new LunoraError("BAD_REQUEST", "This file type cannot be attached.", { data: { code: CHAT_UPLOAD_UNSUPPORTED_TYPE } });

const empty = (): LunoraError => new LunoraError("BAD_REQUEST", "The file is empty.");

/**
 * The checks on a staged object's metadata that need no bytes, in the order a
 * refusal should be reported: its purpose stamp (a reference-media object is
 * never a chat attachment, whatever its type says), the allowlist and the size
 * R2 reports against the cap. Returns the type it was stored with and its cap;
 * a refused object's body is cancelled, unread.
 */
const checkStagedObject = async (
    object: StagedObject,
    maxBytesFor: (contentType: string) => number,
    allowedTypes: ReadonlyArray<string>,
): Promise<{ contentType: string; maxBytes: number }> => {
    try {
        if (!stagedPurposeIs(object.customMetadata, "chat")) {
            throw unsupportedType();
        }

        const contentType = normalizeContentType(object.httpMetadata?.contentType ?? "");

        if (!allowedTypes.includes(contentType)) {
            throw unsupportedType();
        }

        const maxBytes = maxBytesFor(contentType);

        if (object.size > maxBytes) {
            throw tooLarge(maxBytes);
        }

        return { contentType, maxBytes };
    } catch (error) {
        await object.body?.cancel();

        throw error;
    }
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
        const { contentType, maxBytes } = await checkStagedObject(object, maxBytesFor, allowedTypes);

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
 * One download answers the checks (the purpose stamp, the allowlist and the
 * size) and carries the body, which `lib/staged-copy.ts` hashes and stores: a
 * file of one part or less in a single buffer, a larger one as a stream whose
 * first `SNIFF_BYTES` are checked against the type as they pass, with the real
 * byte count held to the cap. The staging object is deleted whatever the
 * outcome, once it has been looked at.
 */
export const finalizeStagedUploadFile = async (
    ctx: ActionCtx,
    userId: string,
    args: { filename: string; uploadId: string },
    /** Whether this caller takes a document over 25 MiB at all: the browser's finalize does, a host's does not. */
    { takesLargeDocuments = false }: { takesLargeDocuments?: boolean } = {},
): Promise<FinalizedChatFile> => {
    if (!isUploadId(args.uploadId)) {
        throw expired();
    }

    const key = stagingKeyFor(userId, args.uploadId);
    const object = await ctx.storage.download(key);

    if (!object) {
        throw expired();
    }

    try {
        // The gate is asked only for an object over the ordinary cap.
        const isLarge = takesLargeDocuments && object.size > MAX_EXTRACTION_DOCUMENT_BYTES && (await readsLargeDocumentsNow(ctx, userId));
        const { contentType, maxBytes } = await checkStagedObject(object, (type) => uploadLimitFor(type, isLarge), CHAT_UPLOAD_ALLOWED_MIME);

        if (object.size === 0) {
            await object.body?.cancel();

            throw empty();
        }

        // `size` is R2's word; the store counts the real bytes against the cap.
        const { fileId, storageId, url } = await storeStagedFile(ctx, userId, {
            contentType,
            filename: args.filename,
            maxBytes,
            object,
            sniff: (head) => {
                if (!contentMatchesType(head, contentType)) {
                    throw contentMismatch();
                }
            },
            stagingKey: key,
        });

        // Text extraction runs in the background via the document-parser Worker.
        if (isServiceBound(ctx, "documentParser")) {
            await ctx.scheduler.runAfter(0, internal.agent.extraction.extractDocumentText, { fileId, mediaType: contentType, storageId, userId });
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
    const { fileId, url } = await finalizeStagedUploadFile(ctx, userId, args, { takesLargeDocuments: true });

    return { fileId, url };
};

/**
 * The keys under `prefix` last written before `cutoff`, at most {@link PURGE_MAX_PAGES} pages of them. A large chat upload is older
 * only before `largeCutoff`: it takes long to send and to finalize.
 */
const staleKeys = async (storage: Pick<ActionCtx["storage"], "list">, prefix: string, cutoff: number, largeCutoff = cutoff): Promise<string[]> => {
    const stale: string[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < PURGE_MAX_PAGES; page += 1) {
        const listing = await storage.list(prefix, { limit: PURGE_LIST_LIMIT, ...(cursor && { cursor }) });

        // An object with no upload time counts as old: the per-key reap is the
        // precise path, this one only mops up.
        stale.push(
            ...listing.objects
                .filter((object) => {
                    const isLargeChat = object.size > MAX_EXTRACTION_DOCUMENT_BYTES && purposeOfStagingKey(object.key) === "chat";

                    return object.uploaded === undefined || object.uploaded.getTime() < (isLargeChat ? largeCutoff : cutoff);
                })
                .map((object) => object.key),
        );

        if (!listing.truncated || !listing.cursor) {
            break;
        }

        cursor = listing.cursor;
    }

    return stale;
};

/**
 * Deletes `userId`'s staging objects uploaded before `now - STAGING_TTL_MS`
 * (a large chat upload: before `now - LARGE_STAGING_TTL_MS`), and the state of
 * uploads untouched for `STAGING_TTL_MS` — abandoned midway, so they never
 * produced a staging object for the per-key reap to find. Every write to an
 * upload rewrites its state object, so a live upload is never that old. The
 * multipart upload such a state names is aborted with it.
 */
export const purgeStagedUploads = async (
    storage: Pick<ActionCtx["storage"], "delete" | "download" | "list" | "resumeMultipartUpload">,
    userId: string,
    now: number,
): Promise<number> => {
    const cutoff = now - STAGING_TTL_MS;
    const stale = [
        ...(await staleKeys(storage, stagingPrefixFor(userId), cutoff, now - LARGE_STAGING_TTL_MS)),
        ...(await staleKeys(storage, uploadStatePrefixFor(userId), cutoff)),
    ];
    let deleted = 0;

    for (const key of stale) {
        await abortMultipartUploadOf(storage, key);

        try {
            await storage.delete(key);
            deleted += 1;
        } catch (error) {
            storageLogger.warn(`Failed to purge staged upload ${key}`, error);
        }
    }

    return deleted;
};
