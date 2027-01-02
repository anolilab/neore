/**
 * File operations for chat attachments.
 * Migrated from `@neore/backend-agent` component.
 *
 * NOTE: Table renamed from 'files' to 'chatFiles' to avoid conflict with vault/files table.
 */
import type { InferArgs } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx as MutationContext, type QueryCtx } from "../_generated/server";
import { internal } from "../_generated/internal";
import { claimFence, releaseClaim } from "../lib/claim-once";
import { inBatches, rowsByIds } from "../lib/id-batches";
import { isThreadLocked } from "../lib/thread-lock";
import { FILE_ATTACH_SCOPE, FILE_ATTACH_TTL_MS } from "./file-attach-claim";
import { scheduleFileReleases } from "./file-release";
import { checkThreadAccessBatchHandler } from "./threads";
import { isLockedWithoutProof } from "./thread-passcode";
import { paginatedDocsOf } from "../lib/output-validators";
import { abandonedMarkerOf, documentJobIdOf, hasLiveDocumentJob } from "../lib/document-job-id";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { extractedPrefixFor, extractedTextKeyFor, extractedTextOwner } from "../lib/extracted-text";
import { isDocumentMimeType } from "../lib/document-limits";
import { vExtractionReason } from "../lib/extraction-reason-validator";
import { MAX_LENGTH, paginationOptionsValidator } from "../lib/validators";
import { withoutUndefined } from "../lib/patch";
import { systemDb } from "../lib/rls/scope";
import { isUniqueChatFileKey, isUniqueChatFileKeyFor } from "../lib/chat-file-key";
import { deleteStoredObjects } from "./client/object-deletes";
import { ownedStorageKeys } from "../lib/storage-ownership";
/**
 * `.input()` takes the field RECORD, and `InferArgs` reads that same record, so
 * the validator and the handler's arg type cannot drift.
 */
const addFileFields = {
    filename: v.optional(v.string()),
    hash: v.string(),
    mediaType: v.string(),
    storageId: v.string(),
    /** The user storing the bytes; gets an access grant (`chatFileAccess`). */
    userId: v.optional(v.string()),
};

/** Rows read for one hash and name: the live row, and the rows a delete marked before a store wrote its own. */
const HASH_ROWS_LIMIT = 50;

/**
 * The `chatFiles` row for these bytes under this name (`.global()`, D1). With
 * no `filename`, the row stored without one. A row a delete has marked
 * (`discardingAt`) is not handed out: it is going.
 */
const findChatFile = async (context: Pick<MutationContext, "db">, hash: string, filename: string | undefined) => {
    // The name is part of the read: the rows of other names would fill the page and hide the one stored without a name.
    const { page } = await context.db.chatFiles.findMany({
        limit: HASH_ROWS_LIMIT,
        where: filename ? { filename, hash } : { filename: { isNull: true }, hash },
    });

    return page.find((row) => row.filename === filename && row.discardingAt === undefined) ?? null;
};

/**
 * Hand an existing row out again: stamps `reusedAt` (a save rollback of the store that created it then keeps it), conditional on
 * no delete having marked it (`discardingAt`). `false` when one did: the caller stores its own row.
 */
const claimForReuse = async (context: MutationContext, fileId: Id<"chatFiles">, now: number): Promise<boolean> => {
    const { applied } = await context.db.patchIf("chatFiles", fileId, { patch: { lastTouchedAt: now, reusedAt: now }, where: { discardingAt: null } });

    return applied;
};

/**
 * How long a store has to write its row after its upload began (`useExistingFile` records the key as an upload under way). A
 * record still there past this is taken as a store that died, and the sweep deletes its object (`retryObjectDeletes`).
 */
export const STORE_INTENT_MS = 6 * 60 * 60 * 1000;

/** How long a delete under way has before the sweep takes it up again (`retryObjectDeletes`): a delete that failed or never returned. */
export const OBJECT_DELETE_RETRY_MS = 10 * 60 * 1000;

/** A record a store has claimed (`claimStoreIntent`): the sweep's `deleteAfter` range never reaches it. */
const CLAIMED_INTENT = Number.MAX_SAFE_INTEGER;

/**
 * Whether a row that is not being deleted names storage object `storageId`, read from the primary by the key itself
 * (`chatFiles.by_storageId`), never through a page of the bytes' hash: identical bytes stored under many names have many rows, and
 * a capped page of them can miss the one naming the key. Only an old content-addressed key (`agent-files/<sha256>`, see
 * `lib/chat-file-key.ts`) can be named by several rows, so only such a key is looked up. No new row names an old key, so once
 * none does, none will.
 */
const isStorageKeyNamed = async (context: Pick<QueryCtx, "db">, storageId: string): Promise<boolean> =>
    (await context.db.chatFiles.findFirst({ consistency: "primary", where: { discardingAt: { isNull: true }, storageId } })) !== null;

/** The record of `storageId` as an object to delete (`chatFileObjectDeletes`), read from the primary. */
const objectDeleteFor = async (context: Pick<QueryCtx, "db">, storageId: string) =>
    await context.db.chatFileObjectDeletes.findFirst({ consistency: "primary", where: { storageId } });

/**
 * Take the upload record of `storageId` for the row about to name it: one conditional write, so the sweep (which claims a due
 * record the same way) and this store cannot both have it. `false` when the record is gone, due or claimed: the sweep is (or
 * will be) deleting the object, so no row may name it.
 */
const claimStoreIntent = async (
    context: MutationContext,
    intent: { _id: Id<"chatFileObjectDeletes">; deleteAfter: number; kind: "delete" | "store" },
): Promise<boolean> => {
    if (intent.kind !== "store" || intent.deleteAfter <= context.now) {
        return false;
    }

    const { applied } = await context.db.patchIf("chatFileObjectDeletes", intent._id, {
        patch: { deleteAfter: CLAIMED_INTENT },
        where: { deleteAfter: intent.deleteAfter, kind: "store" },
    });

    return applied;
};

/**
 * Give back an upload record {@link claimStoreIntent} took, when the row that was to name its key was not written: the claim is a
 * `.global()` write that stays whatever the mutation does next, and a claimed record is one the sweep never takes, so the object
 * would be kept with nothing to delete it. The record gets its due time back, and the sweep deletes the object once it passes.
 * A failed insert that landed after all leaves a row naming the key: then the record is done instead, and the object is kept.
 */
const releaseStoreIntent = async (
    context: MutationContext,
    intent: { _id: Id<"chatFileObjectDeletes">; deleteAfter: number },
    storageId: string,
): Promise<void> => {
    try {
        if ((await context.db.chatFiles.findFirst({ consistency: "primary", where: { storageId } })) === null) {
            await context.db.patchIf("chatFileObjectDeletes", intent._id, {
                patch: { deleteAfter: intent.deleteAfter },
                where: { deleteAfter: CLAIMED_INTENT, kind: "store" },
            });
        } else {
            await context.db.delete("chatFileObjectDeletes", intent._id);
        }
    } catch (error) {
        console.error(`Failed to give back the upload record of ${storageId}; the object stays until it is deleted by hand:`, error);
    }
};

/** Record that `userId` may attach `fileId`. Idempotent. */
export const grantFileAccess = async (context: MutationContext, fileId: Id<"chatFiles">, userId: string | undefined): Promise<void> => {
    if (!userId) {
        return;
    }

    const existing = await context.db.chatFileAccess.findFirst({ where: { fileId, userId } });

    if (!existing) {
        await context.db.insert("chatFileAccess", { createdAt: Date.now(), fileId, userId });
    }
};

/**
 * Grant a thread's owner access to media stored for it (`storeFile({ threadId })`).
 * A `threadId` that names no thread (a workflow run passes `"workflow"`) grants
 * nothing.
 */
export const grantThreadOwnerAccess = internalMutation
    .input({ fileId: v.id("chatFiles"), threadId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // A malformed id reads as no thread, as `"workflow"` does; the catch only keeps a failed read from failing the grant.
        const thread: { userId?: string } | null = await ctx.db.get("threads", args.threadId as Id<"threads">).catch(() => null);

        await grantFileAccess(ctx, args.fileId, thread?.userId);

        return null;
    });

export const addFile = internalMutation
    .input(addFileFields)
    .output(
        v.object({
            /** This call inserted the row; `false` when a racing store for the same bytes got there first. */
            created: v.boolean(),
            /**
             * This store's own upload, no longer needed because a racing store's row was reused: its delete is recorded, and the
             * caller runs it (`deleteStoredObjects`). `null` when the upload is the row's.
             */
            discardedUpload: v.union(v.id("chatFileObjectDeletes"), v.null()),
            fileId: v.id("chatFiles"), // RENAMED: files -> chatFiles
            storageId: v.string(),
        }),
    )
    .mutation(async ({ args, ctx }) => await addFileHandler(ctx, args));

/**
 * The export's view of a file (`chatFileMetadata`), written only if it is missing. The file row and this row are two writes, so a store
 * whose second write did not land leaves a file the export cannot see; the next store of the same bytes finds the row and completes this.
 */
export const ensureChatFileMetadata = async (
    context: MutationContext,
    file: { _creationTime: number; _id: Id<"chatFiles">; filename?: string; hash: string; mediaType: string },
): Promise<number> => {
    // Primary: a lagging replica that misses the row writes a second one (the export lists a file once, but the row is waste).
    const { page } = await context.db.chatFileMetadata.findMany({ consistency: "primary", where: { fileId: file._id } });

    if (page.length > 0) {
        // The bytes of the row read, so a caller that meters its reads counts them too.
        return new TextEncoder().encode(JSON.stringify(page)).byteLength;
    }

    // The file's own creation time, not the repair's: the export dates a file by it.
    await context.db.insert("chatFileMetadata", {
        createdAt: file._creationTime,
        fileId: file._id,
        filename: file.filename,
        hash: file.hash,
        mediaType: file.mediaType,
    });

    return 0;
};

export async function addFileHandler(context: MutationContext, args: InferArgs<typeof addFileFields>) {
    // A per-upload key must come with the record `useExistingFile` wrote before the upload: the record is what deletes the object
    // when the store dies, so a row may name the key only once it took that record.
    const unique = isUniqueChatFileKey(args.storageId);
    const intent = unique ? await objectDeleteFor(context, args.storageId) : null;

    if (unique && (intent === null || intent.kind !== "store" || intent.deleteAfter === CLAIMED_INTENT)) {
        throw new LunoraError("CONFLICT", "The upload's record is gone; store the file again.");
    }

    // Use compound index when filename is provided, otherwise use hash index
    const existingFile = await findChatFile(context, args.hash, args.filename);

    // A store that raced another for the same bytes: the row is shared, and only the messages that save it count
    // it (`changeRefcount`), as for a new row and for `useExistingFile`. Counting it here too kept it forever.
    // A row a delete marked first is not reused: this store writes its own.
    if (existingFile && (await claimForReuse(context, existingFile._id, Date.now()))) {
        await ensureChatFileMetadata(context, existingFile);
        await grantFileAccess(context, existingFile._id, args.userId);

        // This store's own upload is not needed: its record becomes a delete due now, which the caller runs.
        const discard =
            intent === null
                ? null
                : await context.db.patchIf("chatFileObjectDeletes", intent._id, {
                      patch: { deleteAfter: context.now + OBJECT_DELETE_RETRY_MS, kind: "delete" },
                      where: { deleteAfter: intent.deleteAfter, kind: "store" },
                  });
        const discarded = discard?.applied === true;

        return {
            created: false,
            discardedUpload: discarded && intent ? intent._id : null,
            fileId: existingFile._id,
            storageId: existingFile.storageId,
        };
    }

    if (intent !== null && !(await claimStoreIntent(context, intent))) {
        throw new LunoraError("CONFLICT", "The upload took too long; store the file again.");
    }

    let insertedId: string;

    try {
        insertedId = await context.db.insert("chatFiles", {
            extractionPendingAt: Date.now(),
            extractionStatus: "pending",
            filename: args.filename,
            hash: args.hash,
            lastTouchedAt: Date.now(),
            mediaType: args.mediaType,
            // We start out with it unused - when it's saved in a message we increment.
            refcount: 0,
            storageId: args.storageId,
        });
    } catch (error) {
        if (intent !== null) {
            await releaseStoreIntent(context, intent, args.storageId);
        }

        throw error;
    }

    const fileId = insertedId as Id<"chatFiles">;

    // The export's view of the file, written with it (`chatFileMetadata`): the export reads this, not the row that holds the text.
    await context.db.insert("chatFileMetadata", {
        createdAt: Date.now(),
        fileId,
        filename: args.filename,
        hash: args.hash,
        mediaType: args.mediaType,
    });

    await grantFileAccess(context, fileId, args.userId);

    // The row names the key now: its upload record is done (one whose delete failed stays claimed, which the sweep never takes).
    if (intent !== null) {
        await context.db.delete("chatFileObjectDeletes", intent._id);
    }

    return {
        created: true,
        discardedUpload: null,
        fileId,
        storageId: args.storageId,
    };
}

/**
 * Messages scanned per thread when a file is attached through the thread
 * rather than an own grant. A file older than this in a long thread must be
 * re-uploaded; the uploader's own grant never expires.
 */
const THREAD_FILE_SCAN_LIMIT = 1000;

/** True when `threadId` holds `fileId` by a message write (`chatFileThreads`): one point lookup. */
const chatHoldsFile = async (context: Pick<QueryCtx, "db">, threadId: Id<"threads">, fileId: Id<"chatFiles">): Promise<boolean> =>
    (await context.db
        .query("chatFileThreads")
        .withIndex("by_fileId_threadId", (q) => q.eq("fileId", fileId).eq("threadId", threadId))
        .first()) !== null;

/** Messages read per page by the unindexed-chat scan. */
export const SCAN_PAGE = 100;

/**
 * True when `threadId` has a message carrying `fileId`. The fallback for a chat whose links are not indexed
 * yet (`filesIndexedAt` unset): exact, it reads pages until the file is found or the chat ends. Past RLS on
 * purpose: a decision that is never returned, and the caller's own locked chat.
 */
const threadHoldsFileByScan = async (context: Pick<QueryCtx, "db">, threadId: Id<"threads">, fileId: Id<"chatFiles">): Promise<boolean> => {
    const db = systemDb(context);
    let cursor: string | null = null;

    for (;;) {
        const page = await db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
            .paginate({ cursor, numItems: SCAN_PAGE });

        if (page.page.some((message) => message.fileIds?.includes(fileId))) {
            return true;
        }

        if (page.isDone) {
            return false;
        }

        cursor = page.continueCursor;
    }
};

/**
 * True when `fileId` is GATED for this request: it sits on a locked chat of
 * `userId` that the request does not open. A file in a locked chat is that
 * chat's content, so a grant alone must not carry it into any other chat (a new
 * one, an unlocked one) nor out through a reader that returns its bytes, text or
 * URL. The request opens a locked chat only by naming it (`threadId`) WITH that
 * chat's valid proof. The caller's own passcode rows name their locked chats
 * (shard-local, owner-scoped); the chats a file sits in are the `chatFileThreads`
 * links the message writers record (`changeMessageFiles`).
 *
 * A chat whose links are not indexed yet (`filesIndexedAt` unset, `agent/file-link-backfill.ts`)
 * is checked by its messages, so an attachment written before the links existed stays gated.
 *
 * Cost: one indexed read when the user has no locked chat; otherwise one
 * passcode-indexed read plus one point lookup per locked chat. An indexed chat
 * reads no message; an unindexed one reads its messages until the file is found.
 */
export const fileGatedByLockedChat = async (
    context: Pick<QueryCtx, "db">,
    { fileId, threadId, unlockProof, userId }: { fileId: Id<"chatFiles">; threadId?: Id<"threads">; unlockProof: string | undefined; userId: string },
): Promise<boolean> => {
    const passcodes = await context.db
        .query("threadPasscodes")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .collect();

    // The common case: no locked chat, so the reactive read set is this one index range.
    if (passcodes.length === 0) {
        return false;
    }

    for (const { filesIndexedAt, threadId: lockedId } of passcodes) {
        // The chat the request names is opened by its own valid proof; any other locked chat is not.
        if (lockedId === threadId && !(await isLockedWithoutProof(context, lockedId, unlockProof))) {
            continue;
        }

        const thread = await context.db.get("threads", lockedId);

        if (!thread || !isThreadLocked(thread)) {
            continue;
        }

        if (await chatHoldsFile(context, lockedId, fileId)) {
            return true;
        }

        if (filesIndexedAt === undefined && (await threadHoldsFileByScan(context, lockedId, fileId))) {
            return true;
        }
    }

    return false;
};

/**
 * The `fileIds` that are gated for `userId` (`fileGatedByLockedChat`), checked on the shard it runs on.
 *
 * Run on the CALLER's shard, never only the thread owner's. A collaborator's own locked chat has its passcode rows and
 * file links on the collaborator's shard, so the owner's shard cannot see that the file is gated: a file from the
 * collaborator's locked chat would attach to the owner's shared chat with no passcode. `/chat/start` and `/chat/edit`
 * call this on the caller's shard before they switch to the thread's shard.
 */
export const gatedFileIdsOnCallerShard = async (
    context: Pick<QueryCtx, "db">,
    { fileIds, threadId, unlockProof, userId }: { fileIds: Id<"chatFiles">[]; threadId?: Id<"threads">; unlockProof: string | undefined; userId: string },
): Promise<Id<"chatFiles">[]> => {
    const gated: Id<"chatFiles">[] = [];

    // A repeated id is checked once: each check reads the caller's locked chats again.
    const distinctFileIds = [...new Set(fileIds)];

    for (const fileId of distinctFileIds) {
        if (await fileGatedByLockedChat(context, { fileId, threadId, unlockProof, userId })) {
            gated.push(fileId);
        }
    }

    return gated;
};

/**
 * Checks the attach's files on the caller's shard AND takes its in-flight claim (`agent/file-attach-claim.ts`), in one
 * transaction: the lock cannot commit between the check and the claim. Returns the gated ids (no claim taken when any is
 * gated) and, when the files may attach, the claim's `claimedAt`, which `endFileAttach` releases.
 */
export const beginFileAttach = internalMutation
    .input({
        fileIds: v.array(v.id("chatFiles")),
        requestId: v.string().max(MAX_LENGTH.id),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string(),
    })
    .output(v.object({ claimedAt: v.optional(v.number()), gated: v.array(v.id("chatFiles")) }))
    .mutation(async ({ args, ctx }) => {
        const gated = await gatedFileIdsOnCallerShard(ctx, { ...args, unlockProof: args.unlockProof });

        if (gated.length > 0 || args.fileIds.length === 0) {
            return { gated };
        }

        const claimedAt = await claimFence(ctx, FILE_ATTACH_SCOPE, `${args.userId}:${args.requestId}`, {
            ttlMs: FILE_ATTACH_TTL_MS,
            userId: args.userId,
        });

        // A request id is unique per attach, so a held key is not expected. Throwing refuses the attach (fail closed).
        if (claimedAt === null) {
            throw new LunoraError("CONFLICT", "The file attach is already in progress.");
        }

        return { claimedAt, gated };
    });

/** Releases the claim `beginFileAttach` took, once the attach's message is saved. A claim that is no longer the caller's is left alone. */
export const endFileAttach = internalMutation
    .input({ claimedAt: v.number(), requestId: v.string().max(MAX_LENGTH.id), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await releaseClaim(ctx, FILE_ATTACH_SCOPE, `${args.userId}:${args.requestId}`, args.claimedAt);

        return null;
    });

/** The file `args.userId` may read (see {@link getFileForUser}); `null` otherwise. */
export const fileForUser = async (
    ctx: QueryCtx,
    args: { fileId: Id<"chatFiles">; threadId?: Id<"threads">; unlockProof: string | undefined; userId: string },
) => {
    const row = await ctx.db.chatFiles.findFirst({ where: { _id: args.fileId } });
    const file = row
        ? {
              _id: row._id,
              extractedChars: row.extractedChars,
              extractedText: row.extractedText,
              extractedTextKey: row.extractedTextKey,
              extractionJobId: row.extractionJobId,
              extractionReason: row.extractionReason,
              extractionStatus: row.extractionStatus,
              filename: row.filename,
              hash: row.hash,
              mediaType: row.mediaType,
              storageId: row.storageId,
          }
        : null;

    if (!file) {
        return null;
    }

    // A file read in a locked thread is that thread's content: refused before
    // the grant shortcut below, which would otherwise return it.
    if (args.threadId && (await isLockedWithoutProof(ctx, args.threadId, args.unlockProof))) {
        return null;
    }

    const grant = await ctx.db.chatFileAccess.findFirst({ where: { fileId: args.fileId, userId: args.userId } });

    if (grant) {
        // The grant proves the caller stored the bytes, not that they may read them here: a file
        // in another locked chat of theirs is that chat's content, whatever chat it is attached to.
        if (await fileGatedByLockedChat(ctx, { fileId: args.fileId, threadId: args.threadId, unlockProof: args.unlockProof, userId: args.userId })) {
            return null;
        }

        return file;
    }

    if (!args.threadId) {
        return null;
    }

    const access = await checkThreadAccessBatchHandler(ctx, {
        requiredPermission: "read",
        threadId: args.threadId,
        unlockProof: args.unlockProof,
        userId: args.userId,
    });

    if (!access.hasAccess) {
        return null;
    }

    const messages = await ctx.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", args.threadId!))
        .order("desc")
        .take(THREAD_FILE_SCAN_LIMIT);

    return messages.some((message) => message.fileIds?.includes(args.fileId)) ? file : null;
};

/**
 * The file, if `userId` may attach it: they stored the bytes themselves
 * (a `chatFileAccess` grant), or it is already attached to a message in
 * `threadId` and they can read that thread. `null` otherwise — the same
 * answer as a file that does not exist.
 *
 * This replaced a PUBLIC `get` query that returned any file row, extracted
 * text included, to anyone holding its id, and a `/chat/start` that attached
 * whatever ids the request named.
 */
export const getFileForUser = internalQuery
    .input({
        fileId: v.id("chatFiles"),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string(),
    })
    // Spelled inline: codegen cannot read `docOf(...)` (a call), and the
    // generated reference then types the result `unknown`.
    .output(
        v.union(
            v.object({
                _id: v.id("chatFiles"),
                extractedChars: v.optional(v.number()),
                extractedText: v.optional(v.string()),
                extractedTextKey: v.optional(v.string()),
                extractionJobId: v.optional(v.string()),
                extractionReason: v.optional(vExtractionReason),
                extractionStatus: v.optional(
                    v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed"), v.literal("unsupported")),
                ),
                filename: v.optional(v.string()),
                hash: v.string(),
                mediaType: v.string(),
                storageId: v.string(),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => await fileForUser(ctx, { ...args, unlockProof: args.unlockProof }));

/**
 * The attached document `userId` may read through the chat `threadId` the run is in: the file must be on THAT chat (a link written by a
 * message write, else a message of it naming the file), and the caller must pass {@link getFileForUser}'s checks too (their own grant,
 * or read access to the chat, and no other locked chat). `null` for anything else, and for a file with no extracted text. The
 * `readDocument` tool's one read, so a model that names an id it was never shown reads nothing.
 */
export const getThreadDocument = internalQuery
    .input({ fileId: v.id("chatFiles"), threadId: v.id("threads"), userId: v.string() })
    .output(
        v.union(
            v.object({
                _id: v.id("chatFiles"),
                extractedChars: v.optional(v.number()),
                extractedText: v.optional(v.string()),
                extractedTextKey: v.optional(v.string()),
                filename: v.optional(v.string()),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const onThread =
            (await chatHoldsFile(ctx, args.threadId, args.fileId)) ||
            (await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", args.threadId))
                .order("desc")
                .take(THREAD_FILE_SCAN_LIMIT)
                .then((messages) => messages.some((message) => message.fileIds?.includes(args.fileId))));

        if (!onThread) {
            return null;
        }

        const file = await fileForUser(ctx, { ...args, unlockProof: undefined });

        if (!file || (file.extractedText === undefined && file.extractedTextKey === undefined)) {
            return null;
        }

        return {
            _id: file._id,
            extractedChars: file.extractedChars,
            extractedText: file.extractedText,
            extractedTextKey: file.extractedTextKey,
            filename: file.filename,
        };
    });

/** Files of the chat read, newest first, to find one with text: the turn's own attachment is among the latest. */
const DOCUMENT_PROBE_LIMIT = 50;

/**
 * Whether `readDocument` may be offered for the chat: it is not locked (a run holds no unlock proof, and the tool's reads refuse a locked
 * chat's file without one) and it holds a document with extracted text. Reads the chat's newest file links (a chat whose links are not indexed
 * yet falls back to its latest messages) and stops at the first file with text, at most {@link DOCUMENT_PROBE_LIMIT} files.
 */
export const threadHasDocumentText = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const thread = await systemDb(ctx).get("threads", args.threadId);

        if (!thread || isThreadLocked(thread)) {
            return false;
        }

        const links = await ctx.db
            .query("chatFileThreads")
            .withIndex("by_threadId", (q) => q.eq("threadId", args.threadId))
            .order("desc")
            .take(DOCUMENT_PROBE_LIMIT);
        let fileIds: Id<"chatFiles">[] = links.map((link) => link.fileId);

        if (fileIds.length === 0) {
            const messages = await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", args.threadId))
                .order("desc")
                .take(100);

            fileIds = [...new Set(messages.flatMap((message) => message.fileIds ?? []))].slice(0, DOCUMENT_PROBE_LIMIT);
        }

        for (const fileId of fileIds) {
            const row = await ctx.db.chatFiles.findFirst({ where: { _id: fileId } });

            if (row && (row.extractedText !== undefined || row.extractedTextKey !== undefined)) {
                return true;
            }
        }

        return false;
    });

/**
 * `fileId → storage key` for a batch of files (`agent/stored-media.ts`), read in one `.global()` statement per
 * 90 unique ids. Missing files are omitted; a row marked for discard or with any status is still returned.
 */
export const getStorageKeys = internalQuery
    .input({ fileIds: v.array(v.id("chatFiles")) })
    .output(v.record(v.string(), v.string()))
    .query(async ({ args, ctx }) => {
        const fileIds = [...new Set(args.fileIds)];

        if (fileIds.length === 0) {
            return {};
        }

        const pages = await Promise.all(
            inBatches(fileIds).map(async (batch) => await ctx.db.chatFiles.findMany({ limit: batch.length, where: { _id: { in: batch } } })),
        );
        const storageIds = new Map(pages.flatMap(({ page }) => page.map((file) => [file._id as string, file.storageId] as const)));
        const entries: [string, string][] = [];

        for (const fileId of fileIds) {
            const storageId = storageIds.get(fileId);

            if (storageId !== undefined) {
                entries.push([fileId, storageId]);
            }
        }

        return Object.fromEntries(entries);
    });

/**
 * The subset of `keys` that `userId` owns (`lib/storage-ownership.ts`): what a
 * tool result in their message may have signed (`agent/stored-media.ts`).
 */
export const getOwnedStorageKeys = internalQuery
    .input({ keys: v.array(v.string()), userId: v.string() })
    .output(v.array(v.string()))
    .query(async ({ args, ctx }) => [...(await ownedStorageKeys(ctx.db, args.userId, args.keys))]);

export const useExistingFile = internalMutation
    .input({
        filename: v.optional(v.string()),
        hash: v.string(),
        /**
         * The per-upload key (`lib/chat-file-key.ts#newChatFileKey`) the caller uploads to when no row is found. It is recorded as
         * an upload under way (`chatFileObjectDeletes`, due after {@link STORE_INTENT_MS}) before the upload starts, so a store that
         * dies before its row leaves a record the sweep deletes the object by.
         */
        uploadKey: v.optional(v.string().max(MAX_LENGTH.short)),
        /** Proved possession of the bytes (it just hashed them): grant access. */
        userId: v.optional(v.string()),
    })
    .output(
        v.union(
            v.null(),
            v.object({
                fileId: v.id("chatFiles"), // RENAMED: files -> chatFiles
                storageId: v.string(),
            }),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        if (args.uploadKey !== undefined && !isUniqueChatFileKeyFor(args.uploadKey, args.hash)) {
            throw new LunoraError("BAD_REQUEST", "An upload key names its own bytes and one upload.");
        }

        // Use compound index when filename is provided, otherwise use hash index
        const file = await findChatFile(ctx, args.hash, args.filename);

        // None, or one a delete marked meanwhile (it is going): the caller stores the bytes as new, under its own key.
        if (!file || !(await claimForReuse(ctx, file._id, ctx.now))) {
            if (args.uploadKey !== undefined) {
                await ctx.db.insert("chatFileObjectDeletes", { deleteAfter: ctx.now + STORE_INTENT_MS, kind: "store", storageId: args.uploadKey });
            }

            return null;
        }

        await ensureChatFileMetadata(ctx, file);
        await grantFileAccess(ctx, file._id, args.userId);

        return { fileId: file._id, storageId: file.storageId };
    });

export const UNTOUCHED_FILE_RETENTION_MS = 1000 * 60 * 60 * 24;

export const UNREFERENCED_FILE_GRACE_MS = 1000 * 60 * 60 * 24;

type RefcountedFile = { lastTouchedAt: number; refcount: number; unreferencedSince?: number };

const refcountChange = (file: RefcountedFile, refcount: number): { refcount: number; unreferencedSince?: number } => {
    if (refcount === 0) {
        return { refcount, unreferencedSince: Date.now() };
    }

    return file.unreferencedSince === undefined ? { refcount } : { refcount, unreferencedSince: undefined };
};

/**
 * A released file is kept for {@link UNREFERENCED_FILE_GRACE_MS} after its last reference went, so an undo that
 * restores the reference still finds it. A file never referenced only waits out the untouched retention.
 */
export const isUnusedFileDue = (file: RefcountedFile, now: number): boolean =>
    file.refcount === 0 &&
    file.lastTouchedAt < now - UNTOUCHED_FILE_RETENTION_MS &&
    (file.unreferencedSince === undefined || file.unreferencedSince < now - UNREFERENCED_FILE_GRACE_MS);

/** Times one file's count is read and written again when another writer changed it in between. */
const REFCOUNT_ATTEMPTS = 4;

/**
 * Moves one file's count by `by` (a release takes off as many as the messages that named the file), written only while it is still the number
 * that was read: `chatFiles` is `.global()`, so the read and the write are not one transaction, and a count worked out from an old read would
 * lose what another writer did meanwhile. On a miss the file is read again. A release never takes the count below zero.
 * Returns whether the count moved; false means it kept changing, or the file is gone (or, for a count added, marked for deletion).
 */
const moveRefcount = async (context: Pick<MutationContext, "db">, file: Doc<"chatFiles">, by: number): Promise<boolean> => {
    let current: Doc<"chatFiles"> | null = file;

    for (let attempt = 0; attempt < REFCOUNT_ATTEMPTS && current !== null; attempt += 1) {
        if (by < 0 && current.refcount <= 0) {
            // A release with no matching add (a write that counted differently) must not take the count below zero,
            // nor re-stamp `unreferencedSince` on a file that is already released.
            console.error(`File ${file._id} has no reference to release`);

            return true;
        }

        if (by > 0 && current.discardingAt !== undefined) {
            return false;
        }

        const change = refcountChange(current, Math.max(0, current.refcount + by));
        // A count that is added clears `unreferencedSince`; `null` removes a column that takes none.
        const patch = {
            refcount: change.refcount,
            ...(change.unreferencedSince === undefined && current.unreferencedSince !== undefined ? { unreferencedSince: null } : change),
        };
        let applied = false;

        try {
            // Conditional on the count read, and for an addition on no delete having marked the row: a reference that lands after the mark would name a row about to go.
            ({ applied } = await context.db.patchIf("chatFiles", file._id, {
                maxAttempts: 1,
                patch: patch as never,
                where: by > 0 ? { discardingAt: null, refcount: current.refcount } : { refcount: current.refcount },
            }));
        } catch (error) {
            // A commit between the conditional patch's own read and its write ends in this error, not in `applied: false`.
            if ((error as { kind?: unknown } | null)?.kind !== "occ") {
                throw error;
            }
        }

        if (applied) {
            return true;
        }

        current = await context.db.chatFiles.findFirst({ consistency: "primary", where: { _id: file._id } });
    }

    return false;
};

/**
 * Adds one to the count of each file in `next` that is not in `previous`, and takes one off each in `previous` that is not in `next`. Every
 * change is conditional on the count it read and is tried again, {@link REFCOUNT_ATTEMPTS} times at most. The counts are added first: one that
 * cannot be added fails the call before anything is released. A release never fails the call: one that cannot be made, or that the database
 * refuses, is logged and leaves the count too high, never too low. `onCounted` hears of each count added as soon as it is.
 */
export const changeRefcount = async (
    context: Pick<MutationContext, "db">,
    previous: Id<"chatFiles">[],
    next: Id<"chatFiles">[],
    options: { onCounted?: (fileId: Id<"chatFiles">) => void } = {},
) => {
    const released = [...new Set(previous)].filter((fileId) => !next.includes(fileId));
    const counted = [...new Set(next)].filter((fileId) => !previous.includes(fileId));
    const files = await rowsByIds([...released, ...counted], async (batch) => await context.db.chatFiles.findMany({ where: { _id: { in: batch } } }));

    for (const fileId of counted) {
        const file = files.get(fileId);

        if (file === undefined || !(await moveRefcount(context, file, 1))) {
            throw new LunoraError("CONFLICT", `File ${fileId} could not be counted: it is gone or its count kept changing`);
        }

        options.onCounted?.(fileId);
    }

    for (const fileId of released) {
        await releaseRefcount(context, fileId, files.get(fileId), 1);
    }
};

/** Takes `by` off one file's count. Never throws: a release that cannot be made is logged and leaves the count too high, never too low. */
const releaseRefcount = async (
    context: Pick<MutationContext, "db">,
    fileId: Id<"chatFiles">,
    file: Doc<"chatFiles"> | undefined,
    by: number,
): Promise<void> => {
    if (file === undefined) {
        console.error(`File ${fileId} not found when decrementing refcount`);

        return;
    }

    try {
        if (!(await moveRefcount(context, file, -by))) {
            console.error(`File ${fileId} kept changing when its count was decremented; the count stays too high`);
        }
    } catch (error) {
        console.error(`File ${fileId} could not be released; the count stays too high:`, error);
    }
};

/**
 * Takes each file's amount off its count: what the claimed messages of one job named, folded into one conditional write for each file
 * (`agent/file-release.ts`). Reads the rows a batch at a time; costs one read a batch and two D1 statements a file, and never throws.
 */
export const releaseRefcounts = async (context: Pick<MutationContext, "db">, amounts: ReadonlyMap<Id<"chatFiles">, number>): Promise<void> => {
    const files = await rowsByIds([...amounts.keys()], async (batch) => await context.db.chatFiles.findMany({ where: { _id: { in: batch } } }));

    for (const [fileId, by] of amounts) {
        await releaseRefcount(context, fileId, files.get(fileId), by);
    }
};

/** Link rows one `deleteChatFileLinksForThread` call deletes. */
export const LINK_BATCH = 100;

/**
 * Records that the thread's owner holds these files in `threadId` (`chatFileThreads`).
 * Idempotent. A thread with no owner cannot be locked, so it needs no link.
 */
export const linkChatFiles = async (context: MutationContext, threadId: Id<"threads">, fileIds: Id<"chatFiles">[]): Promise<void> => {
    if (fileIds.length === 0) {
        return;
    }

    // The owner, read past RLS: a collaborator's write must link under the owner, whatever the caller may read.
    const thread = await systemDb(context).get("threads", threadId);

    if (!thread?.userId) {
        return;
    }

    const unique = new Set(fileIds);

    for (const fileId of unique) {
        const existing = await context.db
            .query("chatFileThreads")
            .withIndex("by_fileId_threadId", (q) => q.eq("fileId", fileId).eq("threadId", threadId))
            .first();

        if (!existing) {
            await context.db.insert("chatFileThreads", { createdAt: Date.now(), fileId, threadId, userId: thread.userId });
        }
    }
};

/**
 * Counts the files a message newly names and links them to `threadId`: before the row that names them is written. A link is never removed when
 * a message drops a file: the thread may still hold it through another message, and a stale link only over-gates.
 */
export const countMessageFiles = async (
    context: MutationContext,
    threadId: Id<"threads">,
    previous: Id<"chatFiles">[],
    next: Id<"chatFiles">[],
): Promise<void> => {
    const previousSet = new Set(previous);
    const added = next.filter((fileId) => !previousSet.has(fileId));

    await changeRefcount(context, [], added);
    await linkChatFiles(context, threadId, added);
};

/**
 * Releases the files a message no longer names, by a job that runs once the mutation has committed (`agent/file-release.ts`): a later step
 * of the same mutation that throws takes the row back and the job with it, so the count is never lower than the rows that name the file.
 */
export const releaseMessageFiles = async (context: MutationContext, previous: Id<"chatFiles">[], next: Id<"chatFiles">[]): Promise<void> => {
    const dropped = [...new Set(previous)].filter((fileId) => !next.includes(fileId));

    await scheduleFileReleases(context, [{ fileIds: dropped, key: `edit:${context.newId()}` }]);
};

/**
 * Counts, then schedules the release of, the files of a message (see {@link countMessageFiles} and {@link releaseMessageFiles}), for a writer that
 * has no row write between them: a new row counts. A writer that changes a row counts, writes it, then releases. A delete is `deleteMessages`.
 */
export const changeMessageFiles = async (
    context: MutationContext,
    threadId: Id<"threads">,
    previous: Id<"chatFiles">[],
    next: Id<"chatFiles">[],
): Promise<void> => {
    await countMessageFiles(context, threadId, previous, next);
    await releaseMessageFiles(context, previous, next);
};

/**
 * Drops one batch of a thread's `chatFileThreads` links when the thread is permanently deleted.
 * Returns true while links remain: the paged delete (`agent/threads.ts`) re-runs its final page until it is false.
 */
export const deleteChatFileLinksForThread = async (context: MutationContext, threadId: Id<"threads">): Promise<boolean> => {
    const rows = await context.db
        .query("chatFileThreads")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .take(LINK_BATCH);

    await Promise.all(rows.map((row) => context.db.delete("chatFileThreads", row._id)));

    return rows.length === LINK_BATCH;
};

export const copyFile = internalMutation
    .input({
        fileId: v.id("chatFiles"), // RENAMED: files -> chatFiles
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => await copyFileHandler(ctx, args));

export async function copyFileHandler(context: MutationContext, args: { fileId: Id<"chatFiles"> }): Promise<null> {
    const file = await context.db.chatFiles.findFirst({ where: { _id: args.fileId } });

    if (!file) {
        throw new Error("File not found");
    }

    await changeRefcount(context, [], [args.fileId]);
    await context.db.patch("chatFiles", args.fileId, { lastTouchedAt: Date.now() });

    return null;
}

export const getFilesToDelete = internalQuery
    .input({
        paginationOpts: paginationOptionsValidator,
    })
    .output(paginatedDocsOf("chatFiles"))
    .query(async ({ args, ctx }) => {
        const page = await ctx.db.chatFiles.findMany({
            cursor: args.paginationOpts.cursor,
            limit: args.paginationOpts.numItems,
            orderBy: [{ _creationTime: "asc" }],
            where: { refcount: 0 },
        });

        return { continueCursor: page.continueCursor, isDone: page.isDone, page: page.page };
    });

/**
 * Delete a `chatFiles` row with its export view (`chatFileMetadata`), in the caller's mutation. The metadata goes first, then the
 * file row. A failed row delete leaves the file to the next sweep, and the file is hidden from exports only until then. The other
 * order fails for good: a metadata delete that failed after the row went would leave an orphaned row, which no sweep finds again,
 * and exports would list the file. Primary reads: a replica that lags could miss a row, and the export would list a deleted file.
 */
const deleteFileRowWithMetadata = async (context: MutationContext, fileId: Id<"chatFiles">): Promise<void> => {
    const { page: metadata } = await context.db.chatFileMetadata.findMany({ consistency: "primary", where: { fileId } });

    await Promise.all(metadata.map((row) => context.db.delete("chatFileMetadata", row._id)));
    await context.db.delete("chatFiles", fileId);

    // A repair or a reuse that wrote the metadata between the two deletes left a row for a file that is now gone: clear it.
    const { page: late } = await context.db.chatFileMetadata.findMany({ consistency: "primary", where: { fileId } });

    await Promise.all(late.map((row) => context.db.delete("chatFileMetadata", row._id)));
};

/**
 * Delete one `chatFiles` row with its grants and export view, when the conditional mark matches (`where`, plus no other delete's
 * mark): the mark is the one write that decides, so a reuse or a new reference (both conditional on no mark) lands before it and
 * the row stays, or after it and finds the row going. `null` when the row stays or is gone.
 *
 * The row's object is recorded for deletion (`chatFileObjectDeletes`) right after the mark, before the row's other rows go, so a
 * mutation that stops part way leaves the record, and the sweep deletes the object. A per-upload key is named only by this row (a
 * store of the same bytes writes a key of its own), so it is always recorded; an old shared key only when no other row names it.
 */
const discardFileRow = async (
    context: MutationContext,
    file: {
        _id: Id<"chatFiles">;
        discardingAt?: number;
        extractionJobId?: string;
        hash: string;
        mediaType: string;
        storageId: string;
    },
    where: Record<string, unknown>,
): Promise<{ deleteIds: Id<"chatFileObjectDeletes">[] } | null> => {
    const { now } = context;
    const { applied } = await context.db.patchIf("chatFiles", file._id, {
        patch: { discardingAt: now },
        where: { discardingAt: file.discardingAt ?? null, ...where },
    });

    if (!applied) {
        return null;
    }

    const deleteIds: Id<"chatFileObjectDeletes">[] = [];
    const record = async (storageId: string) => {
        deleteIds.push(
            (await context.db.insert("chatFileObjectDeletes", {
                deleteAfter: now + OBJECT_DELETE_RETRY_MS,
                kind: "delete",
                storageId,
            })) as Id<"chatFileObjectDeletes">,
        );
    };

    if (isUniqueChatFileKey(file.storageId) || !(await isStorageKeyNamed(context, file.storageId))) {
        await record(file.storageId);
    }

    // The extracted text object (`lib/extracted-text.ts`) goes with the row. Its key is fixed by the file's id, so it is recorded for every
    // document type whether or not a key is on the row yet: an extraction still running may write it after this read, and deleting an
    // object that was never written is a no-op. The save refuses a row the mark above has taken and deletes what it wrote.
    if (isDocumentMimeType(file.mediaType)) {
        await record(extractedTextKeyFor(file._id));
    }

    // A document job (`agent/extraction-jobs.ts`) wrote under `extracted/<fileId>/`, and may still be writing: it is told to stop (retried by the
    // scheduler until the Worker answers) and the prefix is emptied after it did. The prefix is recorded as well, so the sweep empties it if that action
    // dies, and a message of the job that comes later, naming a row that is gone, empties what it wrote since. Only a file that ever had a job has any.
    const jobId = documentJobIdOf(file);

    if (jobId !== undefined) {
        await record(extractedPrefixFor(file._id));
        // Whatever the row's status: a run given up (`abandoned:<id>`), or one the person cancelled, may still be running if its stop never got through.
        await runAfterOnShard(
            context.scheduler,
            0,
            internal.agent.extraction_jobs.cancelDocumentJob,
            { fileId: file._id, jobId, purge: "file" },
            ROOT_SHARD_KEY,
        );
    }

    const { page: grants } = await context.db.chatFileAccess.findMany({ where: { fileId: file._id } });

    for (const grant of grants) {
        await context.db.delete("chatFileAccess", grant._id);
    }

    await deleteFileRowWithMetadata(context, file._id);

    return { deleteIds };
};

/**
 * The unused-file sweep's delete (`crons.ts#deleteUnusedFiles`). A row is taken only while nothing touched it since the sweep read it
 * (`lastTouchedAt`, which every reuse moves) and no message counts it, unless `force`. Its storage object is deleted after the
 * mutation, through the record {@link discardFileRow} wrote.
 */
export const deleteFiles = internalMutation
    .input({
        fileIds: v.array(v.id("chatFiles")), // RENAMED: files -> chatFiles
        force: v.optional(v.boolean()),
    })
    .output(v.array(v.id("chatFiles")))
    .mutation(async ({ args, ctx }) => {
        const deleted: Id<"chatFiles">[] = [];
        const deleteIds: Id<"chatFileObjectDeletes">[] = [];

        const fileIds = new Set(args.fileIds);

        // One file at a time: a conditional write per file, and the D1 statements of a batch stay countable.
        for (const fileId of fileIds) {
            const file = await ctx.db.chatFiles.findFirst({ where: { _id: fileId } });

            if (!file) {
                console.error(`File ${fileId} not found when deleting, skipping...`);
                continue;
            }

            if (file.refcount > 0 && !args.force) {
                console.error(`File ${fileId} has refcount ${file.refcount} > 0, skipping...`);
                continue;
            }

            const outcome = await discardFileRow(ctx, file, args.force ? {} : { lastTouchedAt: file.lastTouchedAt, refcount: 0 });

            if (!outcome) {
                continue;
            }

            deleted.push(fileId);

            deleteIds.push(...outcome.deleteIds);
        }

        if (deleteIds.length > 0) {
            await ctx.scheduler.runAfter(0, internal.agent.files.deleteStoredObjectsJob, { deleteIds });
        }

        return deleted;
    });

/**
 * Take back files a save stored and then failed to save (`agent/client/tool-approval.ts`). A row is deleted, with its grants
 * and its export view (`chatFileMetadata`), only while it is still exactly the one that store created: no message counts it
 * (`refcount`) and no other store reused it (`reusedAt`), whose own message would count it only once it saves. That check is
 * the conditional mark (`discardFileRow`), so a reuse lands before it (the row stays, every grant with it) or after it (it
 * finds the row going and stores its own). Returns the object deletes it recorded; the caller runs them
 * (`deleteStoredObjects` (`client/object-deletes.ts`)).
 */
export const discardUnsavedFiles = internalMutation
    .input({ fileIds: v.array(v.id("chatFiles")) })
    .output(v.array(v.id("chatFileObjectDeletes")))
    .mutation(async ({ args, ctx }) => {
        const deleteIds: Id<"chatFileObjectDeletes">[] = [];

        const fileIds = new Set(args.fileIds);

        // One file at a time: each costs a handful of D1 statements, and a step stores only a few.
        for (const fileId of fileIds) {
            const file = await ctx.db.chatFiles.findFirst({ where: { _id: fileId } });

            if (!file || file.refcount > 0 || file.reusedAt !== undefined) {
                continue;
            }

            const outcome = await discardFileRow(ctx, file, { refcount: 0, reusedAt: null });

            if (outcome) {
                deleteIds.push(...outcome.deleteIds);
            }
        }

        return deleteIds;
    });

/** The keys of recorded object deletes; a record already done is left out. */
export const objectDeleteKeys = internalQuery
    .input({ deleteIds: v.array(v.id("chatFileObjectDeletes")) })
    .output(v.array(v.object({ deleteId: v.id("chatFileObjectDeletes"), named: v.boolean(), storageId: v.string() })))
    .query(async ({ args, ctx }) => {
        const records = await Promise.all(
            args.deleteIds.map(async (deleteId) => await ctx.db.chatFileObjectDeletes.findFirst({ consistency: "primary", where: { _id: deleteId } })),
        );

        return await Promise.all(
            records
                .filter((record) => record !== null)
                .map(async (record) => {
                    // An extracted text key is the file's own and is written again by a re-extraction: a delete recorded before that must not
                    // take the new object. `named` says a live row names the key now, so the record ends without a delete.
                    const owner = extractedTextOwner(record.storageId);
                    const row = owner ? await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: owner } }) : null;
                    const named = row !== null && row.discardingAt === undefined && row.extractedTextKey === record.storageId;

                    return { deleteId: record._id as Id<"chatFileObjectDeletes">, named, storageId: record.storageId };
                }),
        );
    });

/** Records objects whose delete failed (`lib/storage-cleanup.ts#deleteObjects`), for {@link retryObjectDeletes} to take up. */
export const recordObjectDeletes = internalMutation
    .input({ storageIds: v.array(v.string()) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        for (const storageId of args.storageIds) {
            await ctx.db.insert("chatFileObjectDeletes", { deleteAfter: ctx.now + OBJECT_DELETE_RETRY_MS, kind: "delete", storageId });
        }

        return null;
    });

/** End a recorded object delete once the object delete returned. */
export const endObjectDelete = internalMutation
    .input({ deleteId: v.id("chatFileObjectDeletes") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const record = await ctx.db.chatFileObjectDeletes.findFirst({ consistency: "primary", where: { _id: args.deleteId } });

        if (record) {
            await ctx.db.delete("chatFileObjectDeletes", record._id);
        }

        return null;
    });

/** Recorded deletes taken up per {@link retryObjectDeletes} call: a read and one conditional write each. */
export const OBJECT_DELETE_RETRY_PAGE = 10;

/**
 * Object deletes that are due and not done: a delete that failed or whose action died, and the upload record of a store that never
 * wrote its row. The record is the one trace of a key no row names, so it is never dropped unanswered: each is claimed again (its
 * `deleteAfter` moved on, conditional on the value read, so a store claiming its upload record at the same time loses or wins
 * whole) and deleted again through `deleteStoredObjects` (`client/object-deletes.ts`). A full page takes up the next one at once.
 */
export const retryObjectDeletes = internalMutation
    .input({})
    .output(v.array(v.id("chatFileObjectDeletes")))
    .mutation(async ({ ctx }) => {
        const { page } = await ctx.db.chatFileObjectDeletes.findMany({
            consistency: "primary",
            limit: OBJECT_DELETE_RETRY_PAGE,
            where: { deleteAfter: { lt: ctx.now } },
        });
        const deleteIds: Id<"chatFileObjectDeletes">[] = [];

        for (const record of page) {
            // A due upload record becomes a delete: its store, back late, finds it no longer its own (`claimStoreIntent`).
            const { applied } = await ctx.db.patchIf("chatFileObjectDeletes", record._id, {
                patch: { deleteAfter: ctx.now + OBJECT_DELETE_RETRY_MS, kind: "delete" },
                where: { deleteAfter: record.deleteAfter, kind: record.kind },
            });

            if (applied) {
                deleteIds.push(record._id as Id<"chatFileObjectDeletes">);
            }
        }

        if (deleteIds.length > 0) {
            await ctx.scheduler.runAfter(0, internal.agent.files.deleteStoredObjectsJob, { deleteIds });
        }

        if (page.length === OBJECT_DELETE_RETRY_PAGE) {
            await ctx.scheduler.runAfter(0, internal.agent.files.retryObjectDeletes, {});
        }

        return deleteIds;
    });

/** `deleteStoredObjects` (`client/object-deletes.ts`) for a mutation's deletes, scheduled after it committed (`deleteFiles`, `retryObjectDeletes`). */
export const deleteStoredObjectsJob = internalAction
    .input({ deleteIds: v.array(v.id("chatFileObjectDeletes")) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await deleteStoredObjects(ctx, args.deleteIds);

        return null;
    });

/*
 * ROW WRITE RULES. One `chatFiles` row is shared by hash across uploads, so a Worker-parser read and a document job (`agent/extraction-jobs.ts`), or
 * two parser reads, can write the same row. WHO MAY WRITE is decided by `extractionJobId` alone, never by `extractionStatus`: a parser read is handed
 * `null` or `abandoned:<id>` by its start (never a live id) and every parser write is conditional on that value; a job's writes, a Stop and an
 * abandon are conditional on a live id, so they never match what a parser read holds. Where two parser reads overlap, the status
 * is left as on origin/main: the last write wins.
 *
 *   States of a row:  (1) never had a job id        (2) job running: live id, `processing`      (3) completed by a job: live id, `completed`
 *                     (4) `abandoned:<id>`, any status (the parser has it)   (5) cancelled: live id, `failed`, `cancelled`   (6) failed (live id, `failed` or `pending`)
 *   X = the job id the caller's gate saw (absent: the gate threw). I = what the start left on the row, which the parser's own writes are conditional on.
 *
 *   writer                   | (1)                 | (2)                              | (3)       | (4)                    | (5), (6)                     |
 *   -------------------------|---------------------|----------------------------------|-----------|------------------------|------------------------------|
 *   parser start             | applies (as main)   | X = id: abandons the job, applies | refused   | applies if X is absent | applies if X = id or absent; |
 *   (markExtractionProcessing)|                    | X absent or other: refused       |           | or = the marker        | the row is given up (4)      |
 *   parser success / failure | applies, whatever   | dropped                          | dropped   | applies if I = marker  | dropped                      |
 *   (saveExtractedText,      | the status (as main)|                                  |           |                        |                              |
 *   markExtractionFailed)    |                     |                                  |           |                        |                              |
 *   job start                | applies             | skips (the job stays)            | skips     | applies unless         | applies; the old job is      |
 *   (startDocumentJob)       | unless `completed`  |                                  |           | `completed` (else skip)| told to stop                 |
 *   job progress, done,      | dropped: orphan     | applies if the id matches        | orphan    | orphan                 | orphan (its output goes); dropped while `pending` |
 *   failed (queue, check)    |                     |                                  |           |                        |                              |
 *   cancel (Stop)            | refused             | applies if the id matches        | refused   | refused                | refused                      |
 *   abandon (the submit      | not applicable      | applies if the id matches; the   | the caller reads nothing: the row is another's, or gone  |
 *   failed)                  |                     | caller then reads with the parser| (a Stop, a delete, a job that finished)                  |
 *   scheduled check          | stops the chain     | settles the row, purges on a     | stops     | stops                  | stops                        |
 *                            |                     | failure; reschedules itself      |           |                        |                              |
 *   parser: unsupported type | marks, whatever      | dropped                          | dropped   | marks (the marker is   | dropped                      |
 *   (markExtractionUnsupported)| the status (as main) |                                 |           | the parser's)          |                              |
 *   Try again                | applies from `failed`, or from a `pending` gone stale | applies only once the chip shows it failed (a quiet job) | refused (not failed) | applies from `failed`; refused while `processing` | applies; the next read starts a new job or gives this one up |
 *   (startReadingAgain)      |                     |                                  |           |                        |                              |
 *   erasure mark             | applies (`discardingAt`), every state; the job writers, the abandon, Stop and the parser's start and success name it and are then dropped (the parser's failure does not, as on main); a job id of any kind is told to stop |
 *   (discardFileRow)         |                     |                                  |           |                        |                              |
 *
 * One difference from origin/main for state (1): a row being deleted (`discardingAt`) is not marked `processing` (nothing reads it, and the read's
 * own save is dropped there as on main).
 */
export const markExtractionProcessing = internalMutation
    .input({
        /** The job id the caller's gate saw on the row (`null`: none). Absent: the gate threw, and a row a job is reading or has read is left alone. */
        expectedJobId: v.optional(v.union(v.null(), v.string())),
        fileId: v.id("chatFiles"),
    })
    .output(v.object({ jobId: v.union(v.null(), v.string()), ok: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        if (!file) {
            return { jobId: null, ok: true };
        }

        const named = file.extractionJobId ?? null;

        // A job that started since the gate looked (another upload, with the flag on) is not ours to abandon: the parser reads nothing.
        if (args.expectedJobId !== undefined && args.expectedJobId !== named) {
            return { jobId: named, ok: false };
        }

        // A job's text is the job's: a row it completed is never read again, and a row it is reading is only taken over by a caller that saw that job
        // (its binding or secret is gone). A gate that threw saw nothing, so it abandons nothing.
        if (
            hasLiveDocumentJob(file) &&
            (file.extractionStatus === "completed" || (args.expectedJobId === undefined && file.extractionStatus === "processing"))
        ) {
            return { jobId: named, ok: false };
        }

        // A retry starts from a clean row: the last failure's wording goes while it reads again. The Worker parser is reading it now, so a job the row
        // still names (it failed or was stopped, this is the retry on the other path, or its binding or secret is gone) is given up: the row stops
        // naming it, its progress goes, and a run that may still be going is told to stop. Left as it was, the chip would offer to stop a read that is
        // no job's, and read as stalled. The write is conditional on the id it read, so a job that starts between the read and the write wins.
        const job = hasLiveDocumentJob(file) ? file.extractionJobId : undefined;
        const jobId = job === undefined ? named : abandonedMarkerOf(job);
        const { applied } = await ctx.db.patchIf("chatFiles", file._id, {
            patch: {
                extractionError: null,
                extractionReason: null,
                extractionStatus: "processing",
                ...(job !== undefined && { extractionJobId: jobId, extractionProgress: null }),
            } as never,
            // On a row with a job, the status read as well: a Stop or a finish that lands between the read and the write wins. A row with no job (or a
            // given-up one) is written whatever its status, as on origin/main.
            where: { discardingAt: null, extractionJobId: named, ...(job !== undefined && { extractionStatus: file.extractionStatus ?? null }) },
        });

        if (applied && job !== undefined) {
            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.agent.extraction_jobs.cancelDocumentJob,
                { fileId: file._id, jobId: job, purge: "job" },
                ROOT_SHARD_KEY,
            );
        }

        return { jobId, ok: applied };
    });

/**
 * Keep a file's extracted text: the preview in the row and, when the whole text went to R2 (`lib/extracted-text.ts`), its key and
 * length. `false` when the row is gone or a delete has marked it, so the caller takes back the object it wrote. A text that now fits the
 * row clears an older object's key and deletes that object.
 */
export const saveExtractedText = internalMutation
    .input({
        extractedChars: v.number(),
        extractedText: v.string().max(MAX_LENGTH.document),
        extractedTextKey: v.optional(v.string()),
        fileId: v.id("chatFiles"),
        /** The job id `markExtractionProcessing` left on the row: a job that took the row since owns its result, and this one is dropped. */
        ifJobId: v.union(v.null(), v.string()),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        if (!file) {
            return false;
        }

        // Conditional on no delete having marked the row: a delete between the read and this write wins, and the caller takes back its object.
        // `null` removes a column (`lib/patch.ts`).
        const { applied } = await ctx.db.patchIf("chatFiles", file._id, {
            patch: {
                extractedChars: args.extractedChars,
                extractedText: args.extractedText,
                extractedTextKey: args.extractedTextKey ?? null,
                extractionError: null,
                extractionReason: null,
                extractionStatus: "completed",
            } as never,
            // The job id alone, not the status: another read of the parser may have set `failed` (a timeout) while this one was reading, and this text
            // still stands, as on origin/main.
            where: { discardingAt: null, extractionJobId: args.ifJobId },
        });

        if (!applied) {
            // Gone or being deleted: the caller takes its object back. A job took the row meanwhile: its text stands, this one is dropped, and the object
            // is left (the row may name the key, and the file's erasure empties it).
            const now = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

            return now !== null && now.discardingAt === undefined;
        }

        if (file.extractedTextKey && file.extractedTextKey !== args.extractedTextKey) {
            // Recorded, like a file's own object, so the sweep takes it up again if the delete fails.
            const deleteId = (await ctx.db.insert("chatFileObjectDeletes", {
                deleteAfter: ctx.now + OBJECT_DELETE_RETRY_MS,
                kind: "delete",
                storageId: file.extractedTextKey,
            })) as Id<"chatFileObjectDeletes">;

            await ctx.scheduler.runAfter(0, internal.agent.files.deleteStoredObjectsJob, { deleteIds: [deleteId] });
        }

        return true;
    });

export const markExtractionFailed = internalMutation
    .input({
        error: v.string(),
        fileId: v.id("chatFiles"),
        /** The job id `markExtractionProcessing` left on the row: a job that took the row since owns its result, and the parser's failure is dropped. */
        ifJobId: v.union(v.null(), v.string()),
        reason: vExtractionReason,
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ where: { _id: args.fileId } });

        if (!file) {
            return null;
        }

        // The job id alone, not the status: as on origin/main, a failure of one read marks the row failed after another read's text was saved.
        await ctx.db.patchIf("chatFiles", args.fileId, {
            patch: { extractionError: args.error, extractionReason: args.reason, extractionStatus: "failed" } as never,
            where: { extractionJobId: args.ifJobId },
        });

        return null;
    });

export const markNsfwChecking = internalMutation
    .input({
        fileId: v.id("chatFiles"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ where: { _id: args.fileId } });

        if (!file) {
            return null;
        }

        await ctx.db.patch("chatFiles", args.fileId, { nsfwStatus: "checking" });

        return null;
    });

export const saveNsfwResult = internalMutation
    .input({
        fileId: v.id("chatFiles"),
        isNsfw: v.boolean(),
        scores: v.any(),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ where: { _id: args.fileId } });

        if (!file) {
            return null;
        }

        // `v.any()` arguments can arrive undefined, which a patch refuses.
        await ctx.db.patch("chatFiles", args.fileId, {
            ...withoutUndefined({ nsfwScores: args.scores }),
            nsfwStatus: args.isNsfw ? "blocked" : "safe",
        });

        return null;
    });

export const markNsfwFailed = internalMutation
    .input({
        fileId: v.id("chatFiles"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ where: { _id: args.fileId } });

        if (!file) {
            return null;
        }

        await ctx.db.patch("chatFiles", args.fileId, { nsfwStatus: "failed" });

        return null;
    });

export const markExtractionUnsupported = internalMutation
    .input({
        fileId: v.id("chatFiles"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        // A row a job has (reading it, or having read, stopped or failed it) is the job's: the same bytes uploaded under another media type must not
        // flip it, and a job that starts between this read and the write wins.
        if (!file || hasLiveDocumentJob(file)) {
            return null;
        }

        await ctx.db.patchIf("chatFiles", file._id, {
            patch: { extractionStatus: "unsupported" } as never,
            where: { extractionJobId: file.extractionJobId ?? null },
        });

        return null;
    });
