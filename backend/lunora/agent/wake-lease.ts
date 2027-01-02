/**
 * Whether a wake holds a thread: a pull request watch's (`source-control/pr-watch-wake-lease.ts`) or a background command's
 * (`devices/lib/wake-lease.ts`). Kept apart from the wakes themselves so the thread lock (`agent/thread-lock.ts`) can read it without
 * loading the agent run.
 *
 * The lock refuses while a lease on the thread is held, and the job's last check before the model (`beginWatchWake`, `beginCommandWake`)
 * refuses a locked thread in the same transaction that charges the round: either the lock commits first and no turn starts, or the turn is
 * already claimed and the lock waits, the way a title or follow-up model request is dispatched (`agent/thread-title.ts`).
 * The same lease keeps a second claim off a thread another wake's turn is running in.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { commandWakeHeld } from "../devices/lib/wake-lease";
import { watchWakeLeaseHeld } from "../source-control/pr-watch-wake-lease";

/**
 * Whether a wake holds the thread at `now`: a background command's, or a lease on a link of the thread other than `exceptLinkId`.
 * A read that fails throws, and the caller's lock, delete or claim does not go ahead.
 */
export const wakeLeaseHeld = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    threadId: Id<"threads">,
    now: number,
    exceptLinkId?: Id<"pullRequestThreads">,
): Promise<boolean> => (await commandWakeHeld(ctx, userId, threadId, now)) || (await watchWakeLeaseHeld(ctx, userId, threadId, now, exceptLinkId));

/**
 * Whether a wake lease is held on the thread now: asked by a reply before it writes anything, so the reply waits (`chat/http.ts`). It keys
 * on the THREAD: the lease sits on the owner's link, so it is looked up under the thread's owner, whoever is replying (a collaborator
 * included), as the lock and the delete do.
 */
export const wakeLeaseHeldFor = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        return thread?.userId !== undefined && (await wakeLeaseHeld(ctx, thread.userId, args.threadId, ctx.now));
    });

/**
 * Refuses, before anything is written, a change that would make a chat shared (a new grant, public visibility, a group chat) while a
 * wake turn holds it: the wake publishes pull request text in the chat, which a reader added now could see. The same held-lease check the
 * lock, the delete and the reply use.
 */
export const refuseWhileWaking = async (ctx: Pick<QueryCtx, "db"> & { now: number }, userId: string, threadId: Id<"threads">): Promise<void> => {
    if (await wakeLeaseHeld(ctx, userId, threadId, ctx.now)) {
        throw new LunoraError("CONFLICT", "This chat is being woken. Try again in a moment.");
    }
};
