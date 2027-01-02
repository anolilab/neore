/**
 * The agent module's erasure for account deletion (`gdpr/steps/residual-deletion-steps.ts`
 * calls these). Plain functions over the caller's `ctx`, so the deletes stay in
 * the orchestrator's mutation and the writes are the owner's, not the GDPR module's.
 * Batching follows `gdpr/batch.ts`: at most `BATCH` rows per table, `{ hasMore }` back.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { BATCH, type BatchResult, deleteParentsWithChildren, full } from "../gdpr/batch";
import { browserExportUserPrefix } from "../browser/export-pages";
import { cutText } from "../lib/cut-text";
import { withDependency } from "../lib/dependency";
import { gdprLogger } from "../lib/logger";
import { patchRow } from "../lib/patch";
import { countedWorkflowFileIds } from "../workflow/images";
import { changeRefcount, ensureChatFileMetadata } from "./files";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { ORG_SHARES_READ_BYTES } from "../gdpr/read-budget";
import { MAX_LENGTH } from "../lib/validators";
import { GRANT_PAGE_STATEMENTS, WRITE_STATEMENTS } from "./grant-revision";
import { eraseProjectRuleFilesForUser, eraseProjectsRuleFiles, markProjectsRuleFilesErasing, RULE_FILE_ROWS_PER_PAGE } from "../projects/gdpr";
import { erasePinsNamingDocuments } from "../chat/gdpr";
import { deleteDecksOfThread } from "../chat/slides/thread-decks";
import { deleteVariablesOfThread } from "../prompts/thread-variables";
import { deletePageForStreamId } from "./streams";
import { deleteDocumentsOfThread } from "./thread-documents";
import { deleteVectorRow } from "./table-writes";
import type { VectorTableName } from "./vector/tables";

const EMBEDDING_TABLES = [
    "embeddings_128",
    "embeddings_256",
    "embeddings_512",
    "embeddings_768",
    "embeddings_1024",
    "embeddings_1408",
    "embeddings_1536",
] as const;

/**
 * Deletes an embedding row that may already be gone (a retried round, or a dangling id). Never throws: a failure is logged
 * and resolves `false`, for a caller that holds the only reference to the vector and must keep it.
 */
export const eraseEmbeddingRow = async (ctx: MutationCtx, id: string, what: string): Promise<boolean> => {
    try {
        await deleteVectorRow(ctx.db, id as Id<VectorTableName>);

        return true;
    } catch (error: unknown) {
        gdprLogger.error(`Failed to delete ${what} ${id}:`, error);

        return false;
    }
};

/**
 * Every `embeddings_*` row owned by the user — memories, messages and knowledge
 * alike. None of the ten tables has a `userId` index, so this is a filtered scan;
 * acceptable for a rare, background deletion.
 */
export const eraseEmbeddingsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    let hasMore = false;

    for (const table of EMBEDDING_TABLES) {
        const rows = await ctx.db
            .query(table)
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete(table, row._id)));
        hasMore ||= full(rows);
    }

    return { hasMore };
};

/** Abandoned streams one call erases at most, or one page of a long one. */
const STREAMS_PER_CALL = 20;

/**
 * Streaming-message rows outlive their thread when a stream is abandoned. Their deltas go first: they hold the text of the reply and are found by
 * their stream alone.
 */
export const eraseStreamingMessagesForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const rows = await ctx.db
        .query("streamingMessages")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(STREAMS_PER_CALL);

    for (const row of rows) {
        const { isDone } = await deletePageForStreamId(ctx, { streamId: row._id });

        if (!isDone) {
            return { hasMore: true };
        }
    }

    return { hasMore: rows.length === STREAMS_PER_CALL };
};

/**
 * Attachment grants (`chatFileAccess`); the shared file rows themselves are
 * reference-counted and reaped by the unused-file cron.
 */
export const eraseChatFileAccessForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const { page: rows } = await ctx.db.chatFileAccess.findMany({ limit: BATCH, where: { userId } });

    await Promise.all(rows.map((row) => ctx.db.delete("chatFileAccess", row._id)));

    return { hasMore: full(rows) };
};

/** Chat-file ids one export page reads (`collectGrantedChatFileIdsForExport`, and the walks of a user's threads and messages). */
export const CHAT_FILE_EXPORT_PAGE = 100;

/** A chat file's name and media type are cut to these lengths in the export, so one page of rows has a bounded size. */
export const CHAT_FILE_NAME_MAX = 512;
export const CHAT_FILE_TYPE_MAX = 255;
/** A content hash is a SHA-256 in hex (64 characters); a longer one was not made by an upload, and is cut so a row stays small. */
export const CHAT_FILE_HASH_MAX = 128;

/**
 * Messages read per query when looking for their files. A message row is read whole (there is no index on `fileIds`), and a message can
 * be large, so the page is small: each query stays well inside the export action's read budget.
 */
export const CHAT_FILE_MESSAGE_PAGE = 20;

/** The UTF-8 bytes a row takes as the query reads it: the unit the export's read budget counts in. */
const rowBytes = (row: unknown): number => new TextEncoder().encode(JSON.stringify(row)).byteLength;

/**
 * One page of the ids of the files the user holds a grant for (`chatFileAccess`): their uploads and generated images. The grant is
 * what makes a file theirs; the row itself is shared by content and has no owner. The caller walks it to its end.
 *
 * The links of their chats (`chatFileThreads`) are not read here. A link outlives the message that named the file (a deleted message
 * releases the file's reference, not its link), so a link names files the chat no longer holds. The messages name what is still there
 * (`collectMessageFileIdsForExport`).
 */
export const collectGrantedChatFileIdsForExport = internalQuery
    .input({
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            ids: v.array(v.string()),
            // The bytes the query read: each grant row, as stored. The export action meters its walk against a budget with this.
            readBytes: v.number(),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        // Primary, so a grant made moments before the export is in it (a lagging replica could omit it).
        const grants = await ctx.db.chatFileAccess.findMany({
            consistency: "primary",
            cursor: cursor ?? null,
            limit: CHAT_FILE_EXPORT_PAGE,
            where: { userId },
        });

        return {
            cursor: grants.isDone ? null : grants.continueCursor,
            ids: grants.page.map((grant) => grant.fileId),
            readBytes: grants.page.reduce((total, grant) => total + rowBytes(grant), 0),
        };
    });

/** One page of the owner's thread ids, for walking their messages (`collectAllMessageFileIds`). */
export const collectThreadIdsForExport = internalQuery
    .input({
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            ids: v.array(v.string()),
            readBytes: v.number(),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("threads")
            .withIndex("by_user_and_status", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: CHAT_FILE_EXPORT_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            ids: page.page.map((thread) => thread._id),
            readBytes: page.page.reduce((total, thread) => total + rowBytes(thread), 0),
        };
    });

/** One page of the file ids named by one thread's messages (`collectAllMessageFileIds` walks each thread's messages). */
export const collectMessageFileIdsForExport = internalQuery
    .input({
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        threadId: v.id("threads"),
    })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            ids: v.array(v.string()),
            readBytes: v.number(),
        }),
    )
    .query(async ({ args: { cursor, threadId }, ctx }) => {
        const page = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
            .paginate({ cursor: cursor ?? null, numItems: CHAT_FILE_MESSAGE_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            ids: page.page.flatMap((message) => message.fileIds ?? []),
            readBytes: page.page.reduce((total, message) => total + rowBytes(message), 0),
        };
    });

/**
 * The metadata of the given chat files, read in one query from `chatFileMetadata` (the caller passes at most one chunk of ids). Metadata
 * only, as a vault file's is: the bytes stay out of the export, and the file row, which holds the extracted text, is not read. A file
 * whose metadata is already gone is left out (its row is erased with it).
 */
export const chatFileMetadataForExport = internalQuery
    .input({ fileIds: v.array(v.id("chatFiles")) })
    .output(
        v.object({
            // The bytes the query read: each metadata row, as stored. The export action meters its chunks against a budget with this.
            readBytes: v.number(),
            rows: v.array(
                v.object({
                    createdAt: v.number(),
                    filename: v.optional(v.string()),
                    filenameCut: v.boolean(),
                    hash: v.string(),
                    id: v.string(),
                    mediaType: v.string(),
                }),
            ),
        }),
    )
    .query(async ({ args: { fileIds }, ctx }) => {
        if (fileIds.length === 0) {
            return { readBytes: 0, rows: [] };
        }

        // Primary, as the grants are: a file uploaded moments before the export must be in it.
        const { page } = await ctx.db.chatFileMetadata.findMany({ consistency: "primary", where: { fileId: { in: fileIds } } });
        const readRows = page;
        const readBytes = readRows.reduce((total, row) => total + rowBytes(row), 0);
        // Two stores of the same bytes at once can each write a metadata row, so a file may have two: the export lists it once.
        const seen = new Set<string>();
        const rowsOf = readRows.filter((row) => {
            if (seen.has(row.fileId)) {
                return false;
            }

            seen.add(row.fileId);

            return true;
        });

        return {
            readBytes,
            rows: rowsOf.map((row) => chatFileExportRow(row)),
        };
    });

/** A file's row in the export, with its name, type and hash cut to their limits. */
const chatFileExportRow = (row: { createdAt: number; fileId: string; filename?: string; hash: string; mediaType: string }) => {
    return {
        createdAt: row.createdAt,
        filename: row.filename === undefined ? undefined : cutText(row.filename, CHAT_FILE_NAME_MAX),
        filenameCut: (row.filename?.length ?? 0) > CHAT_FILE_NAME_MAX,
        hash: cutText(row.hash, CHAT_FILE_HASH_MAX),
        id: row.fileId,
        mediaType: cutText(row.mediaType, CHAT_FILE_TYPE_MAX),
    };
};

/**
 * The export's view of files that have none: stored before `chatFileMetadata` was written, or whose write did not land. Each file row is
 * read and its metadata written (`ensureChatFileMetadata`), then answered as {@link chatFileMetadataForExport} answers. The export action
 * calls this for the ids that query found nothing for (`agent/export-pages.ts#readChunkMetadata`), so a file is never left out for the
 * want of a row.
 */
export const repairChatFileMetadataForExport = internalMutation
    .input({ fileIds: v.array(v.id("chatFiles")) })
    .output(
        v.object({
            readBytes: v.number(),
            rows: v.array(
                v.object({
                    createdAt: v.number(),
                    filename: v.optional(v.string()),
                    filenameCut: v.boolean(),
                    hash: v.string(),
                    id: v.string(),
                    mediaType: v.string(),
                }),
            ),
        }),
    )
    .mutation(async ({ args: { fileIds }, ctx }) => {
        let readBytes = 0;
        const rows = [];

        for (const fileId of fileIds) {
            // Primary: a lagging replica can still return a file the reaper has just deleted, and the repair would write its metadata.
            const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: fileId } });

            if (!file) {
                continue;
            }

            // The whole row is read, as the metadata query's reads are counted: the export meters these against its budget.
            readBytes += rowBytes(file);
            readBytes += await ensureChatFileMetadata(ctx, file);

            // A reaper that deleted the file between the read and the write leaves the metadata just written orphaned: check the file
            // row again, at primary, and take the metadata back if it is gone. (The reaper also clears its file's metadata after the row.)
            const stillThere = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: fileId } });

            // This read is a whole row too, and the same mutation: its bytes count against the export's budget like the first.
            readBytes += stillThere ? rowBytes(stillThere) : 0;

            if (!stillThere) {
                const { page: orphans } = await ctx.db.chatFileMetadata.findMany({ consistency: "primary", where: { fileId } });

                await Promise.all(orphans.map(async (row) => await ctx.db.delete("chatFileMetadata", row._id)));

                continue;
            }

            rows.push(
                chatFileExportRow({ createdAt: file._creationTime, fileId: file._id, filename: file.filename, hash: file.hash, mediaType: file.mediaType }),
            );
        }

        return { readBytes, rows };
    });

/** The file-to-chat links of the user's own chats (`chatFileThreads`, keyed by owner). */
export const eraseChatFileThreadsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const rows = await ctx.db
        .query("chatFileThreads")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);

    await Promise.all(rows.map((row) => ctx.db.delete("chatFileThreads", row._id)));

    return { hasMore: full(rows) };
};

/** The user's relationship rows, temporary threads and thread grants (held by them, or given on their threads). */
export const eraseThreadMetadataForUser = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const [relationships, temporaryThreads, threadAccess] = await Promise.all([
        ctx.db
            .query("threadRelationships")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .collect(),
        ctx.db
            .query("temporaryThreads")
            .withIndex("by_userId_expiresAt", (q) => q.eq("userId", userId))
            .collect(),
        // `.global()`: the grants this user HOLDS and the grants others hold on
        // this user's threads — the second set is orphaned once the threads go. From the primary: a replica that has
        // not seen a grant written just before would leave it behind.
        Promise.all([
            ctx.db.threadAccess.findMany({ consistency: "primary", where: { userId } }),
            ctx.db.threadAccess.findMany({ consistency: "primary", where: { ownerId: userId } }),
        ]).then(([held, given]) => [...held.page, ...given.page.filter((grant) => grant.userId !== userId)]),
    ]);

    await Promise.all([
        ...relationships.map((r) => ctx.db.delete("threadRelationships", r._id)),
        ...temporaryThreads.map((t) => ctx.db.delete("temporaryThreads", t._id)),
        ...threadAccess.map((a) => ctx.db.delete("threadAccess", a._id)),
    ]);
};

/** Organization shares of the user's chats one {@link eraseGrantRevisionsForUser} batch deletes (see {@link GRANT_REVISIONS_ERASED}). */
const ORG_SHARES_ERASED = 4;
/** Share cards (`share-card.ts`) of the user's chats one batch deletes, beside the shares. */
const SHARE_CARDS_ERASED = 3;

/**
 * Grant revisions each of {@link eraseGrantRevisionsForUser}'s two reads takes. The batch plans, within `GRANT_PAGE_STATEMENTS`:
 * 2 reads of revisions + their deletes at 2 statements each (`WRITE_STATEMENTS`), both sets; and the share erase beside them: 1 read
 * + ORG_SHARES_ERASED deletes at 2 statements each = 9; and the card erase: 1 read + SHARE_CARDS_ERASED deletes = 7. The revisions get
 * what is left: floor((32 - 2 - 9 - 7) / 4) = 3 per set, so 2 + 3 * 2 * 2 + 9 + 7 = 30 of 32.
 */
const GRANT_REVISIONS_ERASED = Math.floor(
    (GRANT_PAGE_STATEMENTS - 2 - (1 + WRITE_STATEMENTS * ORG_SHARES_ERASED) - (1 + WRITE_STATEMENTS * SHARE_CARDS_ERASED)) / (2 * WRITE_STATEMENTS),
);

/**
 * One batch of the grant revisions (`agent/grant-revision.ts`) of grants the user held or gave, and of the user's organization shares and share cards. They outlive the grants,
 * so a user shared on many chats has many: drained a batch at a time. Read from the primary: a short page ends the
 * erasure, and a lagging replica's short page would leave a revision written just before behind.
 */
export const eraseGrantRevisionsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const [{ page: held }, { page: given }, { page: shares }, { page: cards }] = await Promise.all([
        ctx.db.threadAccessRevisions.findMany({ consistency: "primary", limit: GRANT_REVISIONS_ERASED, where: { userId } }),
        ctx.db.threadAccessRevisions.findMany({ consistency: "primary", limit: GRANT_REVISIONS_ERASED, where: { ownerId: userId } }),
        // The user's chats shared with an organization (`org-share.ts`): a chat deleted for good already took its row, so this is the backstop.
        ctx.db.threadShares.findMany({ consistency: "primary", limit: ORG_SHARES_ERASED, where: { ownerId: userId } }),
        // The cards of the user's chats (`share-card.ts`), the same backstop: a title is the user's data.
        ctx.db.threadShareCards.findMany({ consistency: "primary", limit: SHARE_CARDS_ERASED, where: { ownerId: userId } }),
    ]);
    const rows = [...held, ...given.filter((row) => row.userId !== userId)];

    await Promise.all([
        ...rows.map(async (row) => await ctx.db.delete("threadAccessRevisions", row._id)),
        ...shares.map(async (row) => await ctx.db.delete("threadShares", row._id)),
        ...cards.map(async (row) => await ctx.db.delete("threadShareCards", row._id)),
    ]);

    return {
        hasMore:
            held.length >= GRANT_REVISIONS_ERASED ||
            given.length >= GRANT_REVISIONS_ERASED ||
            shares.length >= ORG_SHARES_ERASED ||
            cards.length >= SHARE_CARDS_ERASED,
    };
};

/** Share rows one {@link collectOrgSharesForExport} call reads (one D1 query), at most. */
export const ORG_SHARES_EXPORT_PAGE = 25;

/**
 * One page of the organization shares of the user's own chats (`org-share.ts`), for the account export: which chat is shared with
 * which organization, since when, and at what level. Never who the organization's members are. From the primary, a page at a time
 * until `continueCursor` is absent: a lagging replica's short page would end the export early. The cursor is the id of the last share
 * handled, and shares are read in id order, so a call that stopped on its byte cap loses none.
 */
export const collectOrgSharesForExport = internalQuery
    .input({
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        // What is left of the export section's read budget: the call stops reading once it has read this much (never more than the whole section's).
        maxBytes: v.optional(v.number()),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            continueCursor: v.optional(v.string()),
            // The whole share rows AND thread documents read, not what is exported: the action's read budget counts what was read.
            readBytes: v.number(),
            shares: v.array(
                v.object({
                    organizationId: v.string(),
                    orgPermission: v.literal("read"),
                    orgSharedAt: v.number(),
                    threadId: v.string(),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor, maxBytes, userId }, ctx }) => {
        // A thread document has no size limit of its own (title, summary, tags), so the row count cannot bound a call's reads: the bytes do.
        // The cap is the section's budget, and a call never reads past the whole section's (`ORG_SHARES_READ_BYTES`) whatever it is told.
        const cap = Math.min(maxBytes ?? ORG_SHARES_READ_BYTES, ORG_SHARES_READ_BYTES);
        const page = await ctx.db.threadShares.findMany({
            consistency: "primary",
            limit: ORG_SHARES_EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: { ownerId: userId, ...(cursor !== undefined && { _id: { gt: cursor as Id<"threadShares"> } }) },
        });

        // Only the shares that hold: a row whose marker is its thread's current one and names the organization the thread names. An
        // earlier share's row, still waiting for the sweep (`org-share.ts`), is not the owner's share any more. The threads are on this shard.
        const current: typeof page.page = [];
        let readSoFar = 0;
        let handled = 0;

        for (const row of page.page) {
            const thread = await ctx.db.get("threads", row.threadId);

            // The row and the whole document are read, so they count, kept or not.
            readSoFar += rowBytes(row) + rowBytes(thread);
            handled += 1;

            if (thread?.orgShareId === row.shareId && thread.orgSharedWith === row.organizationId) {
                current.push(row);
            }

            // Past the cap this call stops, with at least one share done (a single huge thread still makes progress); the next call resumes
            // after the last one handled.
            if (readSoFar >= cap) {
                break;
            }
        }

        const last = page.page[handled - 1];
        const more = handled < page.page.length || !page.isDone;

        return {
            continueCursor: more && last !== undefined ? (last._id as string) : undefined,
            // Every row handled and every thread READ counts against the action's budget (the caller adds this page's total), exported or not.
            readBytes: readSoFar,
            shares: current.map((row) => {
                return {
                    organizationId: row.organizationId,
                    orgPermission: row.orgPermission,
                    orgSharedAt: row.orgSharedAt,
                    threadId: row.threadId as string,
                };
            }),
        };
    });

/** Cards one {@link collectShareCardsForExport} call reads (one D1 query), at most: a card is a few fields and a title of at most `CARD_TITLE_MAX` (500) characters (2 KB even at 4 bytes each, so a page is about 50 KB), far below the action's read budget. */
export const SHARE_CARDS_EXPORT_PAGE = 25;

/**
 * One page of the share cards (`share-card.ts`) of the user's own chats, for the account export: the title and activity time kept
 * for the lists. From the primary, a page at a time until `continueCursor` is absent, in id order, so the cursor is the last id read.
 * `readBytes` is every row read, counted against the action's budget.
 */
export const collectShareCardsForExport = internalQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            cards: v.array(v.object({ lastActivityAt: v.number(), threadId: v.string(), title: v.optional(v.string()) })),
            continueCursor: v.optional(v.string()),
            readBytes: v.number(),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db.threadShareCards.findMany({
            consistency: "primary",
            limit: SHARE_CARDS_EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: { ownerId: userId, ...(cursor !== undefined && { _id: { gt: cursor as Id<"threadShareCards"> } }) },
        });
        const last = page.page.at(-1);

        return {
            cards: page.page.map((row) => {
                return { lastActivityAt: row.lastActivityAt, threadId: row.threadId as string, ...(row.title !== undefined && { title: row.title }) };
            }),
            continueCursor: !page.isDone && last !== undefined ? (last._id as string) : undefined,
            readBytes: page.page.reduce((total, row) => total + rowBytes(row), 0),
        };
    });

/** Grant revisions one {@link collectGrantRevisionsForExport} page reads (one D1 query). */
export const GRANT_REVISIONS_EXPORT_PAGE = 500;

/**
 * One page of the grant revisions (`agent/grant-revision.ts`) of grants the user held: which chat they were shared on,
 * and how often that grant was written. Never the revisions of grants on the user's own chats: those name the people
 * they shared with, which is their data, not the user's (the page export keeps to the same rule). From the primary, a
 * page at a time until `cursor` is `null`: a lagging replica's short page would end the export early.
 */
export const collectGrantRevisionsForExport = internalQuery
    .input({ cursor: v.optional(v.string()), userId: v.string() })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            revisions: v.array(v.object({ revision: v.number(), threadId: v.string() })),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const result = await ctx.db.threadAccessRevisions.findMany({
            consistency: "primary",
            ...(cursor !== undefined && { cursor }),
            limit: GRANT_REVISIONS_EXPORT_PAGE,
            where: { userId },
        });

        return {
            cursor: result.isDone ? null : result.continueCursor,
            // A count a merge is folding holds its tombstone (negated): the revision it stands for.
            revisions: result.page.map((row) => {
                return { revision: Math.abs(row.revision), threadId: row.threadId };
            }),
        };
    });

/** The most a stored grant-revision page can be: {@link GRANT_REVISIONS_EXPORT_PAGE} rows of a chat id and a count, with room. */
const GRANT_REVISIONS_PAGE_MAX_BYTES = 256 * 1024;

/**
 * One page of the grant revisions the user held ({@link collectGrantRevisionsForExport}), read in this action's own query and
 * stored at `key` (`export-pages.ts#grantRevisionsExportPageKey`); only its `next` cursor goes back to the workflow, so no step
 * result or dispatch body carries the rows. As `browser/gdpr.ts#storeBrowserExportPage`: nothing is stored once the run has
 * stopped (`usage/gdpr.ts#exportRunStopped`), and a page whose write ends after it stopped is deleted again.
 */
export const storeGrantRevisionsExportPage = internalAction
    .input({
        cursor: v.optional(v.string()),
        key: v.string(),
        runKey: v.string().max(MAX_LENGTH.key),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ next: v.optional(v.string()) }))
    .action(async ({ args: { cursor, key, runKey, userId }, ctx }) => {
        // Only ever under the user's own export prefix: a key anywhere else would write another account's object.
        if (!key.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "A grant revision page belongs under the user's own export prefix");
        }

        const stopIfRunStopped = async (): Promise<void> => {
            if ((await ctx.runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
                return;
            }

            await withDependency("file storage", () => ctx.storage.delete(key));

            throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
        };

        await stopIfRunStopped();

        const page = (await ctx.runQuery(internal.agent.gdpr.collectGrantRevisionsForExport, { ...(cursor !== undefined && { cursor }), userId })) as {
            cursor: string | null;
            revisions: { revision: number; threadId: string }[];
        };
        const blob = new Blob([JSON.stringify({ revisions: page.revisions })], { type: "application/json" });

        await withDependency("file storage", () =>
            ctx.storage.store(key, blob, {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: GRANT_REVISIONS_PAGE_MAX_BYTES,
            }),
        );

        await stopIfRunStopped();

        return page.cursor === null ? {} : { next: page.cursor };
    });

/**
 * One thread's follow-up suggestions, context summaries and invites, and the documents, decks and variable values made in it, whoever made
 * them (a collaborator's carry another id than the user's), one batch each. `true` when any batch came back
 * full. Not its grant revisions: the thread's delete purges them (`revokeThreadGrantsJob`), and
 * {@link eraseGrantRevisionsForUser} those of the user's chats, each within an invocation's D1 queries.
 */
export const eraseThreadSuggestionsAndInvites = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    const [suggestions, summaries, { page: invites }] = await Promise.all([
        ctx.db
            .query("followupSuggestions")
            .withIndex("by_thread", (q) => q.eq("threadId", threadId))
            .take(BATCH),
        ctx.db
            .query("threadContextSummaries")
            .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
            .take(BATCH),
        ctx.db.threadInvites.findMany({ limit: BATCH, where: { threadId } }),
    ]);

    await Promise.all([
        ...suggestions.map(async (row) => await ctx.db.delete("followupSuggestions", row._id)),
        ...summaries.map(async (row) => await ctx.db.delete("threadContextSummaries", row._id)),
        ...invites.map(async (row) => await ctx.db.delete("threadInvites", row._id)),
    ]);

    const made = [await deleteDocumentsOfThread(ctx, threadId), await deleteDecksOfThread(ctx, threadId), await deleteVariablesOfThread(ctx, threadId)];

    return full(suggestions) || full(summaries) || full(invites) || made.includes(false);
};

/** Invites one {@link eraseThreadInvitesForUser} batch takes, within the invocation's D1 statements: one read, then a write each. */
const INVITES_ERASED = Math.floor((GRANT_PAGE_STATEMENTS - 1) / WRITE_STATEMENTS);

/**
 * One batch of the chat invites that name the user in any way: to their own chats, made by them on another's, accepted by them, or sent to
 * their address. An invite outlives its use and its chat's grants, so the walk over the user's chats does not reach them all. One that
 * somebody else accepted on another's chat stays, without the user: a lock of that chat finds its former readers by it
 * (`notifications/locked-redact.ts`). From the primary, as {@link eraseGrantRevisionsForUser}.
 */
export const eraseThreadInvitesForUser = async (
    ctx: Pick<MutationCtx, "db">,
    { userEmail, userId }: { userEmail: string; userId: string },
): Promise<BatchResult> => {
    const invitedEmail = userEmail.trim().toLowerCase();
    const { page } = await ctx.db.threadInvites.findMany({
        consistency: "primary",
        limit: INVITES_ERASED,
        where: { OR: [{ ownerId: userId }, { invitedBy: userId }, { acceptedBy: userId }, ...(invitedEmail === "" ? [] : [{ invitedEmail }])] },
    });

    for (const invite of page) {
        const isAnothers = invite.acceptedBy !== undefined && invite.acceptedBy !== userId && invite.ownerId !== userId;

        await (isAnothers
            ? ctx.db.patch("threadInvites", invite._id, {
                  ...(invite.invitedBy === userId && { invitedBy: DELETED_USER_MARKER }),
                  ...(invite.invitedEmail === invitedEmail && { invitedEmail: "" }),
              })
            : ctx.db.delete("threadInvites", invite._id));
    }

    return { hasMore: page.length >= INVITES_ERASED };
};

/**
 * Every context summary and compaction the user owns, whichever thread holds it. The per-thread erase above runs before
 * the threads are deleted, so a compaction that finished in between left a row behind. This runs after the threads are
 * gone, when a write for them is refused (`finishThreadSummary` needs the thread), so nothing can be stored behind it.
 */
export const eraseThreadSummariesForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const rows = await ctx.db
        .query("threadContextSummaries")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);

    await Promise.all(rows.map(async (row) => await ctx.db.delete("threadContextSummaries", row._id)));

    return { hasMore: full(rows) };
};

/**
 * One page of the user's projects (`.global()`, read through the ORM facade), each with its rule files: marked, then
 * erased once the project rows are gone, as a project delete does, so a save after the erase finds no project and takes
 * its own back. No earlier step erases rule files: one stopped before this would leave live projects without them. A page is a few reads and at most three
 * writes per project, so an account with many projects never runs one transaction into the subrequest limit.
 *
 * Once the last page is gone, the user's rule files are erased by owner too: a round that failed after its project
 * rows went left their rows marked, and its retry no longer finds those projects; a failed project delete left some
 * too. No project of theirs is left then.
 */
export const eraseProjectsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const { page: projects } = await ctx.db.projects.findMany({ consistency: "primary", limit: RULE_FILE_ROWS_PER_PAGE, where: { userId } });
    const projectIds = projects.map((p) => p._id);

    await markProjectsRuleFilesErasing(ctx, projectIds);
    await Promise.all(projectIds.map((projectId) => ctx.db.delete("projects", projectId)));
    await eraseProjectsRuleFiles(ctx, projectIds);

    if (projects.length >= RULE_FILE_ROWS_PER_PAGE) {
        return { hasMore: true };
    }

    return await eraseProjectRuleFilesForUser(ctx, userId);
};

/** A workflow with no nodes: what a project's workflow becomes once its chat files are released. */
const EMPTY_WORKFLOW = { edges: [], nodes: [] };

/** The projects one round releases, so a large account stays inside one mutation. The next round picks up the rest. */
const PROJECTS_RELEASED_PER_ROUND = 20;

/**
 * The chat files the user's projects hold (image nodes and reference media), released while the owner still holds their grants: a file
 * is counted only while the owner holds a grant for it (`workflow/images.ts#countedWorkflowFileIds`), so this runs before
 * `eraseChatFileAccessForUser`. Once it does, nothing is counted and the release is a no-op. A project whose files are released has its
 * workflow emptied in the same write, so a retried round releases nothing twice. The project rows go in `eraseProjectsForUser`.
 */
export const releaseProjectImagesForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    let cursor: string | null = null;
    let released = 0;
    let more = true;

    while (more) {
        const page = (await ctx.db.projects.findMany({ consistency: "primary", cursor, limit: BATCH, where: { userId } })) as {
            continueCursor: string;
            isDone: boolean;
            page: Doc<"projects">[];
        };

        for (const project of page.page) {
            const { previous } = await countedWorkflowFileIds(ctx.db, userId, project.workflowContent, undefined);

            if (previous.length === 0) {
                continue;
            }

            await changeRefcount(ctx, previous, []);
            await patchRow(ctx.db, "projects", project, { workflowContent: EMPTY_WORKFLOW, workflowRevision: (project.workflowRevision ?? 0) + 1 });

            released += 1;

            if (released >= PROJECTS_RELEASED_PER_ROUND) {
                return { hasMore: true };
            }
        }

        more = !page.isDone;
        cursor = page.isDone ? null : page.continueCursor;
    }

    return { hasMore: false };
};

/** The user's thread passcodes. A passcode row is the hash of a lock on one of their threads: it goes with them. */
export const eraseThreadPasscodesForUser = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const passcodes = await ctx.db
        .query("threadPasscodes")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .collect();

    await Promise.all(passcodes.map((row) => ctx.db.delete("threadPasscodes", row._id)));
};

/** One batch of the user's documents, each after its versions. */
export const eraseDocumentsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const documents = await ctx.db
        .query("documents")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);

    // A pin names its document, so each document's pins go first (the chat module owns them). A document whose pins are not all gone yet
    // stays for the next round, so no single call deletes an unbounded pin set.
    const drained = await erasePinsNamingDocuments(ctx, documents);
    const ready = documents.filter((documentRow) => drained.has(documentRow._id));

    const hasMore = await deleteParentsWithChildren(
        ready,
        async (documentRow) =>
            await ctx.db
                .query("documentVersions")
                .withIndex("by_documentId_version", (q) => q.eq("documentId", documentRow._id))
                .take(BATCH),
        {
            child: (version) => ctx.db.delete("documentVersions", version._id),
            parent: (documentRow) => ctx.db.delete("documents", documentRow._id),
        },
    );

    return { hasMore: hasMore || ready.length < documents.length };
};
