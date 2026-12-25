import type { InferArgs } from "lunorash/server";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx as MutationContext } from "../_generated/server";

/**
 * User-related operations for agent data.
 * Migrated from `@neore/backend-agent` component.
 */
import { nullable, paginationOptionsValidator } from "../lib/validators";
import { stream } from "../lib/streams";
import { deleteFollowRowsOfThread } from "../chat/follows/functions";
import { ERASE_DRAIN_ROWS, eraseThreadPinsAndRoutesBatch } from "../chat/gdpr";
import { deleteMcpEventsOfThread } from "../public-api/events-log";
import { deleteMessage } from "./messages";
import { revokeOrgShare } from "./org-share";
import { endShareCard } from "./share-card";
import { revokeThreadGrants } from "./sharing";
import { deleteStreamsPageForThreadId } from "./streams";
import { vPaginationResult } from "./validators";
import { tombstoneStartClaimsOfThread } from "../chat/start-claim";
// Note: it only searches for users with threads
export const listUsersWithThreads = internalQuery
    .input({
        paginationOpts: paginationOptionsValidator,
    })
    .output(v.from(vPaginationResult(v.string())))
    .query(async ({ args, ctx }) => {
        const results = await stream(ctx.db)
            .query<Doc<"threads">>("threads")
            .withIndex("by_user_and_status", (q) => q.gt("userId", ""))
            .distinct<Doc<"threads">>(["userId"])
            .paginate(args.paginationOpts);

        return {
            ...results,
            page: results.page.map((t) => t.userId).filter((t): t is string => !!t),
        };
    });

export const deleteAllForUserId = internalAction
    .input({ userId: v.string() })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        let threadsCursor = null;
        let threadInProgress = null;
        let messagesCursor = null;
        let isStreamsInProgress = false;
        let streamOrder;
        let deltaCursor;
        let isDone = false;

        while (!isDone) {
            const result: DeleteAllReturns = await ctx.runMutation(internal.agent.users._deletePageForUserId, {
                deltaCursor,
                messagesCursor,
                streamOrder,
                streamsInProgress: isStreamsInProgress,
                threadInProgress,
                threadsCursor,
                userId: args.userId,
            });

            messagesCursor = result.messagesCursor;
            threadInProgress = result.threadInProgress;
            threadsCursor = result.threadsCursor;
            isStreamsInProgress = result.streamsInProgress ?? false;
            streamOrder = result.streamOrder;
            deltaCursor = result.deltaCursor;
            isDone = result.isDone;
        }

        // Declared `.output(v.null())`; return it rather than falling off the
        // end, which yields `undefined` and does not match the contract.
        return null;
    });

export const deleteAllForUserIdAsync = internalMutation
    .input({
        userId: v.string(),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const isDone = await deleteAllForUserIdAsyncHandler(ctx, {
            deltaCursor: undefined,
            messagesCursor: null,
            streamOrder: undefined,
            streamsInProgress: false,
            threadInProgress: null,
            threadsCursor: null,
            userId: args.userId,
        });

        return isDone;
    });

const deleteAllArgs = {
    deltaCursor: v.optional(v.string()),
    messagesCursor: nullable(v.string()),
    streamOrder: v.optional(v.number()),
    streamsInProgress: v.optional(v.boolean()),
    threadInProgress: nullable(v.id("threads")),
    threadsCursor: nullable(v.string()),
    userId: v.string(),
};

type DeleteAllArgs = InferArgs<typeof deleteAllArgs>;
const deleteAllReturns = {
    deltaCursor: v.optional(v.string()),
    isDone: v.boolean(),
    messagesCursor: nullable(v.string()),
    streamOrder: v.optional(v.number()),
    streamsInProgress: v.optional(v.boolean()),
    threadInProgress: nullable(v.id("threads")),
    threadsCursor: nullable(v.string()),
};

type DeleteAllReturns = InferArgs<typeof deleteAllReturns>;

export const _deleteAllForUserIdAsync = internalMutation
    .input(deleteAllArgs)
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => await deleteAllForUserIdAsyncHandler(ctx, args));

async function deleteAllForUserIdAsyncHandler(context: MutationContext, args: DeleteAllArgs): Promise<boolean> {
    const result = await deletePageForUserId(context, args);

    if (!result.isDone) {
        await context.scheduler.runAfter(0, internal.agent.users._deleteAllForUserIdAsync, {
            deltaCursor: result.deltaCursor,
            messagesCursor: result.messagesCursor,
            streamOrder: result.streamOrder,
            streamsInProgress: result.streamsInProgress ?? false,
            threadInProgress: result.threadInProgress,
            threadsCursor: result.threadsCursor,
            userId: args.userId,
        });
    }

    return result.isDone;
}

export const _deletePageForUserId = internalMutation
    .input(deleteAllArgs)
    .output(v.from(v.object(deleteAllReturns)))
    .mutation(async ({ args, ctx }) => await deletePageForUserId(ctx, args));

async function deletePageForUserId(context: MutationContext, args: DeleteAllArgs): Promise<DeleteAllReturns> {
    let { threadInProgress } = args;
    let { threadsCursor } = args;
    let { messagesCursor } = args;
    let isStreamsInProgress: boolean = args.streamsInProgress ?? false;
    let { streamOrder } = args;
    let { deltaCursor } = args;

    // Phase 1: Get a thread to work on if we don't have one
    // Asked for by the thread alone: the page that holds the last chat has no cursor after it, so a missing cursor says nothing about the chat
    // in progress. Once that one is gone the read starts over and finds none left.
    if (!threadInProgress) {
        const threads = await context.db
            .query("threads")
            .withIndex("by_user_and_status", (q) => q.eq("userId", args.userId))
            .order("desc")
            .paginate({
                cursor: args.threadsCursor ?? null,
                numItems: 1,
            });

        threadsCursor = threads.continueCursor;
        const firstThread = threads.page[0];

        if (firstThread) {
            threadInProgress = firstThread._id;
            messagesCursor = null;
            isStreamsInProgress = false;
            streamOrder = undefined;
            deltaCursor = undefined;
        } else {
            return {
                deltaCursor,
                isDone: true,
                messagesCursor,
                streamOrder,
                streamsInProgress: isStreamsInProgress,
                threadInProgress,
                threadsCursor,
            };
        }
    }

    // Phase 2: Delete messages for the current thread
    if (!isStreamsInProgress) {
        const messages = await context.db
            .query("messages")
            .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", threadInProgress!))
            .order("desc")
            .paginate({
                cursor: args.messagesCursor,
                numItems: 100,
            });

        // One at a time: parallel deletes lose `chatFiles` refcount decrements.
        for (const m of messages.page) {
            await deleteMessage(context, m as unknown as Doc<"messages">);
        }

        if (messages.isDone) {
            isStreamsInProgress = true;
            messagesCursor = null;
            streamOrder = undefined;
            deltaCursor = undefined;
        } else {
            messagesCursor = messages.continueCursor;
        }

        return {
            deltaCursor,
            isDone: false,
            messagesCursor,
            streamOrder,
            streamsInProgress: isStreamsInProgress,
            threadInProgress,
            threadsCursor,
        };
    }

    // Phase 3: Delete streams for the current thread
    const streamResult = await deleteStreamsPageForThreadId(context, {
        deltaCursor,
        streamOrder,
        threadId: threadInProgress!,
    });

    // The thread's follow rows go first, one batch per call; the pins and routes to it go next, one batch per call too, and the thread
    // goes once none of those are left (`chat/gdpr.ts`: a collaborator's pins are stored on this shard).
    const threadDrained = streamResult.isDone && (await deleteFollowRowsOfThread(context, threadInProgress!));
    // The chat's organization share ends first, on every call that reaches this point (a no-op with no read once the field is gone), and
    // the pin routes take what is left of the call's global budget (a delete counts two statements): the two share the Worker's 50.
    // No history row: an erased account's rows are pseudonymised by the erase step (`sharing-history/gdpr.ts`), not added to here.
    const shareStatements = threadDrained
        ? (await revokeOrgShare(context, threadInProgress!, { record: false })) + (await endShareCard(context, threadInProgress!))
        : 0;
    const pinsBatch = threadDrained
        ? await eraseThreadPinsAndRoutesBatch(context, threadInProgress!, { rows: ERASE_DRAIN_ROWS - Math.ceil(shareStatements / 2) })
        : { hasMore: true };
    // The thread's Events go with it (`public-api/events-log.ts`), one batch per call, as its follow rows and pins do.
    const eventsGone = threadDrained && !pinsBatch.hasMore && (await deleteMcpEventsOfThread(context, args.userId, threadInProgress!));

    // Its saved send claims lose their thread and message ids, a batch per call, before the thread goes (`chat/start-claim.ts`).
    const claimsLeft = threadDrained && !pinsBatch.hasMore && eventsGone && (await tombstoneStartClaimsOfThread(context, threadInProgress!));

    if (threadDrained && !pinsBatch.hasMore && eventsGone && !claimsLeft) {
        await context.db.delete("threads", threadInProgress);
        // Grants and revisions written after the cascade erased this chat's (an invite accepted in between) go with it.
        // The cascade deleted its invites first; only an acceptance already past its invite check can land after this.
        // `shareEnded`: this call ended the organization share before the pin routes, and the chat is gone, so it is not read again.
        await revokeThreadGrants(context, threadInProgress!, { purge: true, shareEnded: true });
        threadInProgress = null;
        messagesCursor = null;
        isStreamsInProgress = false;
        streamOrder = undefined;
        deltaCursor = undefined;
    } else {
        streamOrder = streamResult.streamOrder;
        deltaCursor = streamResult.deltaCursor;
    }

    return {
        deltaCursor,
        isDone: false,
        messagesCursor,
        streamOrder,
        streamsInProgress: isStreamsInProgress,
        threadInProgress,
        threadsCursor,
    };
}

export const getThreadUserId = internalQuery
    .input({
        threadId: v.id("threads"),
    })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        return thread?.userId ?? null;
    });
