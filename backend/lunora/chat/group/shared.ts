import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

/**
 * Whether the owner shared a group chat beyond public publishing: an invite, an access grant, an organization share, or a guest link
 * with any notes guests left. Deleting the chat would revoke every one of them. Read from the primary: a share made on another shard
 * a moment ago counts.
 */
export const threadSharedPrivately = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<boolean> =>
    (await ctx.db.threadInvites.findFirst({ consistency: "primary", where: { threadId } })) !== null ||
    (await ctx.db.threadAccess.findFirst({ consistency: "primary", where: { threadId } })) !== null ||
    (await ctx.db.threadShares.findFirst({ consistency: "primary", where: { threadId } })) !== null ||
    (await ctx.db
        .query("threadGuestLinks")
        .withIndex("by_thread_expiresAt", (q) => q.eq("threadId", threadId))
        .first()) !== null ||
    (await ctx.db
        .query("threadGuestMessages")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .first()) !== null;
