/**
 * Ending an Events webhook subscription. A leaf module (it imports no auth or delivery code), so the account's host removal, the
 * subscription store and the sweep can all end a subscription the same way without an import cycle.
 *
 * The row is deleted first, so no scan or match can use it again. Its queued deliveries are not touched here: they carry the
 * subscription's lifetime, which no live subscription holds any more, so they are orphans, and the sweep drains them in bounded
 * batches (`dispatchOn` in `event-webhook-deliveries.ts`). The shard is armed so that sweep runs even on a dormant shard.
 */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { noteShardDue } from "../lib/shard-housekeeping";
import { MAX_SUBSCRIPTIONS } from "./events-webhook";

type Db = Pick<MutationCtx, "db">;

/** Deletes the subscription row and arms the owner's shard so the sweep drains the deliveries it queued. */
export const endSubscription = async (ctx: Db, row: Pick<Doc<"eventWebhookSubscriptions">, "_id" | "userId">, now: number): Promise<void> => {
    await ctx.db.delete("eventWebhookSubscriptions", row._id);
    await noteShardDue(ctx, now, row.userId);
};

/** Ends every subscription of `userId` whose callback is on `host` (a removed host). No notice is sent: the owner removed the host. */
export const endSubscriptionsOfHost = async (ctx: Db, userId: string, host: string, now: number): Promise<number> => {
    // From the primary: a subscription written a moment ago must not survive the removal on a lagging replica.
    const { page } = await ctx.db.eventWebhookSubscriptions.findMany({ consistency: "primary", limit: MAX_SUBSCRIPTIONS, where: { userId } });
    let ended = 0;

    for (const row of page) {
        if (new URL(row.url).hostname !== host) {
            continue;
        }

        await endSubscription(ctx, row, now);
        ended += 1;
    }

    return ended;
};
