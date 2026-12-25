/**
 * How many tasks of a person look at pages and chats at their slots, for the cap they share with event triggers and routines that check
 * first (`triggers/events.ts#assertWatcherCapacity`). Apart from the task procedures, so the trigger module can ask without loading them.
 */
import type { QueryCtx } from "../_generated/server";

/** Tasks that check first, counted up to `limit`. The marker is written with the option, always, so this reads those tasks only. */
export const countCheckingTasks = async (ctx: Pick<QueryCtx, "db">, userId: string, limit: number): Promise<number> => {
    const tasks = await ctx.db
        .query("tasks")
        .withIndex("by_user_and_checksFirst", (q) => q.eq("userId", userId).eq("checksFirst", true))
        .take(limit);

    return tasks.length;
};
