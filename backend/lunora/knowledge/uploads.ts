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
 * No hash is taken: knowledge rows are not deduplicated.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { normalizeContentType } from "../lib/chat-upload";
import { CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_UNSUPPORTED_TYPE } from "../lib/chat-upload-codes";
import { isUploadId, KNOWLEDGE_UPLOAD_GUEST_MESSAGE, stagedPurposeIs, stagingKeyFor, uploadStatePrefixFor } from "../lib/chat-upload-staging";
import { contentMatchesType, SNIFF_BYTES } from "../lib/content-sniff";
import { authAction, rateLimit } from "../lib/crpc";
import { storageLogger } from "../lib/logger";
import { expired, readRange, tooLarge } from "../lib/staged-copy";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";
import { MAX_LENGTH } from "../lib/validators";
import { KNOWLEDGE_DOCUMENT_MIME_TYPES, MAX_FILE_SIZE } from "../vault/lib/file-constants";
import { addedByOthers, insertStoredDocument } from "./documents";
import { normalizeRelativePath, requireDocumentName, requireOwnCollectionId } from "./documents-shared";
import type { KnowledgeTier } from "./quota";
import { assertKnowledgeQuota, knowledgeTierOf } from "./quota";

const KNOWLEDGE_TYPES: ReadonlySet<string> = new Set(KNOWLEDGE_DOCUMENT_MIME_TYPES);

/** The row that names `storageKey`, of this user's. At most one: only {@link insertUploadedDocument} makes them, and it looks first. */
const rowNaming = async (ctx: Pick<QueryCtx, "db">, userId: string, storageKey: string) =>
    await ctx.db
        .query("knowledgeFiles")
        .withIndex("by_userId_storageKey", (q) => q.eq("userId", userId).eq("storageKey", storageKey))
        .first();

/** The id of the file an upload was already finalized into, or `null`. */
export const findUploadedDocument = internalQuery
    .input({ storageKey: v.string(), userId: v.string() })
    .output(v.union(v.id("knowledgeFiles"), v.null()))
    .query(async ({ args, ctx }) => {
        const row = await rowNaming(ctx, args.userId, args.storageKey);

        return row?._id ?? null;
    });

/**
 * Inserts the row of a checked upload. An upload already finalized answers its
 * row's id before anything else is checked, so a retry is not refused by the
 * quota its own file now counts against.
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
        userId: v.string(),
    })
    .output(v.id("knowledgeFiles"))
    .mutation(async ({ args, ctx }) => {
        const { collectionId, othersAdded, tier, userId, ...document } = args;
        const existing = await rowNaming(ctx, userId, document.storageKey);

        if (existing) {
            return existing._id;
        }

        await requireOwnCollectionId(ctx.db, collectionId, userId);
        await assertKnowledgeQuota(ctx, userId, tier, { bytes: document.size, files: 1 });

        return await insertStoredDocument(ctx, { collectionId, othersAdded, userId }, document);
    });

/**
 * Deletes an upload no row names: a refused finalize, and the job the upload
 * route schedules a day after each create. Its upload state goes too, so an
 * upload still unfinished cannot complete afterwards into an object nothing
 * would ever delete. A claimed upload is left alone.
 *
 * It looks for the row on this shard only, which relies on no `knowledge`
 * upload ever coming from a guest: a guest merge moves a row to the new
 * account's shard and leaves the guest's id in its `storageKey`.
 */
export const discardUnclaimedUpload = internalMutation
    .input({ uploadId: v.string(), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const storageKey = stagingKeyFor(args.userId, args.uploadId, "knowledge");

        if (!(await rowNaming(ctx, args.userId, storageKey))) {
            // `@lunora/storage` keeps an upload's state at `<statePrefix><id>.json` (`upload-route.test.ts` pins it).
            await scheduleObjectDeletion(ctx, [storageKey, `${uploadStatePrefixFor(args.userId)}${args.uploadId}.json`]);
        }

        return null;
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
): Promise<LunoraError | undefined> => {
    const contentType = normalizeContentType(metadata.httpMetadata?.contentType ?? "");

    if (!stagedPurposeIs(metadata.customMetadata, "knowledge") || !KNOWLEDGE_TYPES.has(contentType)) {
        return new LunoraError("BAD_REQUEST", "This file type cannot be added to your knowledge base.", { data: { code: CHAT_UPLOAD_UNSUPPORTED_TYPE } });
    }

    if (metadata.size === 0) {
        return new LunoraError("BAD_REQUEST", "The file is empty.");
    }

    if (metadata.size > MAX_FILE_SIZE) {
        return tooLarge(MAX_FILE_SIZE);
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
    const finalized = await ctx.runQuery(internal.knowledge.uploads.findUploadedDocument, { storageKey, userId });

    if (finalized) {
        return finalized;
    }

    const metadata = await ctx.storage.head(storageKey);

    if (!metadata) {
        throw expired();
    }

    const refusal = await uploadRefusal(ctx, storageKey, metadata);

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
