/**
 * Stopping every routine and task that announces to a connection that is being unpaired or deleted, without one
 * unbounded transaction. The first batch runs in the unpair or delete itself; what is left continues here, scheduled
 * on the owner's shard with a retry policy, until none is. While it continues the connection carries `deliveryClearing`:
 * it is not deliverable and cannot be paired again, so a new contact never inherits an old setting.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { patchRow } from "../lib/patch";
import type { RetryPolicy } from "../lib/shard-scheduler";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { clearTaskDelivery } from "../tasks/delivery";
import type { ClearBudget } from "./delivery-target";
import { clearTriggerDelivery } from "../triggers/delivery";

/** A batch that fails is retried by the scheduler: its writes rolled back, `deliveryClearing` still set. */
export const CLEARING_RETRY: RetryPolicy = { backoff: "exponential", baseMs: 5000, maxAttempts: 8 };

/** One batch for each of the routines and tasks. `true` when none naming the connection is left. */
export const clearDeliveryBatch = async (ctx: Pick<MutationCtx, "db">, connectionId: Id<"messengerConnections">, budget?: ClearBudget): Promise<boolean> =>
    (await clearTriggerDelivery(ctx, connectionId, budget)) && (await clearTaskDelivery(ctx, connectionId, budget));

/**
 * One clearing job. `episode` is the `deliveryClearing` value the unpairing set (when it began): the job clears only while the
 * connection is still in that episode. A deleted connection has no marker and no episode: its references are cleared whatever
 * else has happened.
 */
interface ClearingJob {
    connectionId: Id<"messengerConnections">;
    episode?: number;
    userId: string;
}

/** Asks for the next batch, on the owner's shard. */
export const scheduleDeliveryClearing = async (ctx: Pick<MutationCtx, "scheduler">, args: ClearingJob): Promise<void> => {
    await runAfterOnShard(ctx.scheduler, 0, internal.messenger.delivery_clearing.clearConnectionDelivery, args, args.userId, CLEARING_RETRY);
};

/**
 * One more batch: asks for the next when settings are left, and only when none is does it take the connection's marker off, so
 * the connection stays out of delivery and out of pairing until the cleanup is really done.
 *
 * Checked first, in this same transaction: an existing connection is cleared only while it still carries the marker of the
 * episode this job was queued for. A job that outlived its episode (the sweep finished it, and the owner paired again and chose
 * the connection once more) would otherwise erase the new choices.
 */
const continueClearing = async (ctx: MutationCtx, args: ClearingJob): Promise<void> => {
    const connection = await ctx.db.get("messengerConnections", args.connectionId);

    if (connection !== null && (args.episode === undefined || connection.deliveryClearingEpisode !== args.episode)) {
        return;
    }

    if (!(await clearDeliveryBatch(ctx, args.connectionId))) {
        await scheduleDeliveryClearing(ctx, args);

        return;
    }

    if (connection !== null) {
        await patchRow(ctx.db, "messengerConnections", connection, { deliveryClearing: undefined, deliveryClearingEpisode: undefined });
    }
};

export const clearConnectionDelivery = internalMutation
    .input({ connectionId: v.id("messengerConnections"), episode: v.optional(v.number()), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await continueClearing(ctx, args);

        return null;
    });

/** A shard is one person's: a handful of connections at most, so one read finds every marker. */
const SWEEP_CONNECTIONS = 100;

/**
 * Housekeeping sweep (`shardSweeps()`): a clearing job that used up its retries (`CLEARING_RETRY`) leaves the marker, and the
 * connection could be neither delivered to nor paired, with nothing running to end that. Each connection still marked is
 * cleared again here, on the owner's shard, until its last batch is done.
 */
export const resumeDeliveryClearing = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const connections = await ctx.db.query("messengerConnections").take(SWEEP_CONNECTIONS);

        for (const connection of connections) {
            if (connection.deliveryClearing === true) {
                await continueClearing(ctx, { connectionId: connection._id, episode: connection.deliveryClearingEpisode, userId: connection.userId });
            }
        }

        return null;
    });
