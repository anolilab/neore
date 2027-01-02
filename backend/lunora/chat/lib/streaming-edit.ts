/** Whether an edit of the thread is still streaming its reply (edits run on `streamingMessages`, not a persistent stream). */
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

export const hasStreamingEdit = async (ctx: Pick<QueryCtx, "db">, threadId: string): Promise<boolean> =>
    (await ctx.db
        .query("streamingMessages")
        .withIndex("threadId_state_order_stepOrder", (q) => q.eq("threadId", threadId as Id<"threads">).eq("stateKind", "streaming"))
        .first()) !== null;
