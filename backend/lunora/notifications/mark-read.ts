/**
 * Marks a writer's own unread rows read by the prefix of their `dedupeKey`, for a row whose subject has been dealt with
 * by something other than the person opening the bell (a permission request answered on the computer). The write surface
 * the other modules use for the `notifications` table, as `notify()` is for inserts.
 */
import type { MutationCtx } from "../_generated/server";
import { prefixEnd } from "../lib/claim-once";

/** At most this many rows are marked by one call; a prefix names one stream's pauses, so more than a handful is already odd. */
const MARK_READ_LIMIT = 50;

/**
 * Marks `userId`'s unread rows whose `dedupeKey` starts with `prefix` as read at `now`. Never throws: a notification
 * must not fail the work it reports on. Returns how many rows it marked.
 */
export const markReadByKeyPrefix = async (ctx: Pick<MutationCtx, "db">, userId: string, prefix: string, now: number): Promise<number> => {
    try {
        const { page } = await ctx.db.notifications.findMany({
            limit: MARK_READ_LIMIT,
            where: { dedupeKey: { gte: prefix, lt: prefixEnd(prefix) }, readAt: { isNull: true }, userId },
        });

        for (const row of page) {
            await ctx.db.patch("notifications", row._id, { readAt: now });
        }

        return page.length;
    } catch (error) {
        console.warn("[notifications] Failed to mark rows read by key prefix:", error);

        return 0;
    }
};
