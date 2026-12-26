/**
 * What a person wrote in other people's chats, once their account goes: the words stay, because they are part of somebody else's chat, and
 * nothing in the row says whose they were (`DELETED_USER_MARKER`; the clients show "Deleted user").
 *
 * A shared chat lives on its owner's shard, with everything its collaborators write and run there. Two ways lead back to it:
 * - the account erasure follows the invites the person accepted ({@link pseudonymiseAuthorOnOwnerShards}); an invite outlives the access it gave;
 * - once a day each shard in use looks for authors that have no account any more ({@link sweepGoneAuthors}): one erased before the erasure did
 *   this, or a row written after its last pass.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { handOverBrowserSessions } from "../browser/gdpr";
import { eraseRequestsStartedBy, erasePersistentStreamsForUser, pseudonymisePresentationsOf } from "../chat/gdpr";
import { withoutRunBy } from "../chat/lib/media-run-stamp";
import type { BatchResult } from "../gdpr/batch";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { SWEEP_CALL_BUDGET } from "../gdpr/owner-sweep";
import { claimOnce } from "../lib/claim-once";
import { callOnShard } from "../lib/cross-shard";
import { patchRow } from "../lib/patch";
import { currentUserShard } from "../lib/shard-context";
import { mergedGuestTarget } from "../lib/shard-routes";
import { MAX_LENGTH } from "../lib/validators";
import { eraseThreadVariablesForUser } from "../prompts/gdpr";
import { handOverSandboxSessions } from "../sandbox/gdpr";
import { eraseSkillInvocationsForUser } from "../skills/gdpr";
import { withoutConnectorStates } from "./connector-state-shape";
import { eraseStreamingMessagesForUser } from "./gdpr";
import { deleteVectorRow } from "./table-writes";
import { STOPPED_RUN_SETTLE_MS } from "./thread-streaming";
import type { VectorTableName } from "./vector/tables";

const rowBytes = (row: unknown): number => new TextEncoder().encode(JSON.stringify(row)).byteLength;

/** Messages read at once, and the bytes one batch rewrites before it leaves the rest to the next: a row reaches 2 MB, a transaction reads 32. */
const MESSAGES_PER_READ = 4;
const MESSAGE_BATCH_BYTES = 8 * 1024 * 1024;

/** Takes the person out of one message: their id, the mask, the words kept for their own prompt search, and what only they were shown. */
const pseudonymiseMessage = async (ctx: MutationCtx, row: Doc<"messages">, userId: string): Promise<void> => {
    if (row.embeddingId) {
        await deleteVectorRow(ctx.db, row.embeddingId as Id<VectorTableName>);
    }

    await patchRow(ctx.db, "messages", row, {
        embeddingId: undefined,
        // The marker, never unset: the row still holds placeholders, and a row with no mask owner is shown as it is stored.
        ...(row.maskOwner === userId && { maskOwner: DELETED_USER_MARKER }),
        ...(row.providerMetadata !== undefined && { providerMetadata: withoutConnectorStates(withoutRunBy(row.providerMetadata)) }),
        retrievedMemories: undefined,
        typedText: undefined,
        userId: DELETED_USER_MARKER,
    });
};

/** Rewrites the rows `read` answers, a few at a time and always from the start: a rewritten row has left the range. */
const rewriteAll = async (read: () => Promise<Doc<"messages">[]>, rewrite: (row: Doc<"messages">) => Promise<void>): Promise<BatchResult> => {
    let bytes = 0;

    while (bytes < MESSAGE_BATCH_BYTES) {
        const rows = await read();

        for (const row of rows) {
            bytes += rowBytes(row);
            await rewrite(row);
        }

        if (rows.length < MESSAGES_PER_READ) {
            return { hasMore: false };
        }
    }

    return { hasMore: true };
};

const pseudonymiseMessages = async (ctx: MutationCtx, userId: string): Promise<BatchResult> =>
    await rewriteAll(
        async () =>
            await ctx.db
                .query("messages")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .take(MESSAGES_PER_READ),
        async (row) => {
            await pseudonymiseMessage(ctx, row, userId);
        },
    );

/** The person's mask on rows that are somebody else's: the owner's edit of a masked prompt keeps it (`branches.ts#saveEditedSibling`). */
const pseudonymiseMasks = async (ctx: MutationCtx, userId: string): Promise<BatchResult> =>
    await rewriteAll(
        async () =>
            await ctx.db
                .query("messages")
                .withIndex("by_maskOwner", (q) => q.eq("maskOwner", userId))
                .take(MESSAGES_PER_READ),
        async (row) => {
            await ctx.db.patch("messages", row._id, { maskOwner: DELETED_USER_MARKER });
        },
    );

/** The canvas documents their replies made in the chat, and the versions they wrote: part of the chat, as the messages are. */
const pseudonymiseDocuments = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const documents = await ctx.db
        .query("documents")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(MESSAGES_PER_READ);
    const versions = await ctx.db
        .query("documentVersions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(MESSAGES_PER_READ);

    for (const row of documents) {
        await ctx.db.patch("documents", row._id, { userId: DELETED_USER_MARKER });
    }

    for (const row of versions) {
        await ctx.db.patch("documentVersions", row._id, { userId: DELETED_USER_MARKER });
    }

    return { hasMore: documents.length === MESSAGES_PER_READ || versions.length === MESSAGES_PER_READ };
};

/** One step after the other, each to its end before the next begins, so one call is one bounded batch. */
const STEPS: ReadonlyArray<(ctx: MutationCtx, userId: string, ownerId: string) => Promise<BatchResult>> = [
    // What their runs left beside the messages: nobody reads it once the reply is saved.
    erasePersistentStreamsForUser,
    eraseStreamingMessagesForUser,
    eraseRequestsStartedBy,
    // A chat's live browser and computer are whoever's turn it is: they become the owner's. The ended ones go.
    handOverBrowserSessions,
    handOverSandboxSessions,
    eraseSkillInvocationsForUser,
    eraseThreadVariablesForUser,
    pseudonymiseDocuments,
    pseudonymisePresentationsOf,
    pseudonymiseMessages,
    pseudonymiseMasks,
];

/** One batch of everything on `ownerId`'s shard that names `userId` as the author of something in its chats. Never for the owner. */
export const pseudonymiseAuthorBatch = async (ctx: MutationCtx, userId: string, ownerId: string): Promise<BatchResult> => {
    for (const step of STEPS) {
        const { hasMore } = await step(ctx, userId, ownerId);

        if (hasMore) {
            return { hasMore };
        }
    }

    return { hasMore: false };
};

/** Live replies one call names: a person has one or two running. */
const LIVE_PER_CALL = 5;

/**
 * {@link pseudonymiseAuthorBatch} on a chat owner's shard, for {@link pseudonymiseAuthorOnOwnerShards}. Nothing is touched while a reply of the
 * person runs there, which it names to be stopped, nor while a stopped one still saves the words it owed (`isSettling`): the run learns of its
 * stop from its stream, so one taken away before then would go on, and leave an empty reply.
 */
export const pseudonymiseAuthorOnShard = internalMutation
    .input({ ownerId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean(), isSettling: v.boolean(), live: v.array(v.object({ messageId: v.string(), threadId: v.string() })) }))
    .mutation(async ({ args: { ownerId, userId }, ctx }) => {
        const { page: live } = await ctx.db.persistentStreams.findMany({
            limit: LIVE_PER_CALL,
            where: { status: { in: ["pending", "streaming"] }, userId },
        });

        if (live.length > 0) {
            return {
                hasMore: true,
                isSettling: false,
                live: live.map(({ messageId, threadId }) => {
                    return { messageId, threadId };
                }),
            };
        }

        const { page: settling } = await ctx.db.persistentStreams.findMany({ limit: 1, where: { stoppedAt: { gt: ctx.now - STOPPED_RUN_SETTLE_MS }, userId } });

        if (settling.length > 0) {
            return { hasMore: false, isSettling: true, live: [] };
        }

        return { ...(await pseudonymiseAuthorBatch(ctx, userId, ownerId)), isSettling: false, live: [] };
    });

/** Accepted invites one action reads: each names up to two ids on one owner's shard, and each pair costs at least one of its calls. */
const JOINED_PER_ACTION = 10;

/**
 * The chats of others the account joined, a page of accepted invites at a time, with every id its rows there can carry: the account's own, and
 * that of the guest it was when it accepted. A person writes in another's chat only by an invite (`chat/sharing.ts#acceptThreadInvite`).
 */
export const listJoinedChats = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), limit: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ authorId: v.string(), ownerId: v.string() })),
        }),
    )
    .query(async ({ args: { cursor, limit, userId }, ctx }) => {
        const result = await ctx.db.threadInvites.findMany({ consistency: "primary", cursor: cursor ?? undefined, limit, where: { acceptedBy: userId } });
        const joined = new Map<string, { authorId: string; ownerId: string }>();

        for (const { acceptedAs, ownerId } of result.page) {
            // Their own chats go with their account.
            if (!ownerId || ownerId === userId) {
                continue;
            }

            for (const authorId of [userId, acceptedAs ?? userId]) {
                joined.set(`${ownerId}:${authorId}`, { authorId, ownerId });
            }
        }

        return { continueCursor: result.continueCursor ?? null, isDone: result.isDone, page: [...joined.values()] };
    });

/**
 * One page of the owner shards the person wrote on, for the deletion workflow, which passes `cursor` back in. Out of calls, it answers the same
 * page again: what it finished there costs one call to pass. `isSettling`: a shard was left as it is, for a reply that was just stopped there;
 * the workflow comes back for it.
 */
export const pseudonymiseAuthorOnOwnerShards = internalAction
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), hasMore: v.boolean(), isSettling: v.boolean() }))
    .action(async ({ args: { cursor, userId }, ctx }) => {
        const joined = await ctx.runQuery(internal.agent.deleted_authors.listJoinedChats, { cursor, limit: JOINED_PER_ACTION, userId });
        // The read above is the first.
        let calls = 1;
        let isAnySettling = false;

        for (const { authorId, ownerId } of joined.page) {
            let more = true;

            while (more) {
                // Room for this batch and for the stops it can ask for.
                if (calls + 1 + LIVE_PER_CALL > SWEEP_CALL_BUDGET) {
                    return { cursor, hasMore: true, isSettling: isAnySettling };
                }

                const { hasMore, isSettling, live } = await callOnShard(
                    internal.agent.deleted_authors.pseudonymiseAuthorOnShard,
                    { ownerId, userId: authorId },
                    { shardKey: ownerId },
                );

                calls += 1;

                for (const { messageId, threadId } of live) {
                    await callOnShard(
                        internal.chat.streaming.persistent.library.stopActiveForThread,
                        { messageId, onlyNamed: true, threadId },
                        { shardKey: ownerId },
                    );
                    calls += 1;
                }

                isAnySettling ||= isSettling;
                more = hasMore;
            }
        }

        return { cursor: joined.isDone ? null : joined.continueCursor, hasMore: !joined.isDone, isSettling: isAnySettling };
    });

/** Whether `userId` is an account that is gone, and not a guest who lives on as another account. */
const isGoneAuthor = async (ctx: MutationCtx, userId: string): Promise<boolean> => {
    const accountExists = async (id: string): Promise<boolean> =>
        (await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", id) } })) !== null;

    if ((await accountExists(userId)) || (await mergedGuestTarget(ctx, userId)) !== null) {
        return false;
    }

    const [invite, route] = await Promise.all([
        ctx.db.threadInvites.findFirst({ consistency: "primary", where: { acceptedAs: userId } }),
        ctx.db.startClaimRoutes.findFirst({ consistency: "primary", where: { userId } }),
    ]);

    for (const now of [invite?.acceptedBy, route?.accountId]) {
        if (now !== undefined && now !== userId && (await accountExists(now))) {
            return false;
        }
    }

    return true;
};

/** People one job looks up: up to seven D1 reads each, within the invocation's statements. */
const PEOPLE_PER_JOB = 6;

/** The next person after `after`, in the order of the ids, whom a message names as its author, or as the one whose terms mask it. */
const nextNamed = async (ctx: MutationCtx, by: "author" | "mask", after: string): Promise<string | undefined> => {
    const messages = ctx.db.query("messages");
    const row = await (
        by === "author" ? messages.withIndex("by_userId", (q) => q.gt("userId", after)) : messages.withIndex("by_maskOwner", (q) => q.gt("maskOwner", after))
    ).first();

    return by === "author" ? row?.userId : row?.maskOwner;
};

/** One stretch of the people this shard's messages name, authors first and then masks, from `after`. Safe to repeat: a rewritten row names nobody. */
export const pseudonymiseGoneAuthors = internalMutation
    .input({ after: v.optional(v.string().max(MAX_LENGTH.id)), by: v.optional(v.union(v.literal("author"), v.literal("mask"))) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const ownerId = currentUserShard();

        if (ownerId === undefined) {
            return null;
        }

        let by = args.by ?? "author";
        let after = args.after ?? "";

        for (let looked = 0; looked < PEOPLE_PER_JOB; looked += 1) {
            const userId = await nextNamed(ctx, by, after);

            if (userId === undefined) {
                if (by === "mask") {
                    return null;
                }

                by = "mask";
                after = "";

                continue;
            }

            if (userId !== ownerId && userId !== DELETED_USER_MARKER && (await isGoneAuthor(ctx, userId))) {
                const { hasMore } = await pseudonymiseAuthorBatch(ctx, userId, ownerId);

                // One batch a transaction: the next job looks again at the same person, or goes on past them.
                await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, { after: hasMore ? after : userId, by });

                return null;
            }

            after = userId;
        }

        await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, { after, by });

        return null;
    });

const DAY_MS = 24 * 60 * 60 * 1000;

/** Once a day per shard in use (`lib/shard-housekeeping.ts`: one idle for a month waits until its owner is back), queues {@link pseudonymiseGoneAuthors}. */
export const sweepGoneAuthors = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const ownerId = currentUserShard();

        if (ownerId !== undefined && (await claimOnce(ctx, "gone-authors", ownerId, DAY_MS, ownerId))) {
            await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, {});
        }

        return null;
    });
