/**
 * A knowledge-base document uploaded over TUS with `purpose=knowledge`
 * (`lib/upload-route.ts`). The route writes it straight to the key its row
 * names, `knowledge/<userId>/<uploadId>`, so {@link finalizeKnowledgeUpload}
 * checks the object where it lies and inserts the row: nothing is copied.
 *
 * Because the key IS the file once a row names it, nothing here deletes an
 * object without looking for that row first
 * ({@link discardUnclaimedUpload}): a repeated finalize must not take the
 * bytes from under the row the first one made.
 *
 * Every upload has a reservation (`knowledgeUploadReservations`), written by
 * the route when the upload is created: its declared bytes count against the
 * quota until the finalize turns it into the file's row or a discard removes
 * it. The row is inserted only while the reservation is there, and a discard
 * deletes the reservation in the transaction that schedules the object's
 * delete, so no row can be inserted for a deleted object. An upload given up on
 * is terminated over TUS, and the route drops it at once
 * ({@link terminateKnowledgeUpload}) instead of leaving it to the reap.
 *
 * No hash is taken: knowledge rows are not deduplicated.
 *
 * Who reads the file is decided once, at the insert, from what the create
 * found (`knowledgeUploadReservations.jobs`, never the flag again): a file
 * over 5 MB goes to a document job (`knowledge/extraction-jobs.ts`), every
 * other one to the parser.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { normalizeContentType } from "../lib/chat-upload";
import { CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_UNSUPPORTED_TYPE } from "../lib/chat-upload-codes";
import {
    isUploadId,
    KNOWLEDGE_UPLOAD_GUEST_MESSAGE,
    KNOWLEDGE_UPLOAD_IDLE_MS,
    STALE_KNOWLEDGE_RESERVATION_MS,
    stagedPurposeIs,
    stagingKeyFor,
    UNCLAIMED_KNOWLEDGE_UPLOAD_TTL_MS,
    UPLOAD_LEASE_MS,
    uploadStateKeyFor,
} from "../lib/chat-upload-staging";
import { contentMatchesType, SNIFF_BYTES } from "../lib/content-sniff";
import { authAction, rateLimit } from "../lib/crpc";
import { MAX_KNOWLEDGE_JOB_UPLOAD_BYTES } from "../lib/document-limits";
import { storageLogger } from "../lib/logger";
import { expired, readRange, tooLarge } from "../lib/staged-copy";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";
import { MAX_LENGTH } from "../lib/validators";
import { KNOWLEDGE_DOCUMENT_MIME_TYPES, MAX_FILE_SIZE } from "../vault/lib/file-constants";
import { addedByOthers, insertJobDocument, insertStoredDocument, isJobDocument } from "./documents";
import { normalizeRelativePath, requireDocumentName, requireOwnCollectionId } from "./documents-shared";
import type { KnowledgeTier } from "./quota";
import { assertKnowledgeQuota, KNOWLEDGE_QUOTA, knowledgeQuotaProblem, knowledgeTierOf, knowledgeUsage } from "./quota";

const KNOWLEDGE_TYPES: ReadonlySet<string> = new Set(KNOWLEDGE_DOCUMENT_MIME_TYPES);

/** The row that names `storageKey`, of this user's. At most one: only {@link insertUploadedDocument} makes them, and it looks first. */
const rowNaming = async (ctx: Pick<QueryCtx, "db">, userId: string, storageKey: string) =>
    await ctx.db
        .query("knowledgeFiles")
        .withIndex("by_userId_storageKey", (q) => q.eq("userId", userId).eq("storageKey", storageKey))
        .first();

const reservationOf = async (ctx: Pick<QueryCtx, "db">, userId: string, uploadId: string) =>
    await ctx.db
        .query("knowledgeUploadReservations")
        .withIndex("by_userId_uploadId", (q) => q.eq("userId", userId).eq("uploadId", uploadId))
        .first();

/**
 * Drops an upload's reservation and, when no row names it, schedules the delete of its object and of its upload state, so an upload still
 * unfinished cannot complete afterwards into an object nothing would ever delete. One transaction: a finalize inserts its row only while
 * the reservation is there.
 */
const dropUpload = async (ctx: Pick<MutationCtx, "db" | "scheduler">, userId: string, uploadId: string): Promise<void> => {
    const storageKey = stagingKeyFor(userId, uploadId, "knowledge");
    const reservation = await reservationOf(ctx, userId, uploadId);

    if (reservation) {
        await ctx.db.delete("knowledgeUploadReservations", reservation._id);
    }

    if (!(await rowNaming(ctx, userId, storageKey))) {
        await scheduleObjectDeletion(ctx, [storageKey, uploadStateKeyFor(userId, uploadId)]);
    }
};

/** How much of `userId`'s quota is left for a new upload: what the route caps a `knowledge` create at. */
export const knowledgeUploadAllowance = internalQuery
    .input({ tier: v.union(v.literal("free"), v.literal("premium")), userId: v.string() })
    .output(v.object({ bytes: v.number(), files: v.number() }))
    .query(async ({ args, ctx }) => {
        const used = await knowledgeUsage(ctx, args.userId, args.tier);
        const quota = KNOWLEDGE_QUOTA[args.tier];

        return { bytes: Math.max(0, quota.maxBytes - used.bytes), files: Math.max(0, quota.maxFiles - used.files) };
    });

/**
 * Reserves a created upload's declared bytes. `false` when they no longer fit (another create took the room since the route's check): the
 * upload is then dropped, and the route answers 413.
 */
export const reserveKnowledgeUpload = internalMutation
    .input({
        bytes: v.number(),
        jobs: v.optional(v.boolean()),
        tier: v.union(v.literal("free"), v.literal("premium")),
        uploadId: v.string(),
        userId: v.string(),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const { bytes, jobs, tier, uploadId, userId } = args;

        if (knowledgeQuotaProblem(await knowledgeUsage(ctx, userId, tier), { bytes, files: 1 }, KNOWLEDGE_QUOTA[tier])) {
            await dropUpload(ctx, userId, uploadId);

            return false;
        }

        await ctx.db.insert("knowledgeUploadReservations", { bytes, createdAt: ctx.now, ...(jobs === true && { jobs }), uploadId, userId });

        return true;
    });

/** What an upload is now: the file it was finalized into, or else its reservation, read in one transaction. */
export const findUploadedDocument = internalQuery
    .input({ storageKey: v.string(), uploadId: v.string(), userId: v.string() })
    .output(v.object({ fileId: v.union(v.id("knowledgeFiles"), v.null()), reserved: v.union(v.object({ jobs: v.boolean() }), v.null()) }))
    .query(async ({ args, ctx }) => {
        const row = await rowNaming(ctx, args.userId, args.storageKey);
        const reservation = row ? null : await reservationOf(ctx, args.userId, args.uploadId);

        return { fileId: row?._id ?? null, reserved: reservation ? { jobs: reservation.jobs === true } : null };
    });

/**
 * Turns a checked upload's reservation into its file's row, for the parser or, for a file over 5 MB whose create found the jobs path open,
 * for a document job. An upload already finalized answers its
 * row's id before anything else is checked, so a retry is not refused by the
 * quota its own file now counts against; one with no reservation was discarded
 * and is refused as expired.
 */
export const insertUploadedDocument = internalMutation
    .input({
        collectionId: v.optional(v.id("knowledgeCollections")),
        mimeType: v.string(),
        name: v.string(),
        /** The upload is finalized from a sign-in not the owner's own (`addedByOthers`): the row is flagged. */
        othersAdded: v.optional(v.boolean()),
        relativePath: v.optional(v.string()),
        size: v.number(),
        storageKey: v.string(),
        tier: v.union(v.literal("free"), v.literal("premium")),
        uploadId: v.string(),
        userId: v.string(),
    })
    .output(v.id("knowledgeFiles"))
    .mutation(async ({ args, ctx }) => {
        const { collectionId, othersAdded, tier, uploadId, userId, ...document } = args;
        const existing = await rowNaming(ctx, userId, document.storageKey);

        if (existing) {
            return existing._id;
        }

        const reservation = await reservationOf(ctx, userId, uploadId);

        if (!reservation) {
            throw expired();
        }

        // A large file takes a container; ten small ones in one drop must not take all of them, so up to 5 MB stays on the parser.
        const byJob = reservation.jobs === true && document.size > MAX_FILE_SIZE;

        if (byJob && !isJobDocument(userId, document)) {
            throw new LunoraError("BAD_REQUEST", "This file type cannot be added to your knowledge base.", {
                data: { code: CHAT_UPLOAD_UNSUPPORTED_TYPE },
            });
        }

        if (!byJob && document.size > MAX_FILE_SIZE) {
            throw tooLarge(MAX_FILE_SIZE);
        }

        // Deleted first, so the file is not counted twice against the quota. A refusal below rolls this back.
        await ctx.db.delete("knowledgeUploadReservations", reservation._id);
        await requireOwnCollectionId(ctx.db, collectionId, userId);
        await assertKnowledgeQuota(ctx, userId, tier, { bytes: document.size, files: 1 });

        const insert = byJob ? insertJobDocument : insertStoredDocument;

        return await insert(ctx, { collectionId, othersAdded, userId }, document);
    });

/**
 * Discards an upload no row names: a refused finalize, and the reap below. A claimed upload is left alone.
 *
 * It looks for the row on this shard only, which relies on no `knowledge`
 * upload ever coming from a guest: a guest merge moves a row to the new
 * account's shard and leaves the guest's id in its `storageKey`.
 */
export const discardUnclaimedUpload = internalMutation
    .input({ uploadId: v.string(), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await dropUpload(ctx, args.userId, args.uploadId);

        return null;
    });

/**
 * A TUS `DELETE` of `userId`'s upload that the route carried out (`lib/upload-route.ts`): while it is still reserved, drops it as the
 * reap does. Without a reservation (finalized, already dropped, another person's, or no `knowledge` upload at all) nothing is touched.
 * The object is deleted again once any write lease has run out, for a chunk that completes it after the first delete: with the
 * reservation gone, no row can name the key.
 */
export const terminateKnowledgeUpload = internalMutation
    .input({ uploadId: v.string(), userId: v.string() })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        if (!(await reservationOf(ctx, args.userId, args.uploadId))) {
            return false;
        }

        await dropUpload(ctx, args.userId, args.uploadId);
        await ctx.scheduler.runAfter(UPLOAD_LEASE_MS, internal.lib.storage_cleanup.deleteObjects, {
            keys: [stagingKeyFor(args.userId, args.uploadId, "knowledge")],
        });

        return true;
    });

/**
 * The job each create schedules on the uploader's shard: while the upload state was written within the last hour and the upload is younger
 * than a day, it looks again in an hour; otherwise it discards the upload. A state that is gone counts as idle.
 */
export const reapKnowledgeUpload = internalAction
    .input({ createdAt: v.number(), uploadId: v.string(), userId: v.string() })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const now = Date.now();

        if (now - args.createdAt < UNCLAIMED_KNOWLEDGE_UPLOAD_TTL_MS) {
            const state = await ctx.storage.head(uploadStateKeyFor(args.userId, args.uploadId));

            if (state?.uploaded !== undefined && now - state.uploaded.getTime() < KNOWLEDGE_UPLOAD_IDLE_MS) {
                await runAfterOnShard(ctx.scheduler, KNOWLEDGE_UPLOAD_IDLE_MS, internal.knowledge.uploads.reapKnowledgeUpload, args, args.userId);

                return null;
            }
        }

        await ctx.runMutation(internal.knowledge.uploads.discardUnclaimedUpload, { uploadId: args.uploadId, userId: args.userId });

        return null;
    });

/** Reservations one backstop pass discards. */
const STALE_RESERVATION_BATCH = 100;

/** Housekeeping backstop: discards the uploads whose reap was lost, so their reservations stop counting and their bytes go. */
export const sweepKnowledgeUploadReservations = internalMutation
    .input({})
    .output(v.object({ discarded: v.number() }))
    .mutation(async ({ ctx }) => {
        const stale = await ctx.db
            .query("knowledgeUploadReservations")
            .withIndex("by_createdAt", (q) => q.lt("createdAt", ctx.now - STALE_KNOWLEDGE_RESERVATION_MS))
            .take(STALE_RESERVATION_BATCH);

        for (const reservation of stale) {
            await dropUpload(ctx, reservation.userId, reservation.uploadId);
        }

        return { discarded: stale.length };
    });

/**
 * Why the stored object cannot be a knowledge document, or `undefined` when it
 * can. Answers on the object's own metadata and leading bytes, never on what
 * the caller says about it; a storage failure throws, so it refuses nothing.
 */
const uploadRefusal = async (
    ctx: Pick<ActionCtx, "storage">,
    key: string,
    metadata: NonNullable<Awaited<ReturnType<ActionCtx["storage"]["head"]>>>,
    maxBytes: number,
): Promise<LunoraError | undefined> => {
    const contentType = normalizeContentType(metadata.httpMetadata?.contentType ?? "");

    if (!stagedPurposeIs(metadata.customMetadata, "knowledge") || !KNOWLEDGE_TYPES.has(contentType)) {
        return new LunoraError("BAD_REQUEST", "This file type cannot be added to your knowledge base.", { data: { code: CHAT_UPLOAD_UNSUPPORTED_TYPE } });
    }

    if (metadata.size === 0) {
        return new LunoraError("BAD_REQUEST", "The file is empty.");
    }

    if (metadata.size > maxBytes) {
        return tooLarge(maxBytes);
    }

    const head = await readRange(ctx, key, 0, Math.min(SNIFF_BYTES, metadata.size), metadata.etag);

    return contentMatchesType(head, contentType)
        ? undefined
        : new LunoraError("BAD_REQUEST", "The file's contents do not match its type.", { data: { code: CHAT_UPLOAD_CONTENT_MISMATCH } });
};

/** Drop a refused upload, unless a row names it by now. The refusal is what the caller hears, whatever this does. */
const discard = async (ctx: Pick<ActionCtx, "runMutation">, userId: string, uploadId: string): Promise<void> => {
    await ctx.runMutation(internal.knowledge.uploads.discardUnclaimedUpload, { uploadId, userId }).catch((error: unknown) => {
        storageLogger.warn(`Failed to discard knowledge upload ${uploadId}; its reap deletes it`, error);
    });
};

export interface UploadedDocumentInput {
    collectionId?: Id<"knowledgeCollections">;
    filename: string;
    relativePath?: string;
    uploadId: string;
}

/**
 * Turn `userId`'s `knowledge` upload into a knowledge file, queued for
 * ingestion. The key is rebuilt from `userId`, so another user's upload, or an
 * upload of another purpose, answers like a missing one. A refused upload, or
 * one whose row could not be written, is deleted. The row is flagged when the request's sign-in is not the owner's own
 * (`addedByOthers`). A guest and a name `addDocuments` would refuse are turned away before the upload is looked at.
 */
export const finalizeUploadedDocument = async (
    ctx: Pick<ActionCtx, "auth" | "runMutation" | "runQuery" | "storage">,
    { tier, userId }: { tier: KnowledgeTier; userId: string },
    { collectionId, filename, relativePath, uploadId }: UploadedDocumentInput,
): Promise<Id<"knowledgeFiles">> => {
    // The identity does not carry `isAnonymous`; the user row does.
    const { isAnonymous } = await ctx.runQuery(internal.auth.functions.getUserAuthFlagsQuery, { userId });

    if (isAnonymous) {
        throw new LunoraError("FORBIDDEN", KNOWLEDGE_UPLOAD_GUEST_MESSAGE);
    }

    if (!isUploadId(uploadId)) {
        throw expired();
    }

    const name = requireDocumentName(filename);
    const storageKey = stagingKeyFor(userId, uploadId, "knowledge");
    const { fileId, reserved } = await ctx.runQuery(internal.knowledge.uploads.findUploadedDocument, { storageKey, uploadId, userId });

    if (fileId) {
        return fileId;
    }

    if (!reserved) {
        throw expired();
    }

    const metadata = await ctx.storage.head(storageKey);

    if (!metadata) {
        throw expired();
    }

    // The cap the create admitted, never the flag as it is now.
    const refusal = await uploadRefusal(ctx, storageKey, metadata, reserved.jobs ? MAX_KNOWLEDGE_JOB_UPLOAD_BYTES : MAX_FILE_SIZE);

    if (refusal) {
        await discard(ctx, userId, uploadId);

        throw refusal;
    }

    // Who finalizes adds the file: from a sign-in not the owner's own, it is not their words. Never throws (`signInMarks`).
    const othersAdded = await addedByOthers(ctx, userId);

    try {
        return await ctx.runMutation(internal.knowledge.uploads.insertUploadedDocument, {
            collectionId,
            mimeType: normalizeContentType(metadata.httpMetadata?.contentType ?? ""),
            name,
            ...(othersAdded && { othersAdded: true }),
            relativePath: normalizeRelativePath(relativePath),
            size: metadata.size,
            storageKey,
            tier,
            uploadId,
            userId,
        });
    } catch (error) {
        await discard(ctx, userId, uploadId);

        throw error;
    }
};

export const finalizeKnowledgeUpload = authAction
    // The budget `addFile` draws on: this adds one file the same way, and ingests it. The upload itself was charged to `uploads/create`.
    .use(rateLimit("knowledge/add"))
    .input({
        collectionId: v.optional(v.id("knowledgeCollections")),
        filename: v.string().max(MAX_LENGTH.short),
        /** Where the file sat in an uploaded folder (`webkitRelativePath`). */
        relativePath: v.optional(v.string().max(MAX_LENGTH.key)),
        uploadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.id("knowledgeFiles"))
    .action(async ({ args, ctx }) => {
        const knowledgeFileId = await finalizeUploadedDocument(ctx, { tier: knowledgeTierOf(ctx.user), userId: ctx.user.userId }, args);

        ctx.log.event("knowledge.finalize_upload", { collectionAttached: args.collectionId !== undefined });

        return knowledgeFileId;
    });
