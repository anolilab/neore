import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

/**
 * Whether the owner shared a group chat beyond public publishing: a live invite, a current access grant, an organization share, or a
 * guest link that has not expired, or any notes guests left. Deleting the chat would revoke every one of them; a revoked or expired
 * invite, a lapsed grant or an expired link has nothing left to revoke. Read from the primary: a share made on another shard a moment
 * ago counts.
 */
export const threadSharedPrivately = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<boolean> => {
    const now = Date.now();

    if (
        (await ctx.db.threadInvites.findFirst({ consistency: "primary", where: { expiresAt: { gt: now }, status: "pending", threadId } })) !== null ||
        (await ctx.db.threadAccess.findFirst({
            consistency: "primary",
            where: { OR: [{ expiresAt: { isNull: true } }, { expiresAt: { gt: now } }], threadId },
        })) !== null
    ) {
        return true;
    }

    const thread = await ctx.db.get("threads", threadId);

    return (
        (thread?.orgSharedWith !== undefined && (await ctx.db.threadShares.findFirst({ consistency: "primary", where: { threadId } })) !== null) ||
        (await ctx.db
            .query("threadGuestLinks")
            .withIndex("by_thread_expiresAt", (q) => q.eq("threadId", threadId).gt("expiresAt", now))
            .first()) !== null ||
        (await ctx.db
            .query("threadGuestMessages")
            .withIndex("by_thread", (q) => q.eq("threadId", threadId))
            .first()) !== null
    );
};
