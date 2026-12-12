import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

/**
 * Whether the owner shared a group chat beyond public publishing: a live invite, a current access grant, an organization share, or a
 * guest link that has not expired, or any notes guests left. Deleting the chat would revoke every one of them; a revoked or expired
 * invite, a lapsed or revoked grant (its revision is negated) or an expired link has nothing left to revoke. An organization share counts
 * only while its row is the thread's current one (`orgShareId`). Read from the primary: a share made on another shard a moment ago
 * counts. A caller that already read the thread passes it, so it is read once.
 */
export const threadSharedPrivately = async (
    ctx: Pick<QueryCtx, "db">,
    threadId: Id<"threads">,
    loaded?: Pick<Doc<"threads">, "orgShareId" | "orgSharedWith"> | null,
): Promise<boolean> => {
    const now = Date.now();

    if (
        (await ctx.db.threadInvites.findFirst({ consistency: "primary", where: { expiresAt: { gt: now }, status: "pending", threadId } })) !== null ||
        (await ctx.db.threadAccess.findFirst({
            consistency: "primary",
            where: {
                AND: [
                    { threadId },
                    { OR: [{ revision: { isNull: true } }, { revision: { gte: 0 } }] },
                    { OR: [{ expiresAt: { isNull: true } }, { expiresAt: { gt: now } }] },
                ],
            },
        })) !== null
    ) {
        return true;
    }

    const thread = loaded === undefined ? await ctx.db.get("threads", threadId) : loaded;

    return (
        (thread?.orgSharedWith !== undefined &&
            thread.orgShareId !== undefined &&
            (await ctx.db.threadShares.findFirst({ consistency: "primary", where: { shareId: thread.orgShareId, threadId } })) !== null) ||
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

/**
 * Whether the owner made a plugin chat their own in a way an uninstall can see without the plugin's file: a custom system prompt, a
 * published chat (a link that must keep working) or a live private share.
 */
export const threadOwnerCustomized = async (
    ctx: Pick<QueryCtx, "db">,
    threadId: Id<"threads">,
    thread: Pick<Doc<"threads">, "customSystemPrompt" | "isPublic" | "orgShareId" | "orgSharedWith">,
): Promise<boolean> => thread.customSystemPrompt !== undefined || thread.isPublic === true || (await threadSharedPrivately(ctx, threadId, thread));
