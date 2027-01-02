import type { InferArgs } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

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
import { cancelModelRequests, modelRequestInFlight } from "./model-requests";
import { revokeOrgShare } from "./org-share";
import { endShareCard } from "./share-card";
import { revokeThreadGrants } from "./sharing";
import { omit } from "../lib/collections";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import { deleteStreamsPageForThreadId } from "./streams";
import { CLEANUP_RETRY } from "./thread-search-triggers";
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

            if (result.held) {
                throw new LunoraError(
                    "CONFLICT",
                    "A model request is still being sent for a chat of this user: the walk waits in the erasure workflow, not here.",
                );
            }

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

// The cursors and the order are what jobs scheduled by an older version carry; the walk reads from the start and none of them.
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
    /** A model request is still being sent for the chat the walk is at: no message of it went, and the caller asks again after a wait. */
    held: v.optional(v.boolean()),
    isDone: v.boolean(),
    messagesCursor: nullable(v.string()),
    streamOrder: v.optional(v.number()),
    streamsInProgress: v.optional(v.boolean()),
    threadInProgress: nullable(v.id("threads")),
    threadsCursor: nullable(v.string()),
};

type DeleteAllReturns = InferArgs<typeof deleteAllReturns>;

/** How long a chain of jobs waits before it asks again about a chat a model request is still being sent for (its claim lapses within minutes). */
const HELD_RETRY_MS = 60_000;

/** The walk as a chain of jobs. The account erasure drives its pages itself (`gdpr/workflows/deletion-workflow.ts`); this ends chains begun before that. */
export const _deleteAllForUserIdAsync = internalMutation
    .input(deleteAllArgs)
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => await deleteAllForUserIdAsyncHandler(ctx, args));

async function deleteAllForUserIdAsyncHandler(context: MutationContext, args: DeleteAllArgs): Promise<boolean> {
    const result = await deletePageForUserId(context, args);

    if (!result.isDone) {
        await runAfterWithRetry(
            context.scheduler,
            result.held ? HELD_RETRY_MS : 0,
            internal.agent.users._deleteAllForUserIdAsync,
            { ...omit(result, ["held", "isDone"]), userId: args.userId },
            CLEANUP_RETRY,
        );
    }

    return result.isDone;
}

export const _deletePageForUserId = internalMutation
    .input(deleteAllArgs)
    .output(v.from(v.object(deleteAllReturns)))
    .mutation(async ({ args, ctx }) => await deletePageForUserId(ctx, args));

async function deletePageForUserId(context: MutationContext, args: DeleteAllArgs): Promise<DeleteAllReturns> {
    let { threadInProgress } = args;
    let isStreamsInProgress: boolean = args.streamsInProgress ?? false;
    const at = (isDone: boolean, held?: true): DeleteAllReturns => {
        return { ...(held && { held }), isDone, messagesCursor: null, streamsInProgress: isStreamsInProgress, threadInProgress, threadsCursor: null };
    };

    // Phase 1: Get a thread to work on if we don't have one
    // Every page reads from the start, the chats as their messages: what a page visits is gone after it, and a cursor kept from the page before
    // skips what took a place ahead of it since (a chat archived or trashed, a message that finished). The walk is over once nothing is left.
    if (!threadInProgress) {
        const threads = await context.db
            .query("threads")
            .withIndex("by_user_and_status", (q) => q.eq("userId", args.userId))
            .order("desc")
            .paginate({
                cursor: null,
                numItems: 1,
            });
        const firstThread = threads.page[0];

        if (firstThread) {
            // Going from here on, so no request begins for it, and a request that began earlier is the last one: its claim lapses within
            // minutes. No message goes while it is being sent (`agent/model-requests.ts`); the walk is asked again once the caller has waited.
            if (firstThread.deletingAt === undefined) {
                await context.db.patch("threads", firstThread._id, { deletingAt: context.now });
            }

            if ((await modelRequestInFlight(context, firstThread._id)) !== null) {
                return at(false, true);
            }

            await cancelModelRequests(context, firstThread._id);

            threadInProgress = firstThread._id;
            isStreamsInProgress = false;
        } else {
            return at(true);
        }
    }

    // Phase 2: Delete messages for the current thread
    if (!isStreamsInProgress) {
        const messages = await context.db
            .query("messages")
            .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", threadInProgress!))
            .order("desc")
            .paginate({
                cursor: null,
                numItems: 100,
            });

        // One at a time: parallel deletes lose `chatFiles` refcount decrements.
        for (const m of messages.page) {
            await deleteMessage(context, m as unknown as Doc<"messages">);
        }

        if (messages.isDone) {
            isStreamsInProgress = true;
        }

        return at(false);
    }

    // Phase 3: Delete streams for the current thread
    const streamResult = await deleteStreamsPageForThreadId(context, { threadId: threadInProgress! });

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

    // A run that was ending while the chat's messages went can have saved one more.
    const lateMessage =
        threadDrained &&
        (await context.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadInProgress!))
            .first()) !== null;

    if (lateMessage) {
        isStreamsInProgress = false;
    } else if (threadDrained && !pinsBatch.hasMore && eventsGone && !claimsLeft) {
        await context.db.delete("threads", threadInProgress);
        // Grants and revisions written after the cascade erased this chat's (an invite accepted in between) go with it.
        // The cascade deleted its invites first; only an acceptance already past its invite check can land after this.
        // `shareEnded`: this call ended the organization share before the pin routes, and the chat is gone, so it is not read again.
        await revokeThreadGrants(context, threadInProgress!, { purge: true, shareEnded: true });
        threadInProgress = null;
        isStreamsInProgress = false;
    }

    return at(false);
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
