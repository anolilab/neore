/**
 * Whether the woken turn of a background command holds a chat (`wake.ts`): the call that started the command keeps
 * `wakeLeaseUntil` from the claim until the turn ends. Read as the pull request watch's lease is
 * (`source-control/pr-watch-wake-lease.ts`), which asks this too, so a lock, a delete, a new reply and a change of who reads
 * the chat wait for either. Kept apart from the wake itself so the thread lock can read it without loading the agent run.
 */
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

export const commandWakeHeld = async (ctx: Pick<QueryCtx, "db">, userId: string, threadId: Id<"threads">, now: number): Promise<boolean> =>
    (await ctx.db
        .query("deviceCalls")
        .withIndex("by_userId_threadId_wakeLease", (q) => q.eq("userId", userId).eq("threadId", threadId).gt("wakeLeaseUntil", now))
        .first()) !== null;
