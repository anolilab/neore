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
import { clearTriggerDelivery } from "../triggers/delivery";

/** A batch that fails is retried by the scheduler: its writes rolled back, `deliveryClearing` still set. */
export const CLEARING_RETRY: RetryPolicy = { backoff: "exponential", baseMs: 5000, maxAttempts: 8 };

/** One batch for each of the routines and tasks. `true` when none naming the connection is left. */
export const clearDeliveryBatch = async (ctx: Pick<MutationCtx, "db">, connectionId: Id<"messengerConnections">): Promise<boolean> =>
    (await clearTriggerDelivery(ctx, connectionId)) && (await clearTaskDelivery(ctx, connectionId));

/** Asks for the next batch, on the owner's shard. */
export const scheduleDeliveryClearing = async (
    ctx: Pick<MutationCtx, "scheduler">,
    args: { connectionId: Id<"messengerConnections">; userId: string },
): Promise<void> => {
    await runAfterOnShard(ctx.scheduler, 0, internal.messenger.delivery_clearing.clearConnectionDelivery, args, args.userId, CLEARING_RETRY);
};

export const clearConnectionDelivery = internalMutation
    .input({ connectionId: v.id("messengerConnections"), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        if (!(await clearDeliveryBatch(ctx, args.connectionId))) {
            await scheduleDeliveryClearing(ctx, args);

            return null;
        }

        const connection = await ctx.db.get("messengerConnections", args.connectionId);

        if (connection?.deliveryClearing === true) {
            await patchRow(ctx.db, "messengerConnections", connection, { deliveryClearing: undefined });
        }

        return null;
    });
