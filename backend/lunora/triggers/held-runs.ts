/**
 * A routine run that arrived, or was already queued, while its bot or its owner was paused: a webhook delivery is accepted
 * and kept, never refused, and runs once when the pause ends. A repeat of the same delivery is kept once, and a routine
 * keeps at most {@link MAX_HELD_RUNS_PER_TRIGGER}; past that a run is recorded as skipped.
 *
 * A held row is small on purpose: its payload is cut to what a run frames ({@link MAX_PAYLOAD_LENGTH}; a rendered
 * prompt is already bounded by `MAX_RENDERED_PROMPT_LENGTH`), so releasing, erasing and exporting many of them stays inside one transaction's limits. A mail watcher's firing
 * is never kept (other people's mail has no second copy): its hold is let go and the next check offers the mail again.
 * Held rows are dropped after the run log's retention. A suspended owner's delivery is not kept: a suspension keeps nothing for its end.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { pauseScopeOf } from "../chat/lib/pause-scope";
import { releaseClaim } from "../lib/claim-once";
import { sha256Hex } from "../lib/crypto";
import { noteShardActivity } from "../lib/shard-housekeeping";
import { accountClosure } from "../organization-security/access-rows";
import { MAX_PAYLOAD_LENGTH, sliceUnits } from "./webhook-template";

/** Held runs one routine keeps. */
export const MAX_HELD_RUNS_PER_TRIGGER = 20;

/** The gap between two released runs, so a resume does not start every held run at once. */
const RELEASE_SPACING_MS = 2000;

const BACKLOG_FULL = `Skipped: paused, and ${String(MAX_HELD_RUNS_PER_TRIGGER)} runs were already waiting.`;

/** The run log's own retention (`RUN_PROMPT_RETENTION_MS` in `functions.ts`). */
const HELD_RUN_RETENTION_MS = 28 * 24 * 60 * 60 * 1000;

interface HeldArgs {
    claim?: { claimedAt: number; key: string; scope: string };
    firing?: number;
    payload?: string;
    releaseUnlessRun?: boolean;
    sensitive?: boolean;
}

/**
 * Keeps the run of `args` (`executeTrigger`'s own) for the end of the pause. `dropped`: nothing of it is kept, so the caller
 * lets go of what its firing holds. `suspended`: not kept either, and the caller takes it to admission, which refuses it as it
 * does for a suspended owner who is not paused. Kept, it would run once the suspension and the pause had both ended.
 */
export const holdTriggerRun = internalMutation
    .input({ args: v.any(), triggerId: v.id("triggers") })
    .output(v.union(v.literal("held"), v.literal("dropped"), v.literal("suspended")))
    .mutation(async ({ args: { args, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);
        const { claim, firing, payload, releaseUnlessRun, sensitive } = args as HeldArgs;

        /** Nothing of this run is kept: its claim would refuse the sender's redelivery of a run that never happened. */
        const drop = async () => {
            if (claim) {
                // One that would lapse by itself stays when an earlier try of this job ran (`giveBackClaim` in `functions.ts`).
                await releaseClaim(ctx, claim.scope, claim.key, claim.claimedAt, releaseUnlessRun ? undefined : "");
            }

            return "dropped" as const;
        };

        if (!trigger || sensitive === true || trigger.eventSource?.kind === "connector") {
            return await drop();
        }

        // A directory's closure is held by its own pause, which ends when the account opens again.
        if ((await accountClosure(ctx, trigger.userId)) === "suspension") {
            return "suspended" as const;
        }

        // What starts on the person's computer belongs to its moment: it is left out, and the sender can deliver it again.
        if (trigger.computerAgent) {
            const [{ PAUSED_DELIVERY }, { recordFiltered }] = await Promise.all([import("./computer"), import("./functions")]);

            await recordFiltered(ctx, triggerId, PAUSED_DELIVERY, firing);

            return await drop();
        }

        // The delivery as it arrived, before any cut; the replay claim tells two bodiless deliveries apart. The rendered prompt
        // carries a random frame tag, so it says nothing about whether two are the same.
        const key = await sha256Hex(JSON.stringify([firing ?? null, payload ?? claim?.key ?? null]));
        const repeat = await ctx.db
            .query("heldTriggerRuns")
            .withIndex("by_triggerId_key", (q) => q.eq("triggerId", triggerId).eq("key", key))
            .first();

        if (repeat) {
            const kept = repeat.args as HeldArgs;

            // The same delivery again, which had given its claim back before this redelivery of it took the key: it runs once, as the one that is kept, which needs
            // the key at the end of the pause. Of claims that lapse by themselves alone: those say whether their delivery ran (`admitRun`).
            if (claim && releaseUnlessRun !== true && kept.claim?.key === claim.key && kept.claim.claimedAt !== claim.claimedAt) {
                await releaseClaim(ctx, claim.scope, claim.key, claim.claimedAt, "");
            }

            return "held" as const;
        }

        const held = await ctx.db
            .query("heldTriggerRuns")
            .withIndex("by_triggerId_key", (q) => q.eq("triggerId", triggerId))
            .take(MAX_HELD_RUNS_PER_TRIGGER);

        if (held.length >= MAX_HELD_RUNS_PER_TRIGGER) {
            // Loaded lazily: the trigger functions read this module.
            const { recordFiltered } = await import("./functions");

            // One collapsed history row, however many are refused.
            await recordFiltered(ctx, triggerId, BACKLOG_FULL, firing);

            return await drop();
        }

        const cut = payload !== undefined && payload.length > MAX_PAYLOAD_LENGTH;

        await ctx.db.insert("heldTriggerRuns", {
            // Filters ran on the whole body when the delivery was accepted; a cut one can no longer be read as JSON.
            args: cut ? { ...(args as HeldArgs), filtersChecked: true, payload: sliceUnits(payload, MAX_PAYLOAD_LENGTH) } : args,
            createdAt: ctx.now,
            key,
            triggerId,
            userId: trigger.userId,
        });
        // Its retention is this shard's housekeeping, which visits only shards active lately.
        await noteShardActivity(ctx);

        return "held" as const;
    });

/** Held runs one sweep pass drops. */
const PRUNE_BATCH = 16;

/** Housekeeping sweep (`shardSweeps()`): a held run is kept no longer than the run log keeps a prompt. */
export const pruneExpiredHeldRuns = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const expired = await ctx.db
            .query("heldTriggerRuns")
            .withIndex("by_createdAt", (q) => q.lt("createdAt", ctx.now - HELD_RUN_RETENTION_MS))
            .take(PRUNE_BATCH);

        for (const row of expired) {
            await ctx.db.delete("heldTriggerRuns", row._id);
        }

        if (expired.length === PRUNE_BATCH) {
            await ctx.scheduler.runAfter(0, internal.triggers.held_runs.pruneExpiredHeldRuns, {});
        }

        return null;
    });

/** Starts one held run when nothing holds it any more, the `position`-th of this release. Returns whether it did. */
export const releaseHeldTriggerRun = async (ctx: MutationCtx, held: Doc<"heldTriggerRuns">, position: number): Promise<boolean> => {
    const trigger = await ctx.db.get("triggers", held.triggerId);

    if (trigger && (await pauseScopeOf(ctx, { botId: trigger.botId, userId: trigger.userId })) !== undefined) {
        return false;
    }

    // A deleted routine's run has nothing to run.
    if (trigger) {
        await ctx.scheduler.runAfter(position * RELEASE_SPACING_MS, internal.triggers.execute.executeTrigger, held.args as never);
    }

    await ctx.db.delete("heldTriggerRuns", held._id);

    return trigger !== null;
};

/** Drops a routine's held runs, up to `limit`. Returns how many it dropped. */
export const deleteHeldTriggerRuns = async (
    ctx: Pick<MutationCtx, "db">,
    triggerId: Doc<"triggers">["_id"],
    limit = MAX_HELD_RUNS_PER_TRIGGER,
): Promise<number> => {
    const held = await ctx.db
        .query("heldTriggerRuns")
        .withIndex("by_triggerId_key", (q) => q.eq("triggerId", triggerId))
        .take(limit);

    for (const row of held) {
        await ctx.db.delete("heldTriggerRuns", row._id);
    }

    return held.length;
};
