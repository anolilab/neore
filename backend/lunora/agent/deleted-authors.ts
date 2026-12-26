/**
 * What a person wrote in other people's chats, once their account goes: the words stay, because they are part of somebody else's chat, and
 * nothing in the row says whose they were (`DELETED_USER_MARKER`; the clients show "Deleted user").
 *
 * A shared chat lives on its owner's shard, with everything its collaborators write and run there. Two ways lead back to it:
 * - the account erasure follows the invites the person accepted ({@link pseudonymiseAuthorOnOwnerShards}); an invite outlives the access it gave;
 * - once a day each shard looks for authors that have no account any more ({@link sweepGoneAuthors}): one erased before the erasure did this, a
 *   copy the owner made of a chat whose invites went with it, a reply that settled after the last sweep.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { eraseBrowserDataForUser } from "../browser/gdpr";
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
import { eraseSandboxSessionsForUser } from "../sandbox/gdpr";
import { eraseSkillInvocationsForUser } from "../skills/gdpr";
import { withoutConnectorStates } from "./connector-state-shape";
import { eraseStreamingMessagesForUser } from "./gdpr";
import { deleteVectorRow } from "./table-writes";
import type { VectorTableName } from "./vector/tables";

const rowBytes = (row: unknown): number => new TextEncoder().encode(JSON.stringify(row)).byteLength;

/** Messages read at once, and the bytes one batch rewrites before it leaves the rest to the next: a row reaches 2 MB, a transaction reads 32. */
const MESSAGES_PER_READ = 4;
const MESSAGE_BATCH_BYTES = 8 * 1024 * 1024;

/** Rows of one turn that can hold the words of the person's masked prompt: the prompt, its edits, and the replies beside them. */
const TURN_ROWS = 50;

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

const pseudonymiseMessages = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    let bytes = 0;

    while (bytes < MESSAGE_BATCH_BYTES) {
        // From the start each time: a rewritten row has left the range.
        const rows = await ctx.db
            .query("messages")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(MESSAGES_PER_READ);

        for (const row of rows) {
            bytes += rowBytes(row);
            await pseudonymiseMessage(ctx, row, userId);

            if (row.maskOwner !== userId) {
                continue;
            }

            // The owner's edit of a masked prompt is the owner's row and keeps the mask, beside the original (`branches.ts#saveEditedSibling`).
            const turn = await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", row.threadId).eq("order", row.order))
                .take(TURN_ROWS);

            for (const sibling of turn) {
                bytes += rowBytes(sibling);

                if (sibling.maskOwner === userId) {
                    await ctx.db.patch("messages", sibling._id, { maskOwner: DELETED_USER_MARKER });
                }
            }
        }

        if (rows.length < MESSAGES_PER_READ) {
            return { hasMore: false };
        }
    }

    return { hasMore: true };
};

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
const STEPS: ReadonlyArray<(ctx: MutationCtx, userId: string) => Promise<BatchResult>> = [
    // What their runs left beside the messages: nobody reads it once the reply is saved.
    erasePersistentStreamsForUser,
    eraseStreamingMessagesForUser,
    eraseRequestsStartedBy,
    eraseBrowserDataForUser,
    eraseSandboxSessionsForUser,
    eraseSkillInvocationsForUser,
    eraseThreadVariablesForUser,
    pseudonymiseDocuments,
    pseudonymisePresentationsOf,
    pseudonymiseMessages,
];

/** One batch of everything on this shard that names `userId` as the author of something in its owner's chats. Never for the shard's owner. */
export const pseudonymiseAuthorBatch = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    for (const step of STEPS) {
        const { hasMore } = await step(ctx, userId);

        if (hasMore) {
            return { hasMore };
        }
    }

    return { hasMore: false };
};

/** Live replies one call names: a person has one or two running. */
const LIVE_PER_CALL = 5;

/**
 * {@link pseudonymiseAuthorBatch} on a chat owner's shard, for {@link pseudonymiseAuthorOnOwnerShards}. While a reply of the person still runs
 * there it does nothing and names it: a run stopped first settles its row and its chat, one whose stream is taken from under it leaves the
 * chat running.
 */
export const pseudonymiseAuthorOnShard = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean(), live: v.array(v.object({ messageId: v.string(), threadId: v.string() })) }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const { page } = await ctx.db.persistentStreams.findMany({
            limit: LIVE_PER_CALL,
            where: { status: { in: ["pending", "streaming"] }, userId },
        });

        if (page.length > 0) {
            return {
                hasMore: true,
                live: page.map(({ messageId, threadId }) => {
                    return { messageId, threadId };
                }),
            };
        }

        return { ...(await pseudonymiseAuthorBatch(ctx, userId)), live: [] };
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
 * page again: what it finished there costs one call to pass.
 */
export const pseudonymiseAuthorOnOwnerShards = internalAction
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), hasMore: v.boolean() }))
    .action(async ({ args: { cursor, userId }, ctx }) => {
        const joined = await ctx.runQuery(internal.agent.deleted_authors.listJoinedChats, { cursor, limit: JOINED_PER_ACTION, userId });
        // The read above is the first.
        let calls = 1;

        for (const { authorId, ownerId } of joined.page) {
            let more = true;

            while (more) {
                // Room for this batch and for the stops it can ask for.
                if (calls + 1 + LIVE_PER_CALL > SWEEP_CALL_BUDGET) {
                    return { cursor, hasMore: true };
                }

                const { hasMore, live } = await callOnShard(
                    internal.agent.deleted_authors.pseudonymiseAuthorOnShard,
                    { userId: authorId },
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

                more = hasMore;
            }
        }

        return { cursor: joined.isDone ? null : joined.continueCursor, hasMore: !joined.isDone };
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

/** Authors one job looks up: up to seven D1 reads each, within the invocation's statements. */
const AUTHORS_PER_JOB = 6;

/** One stretch of the distinct authors on this shard, in the order of their ids, from `after`. Safe to repeat: a rewritten row names nobody. */
export const pseudonymiseGoneAuthors = internalMutation
    .input({ after: v.optional(v.string().max(MAX_LENGTH.id)) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const ownerId = currentUserShard();

        if (ownerId === undefined) {
            return null;
        }

        let after = args.after ?? "";

        for (let looked = 0; looked < AUTHORS_PER_JOB; looked += 1) {
            const next = await ctx.db
                .query("messages")
                .withIndex("by_userId", (q) => q.gt("userId", after))
                .first();

            if (next?.userId === undefined) {
                return null;
            }

            const authorId = next.userId;

            if (authorId !== ownerId && authorId !== DELETED_USER_MARKER && (await isGoneAuthor(ctx, authorId))) {
                const { hasMore } = await pseudonymiseAuthorBatch(ctx, authorId);

                // One batch a transaction: the next job looks again at the same author, or goes on past it.
                await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, { after: hasMore ? after : authorId });

                return null;
            }

            after = authorId;
        }

        await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, { after });

        return null;
    });

const DAY_MS = 24 * 60 * 60 * 1000;

/** Once a day per shard (`lib/shard-housekeeping.ts`), queues {@link pseudonymiseGoneAuthors}. */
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
