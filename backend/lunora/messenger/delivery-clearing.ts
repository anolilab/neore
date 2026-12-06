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
import { claimFence, hasClaim, releaseClaim } from "../lib/claim-once";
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
type ClearingJob = {
    connectionId: Id<"messengerConnections">;
    episode?: number;
    userId: string;
};

/** Asks for the next batch, on the owner's shard. */
export const scheduleDeliveryClearing = async (ctx: Pick<MutationCtx, "scheduler">, args: ClearingJob): Promise<void> => {
    await runAfterOnShard(ctx.scheduler, 0, internal.messenger.delivery_clearing.clearConnectionDelivery, args, args.userId, CLEARING_RETRY);
};

const CLEARING_JOB_SCOPE = "messenger-clearing-job";

/**
 * How long a chain of clearing jobs counts as alive after it was started: past the whole backoff of `CLEARING_RETRY` (about twenty
 * minutes), so a sweep never starts a second chain beside a live one, and a chain that died is picked up by the next sweep.
 */
export const CLEARING_JOB_LIVE_MS = 60 * 60 * 1000;

/**
 * Starts a chain of clearing jobs for a connection the owner just unpaired or deleted, whatever an earlier chain left behind. The
 * chain is marked alive (a claim, tagged with the owner) until its last batch is done.
 */
export const startDeliveryClearing = async (ctx: MutationCtx, job: ClearingJob): Promise<void> => {
    await releaseClaim(ctx, CLEARING_JOB_SCOPE, job.connectionId);
    await claimFence(ctx, CLEARING_JOB_SCOPE, job.connectionId, { ttlMs: CLEARING_JOB_LIVE_MS, userId: job.userId });
    await scheduleDeliveryClearing(ctx, job);
};

/** Whether a chain of clearing jobs for the connection was started within the hour and has not ended. */
export const isClearingChainAlive = async (ctx: Pick<MutationCtx, "db">, connectionId: Id<"messengerConnections">): Promise<boolean> =>
    await hasClaim(ctx, CLEARING_JOB_SCOPE, connectionId);

/** The sweep's start: only when no chain is alive for the connection, and then in a job of its own. */
const scheduleUnlessChainAlive = async (ctx: MutationCtx, job: ClearingJob): Promise<void> => {
    if ((await claimFence(ctx, CLEARING_JOB_SCOPE, job.connectionId, { ttlMs: CLEARING_JOB_LIVE_MS, userId: job.userId })) !== null) {
        await scheduleDeliveryClearing(ctx, job);
    }
};

/** A deleted connection whose settings are not all cleared: what the sweep finds when the row is gone. */
export const recordDeletedConnectionClearing = async (ctx: Pick<MutationCtx, "db">, job: ClearingJob): Promise<void> => {
    await ctx.db.insert("messengerClearings", { attemptedAt: 0, connectionId: job.connectionId, userId: job.userId });
};

const forgetDeletedConnectionClearing = async (ctx: Pick<MutationCtx, "db">, connectionId: Id<"messengerConnections">): Promise<void> => {
    const rows = await ctx.db
        .query("messengerClearings")
        .withIndex("by_connectionId", (q) => q.eq("connectionId", connectionId))
        .take(10);

    for (const row of rows) {
        await ctx.db.delete("messengerClearings", row._id);
    }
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

    // Both sets of settings are empty: the marker (or the deleted connection's record) goes, and the chain is no longer alive.
    if (connection === null) {
        await forgetDeletedConnectionClearing(ctx, args.connectionId);
    } else {
        await patchRow(ctx.db, "messengerConnections", connection, { deliveryClearing: undefined, deliveryClearingEpisode: undefined });
    }

    await releaseClaim(ctx, CLEARING_JOB_SCOPE, args.connectionId);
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
 * Housekeeping sweep (`shardSweeps()`): a clearing job that used up its retries (`CLEARING_RETRY`) leaves the marker of an
 * unpaired connection, or the record of a deleted one, with nothing running to end it. It only SCHEDULES: each connection still
 * owed gets a job of its own (a batch has its own byte budget, and a transaction is metered as a whole, so clearing several
 * here would add the budgets up), unless a chain for it is still alive.
 */
export const resumeDeliveryClearing = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const connections = await ctx.db.query("messengerConnections").take(SWEEP_CONNECTIONS);

        for (const connection of connections) {
            if (connection.deliveryClearing === true) {
                await scheduleUnlessChainAlive(ctx, { connectionId: connection._id, episode: connection.deliveryClearingEpisode, userId: connection.userId });
            }
        }

        // The least recently looked at first, each stamped as it is: a record that is skipped (its chain is alive) or fails goes to the
        // back, so however many there are, every one is reached.
        const deleted = await ctx.db
            .query("messengerClearings")
            .withIndex("by_attemptedAt", (q) => q.gte("attemptedAt", 0))
            .take(SWEEP_CONNECTIONS);

        for (const record of deleted) {
            await ctx.db.patch("messengerClearings", record._id, { attemptedAt: ctx.now });
            await scheduleUnlessChainAlive(ctx, { connectionId: record.connectionId, userId: record.userId });
        }

        return null;
    });
