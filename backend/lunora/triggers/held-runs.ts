/**
 * A routine run that arrived, or was already queued, while its bot or its owner was paused: a webhook delivery is accepted
 * and kept, never refused, and runs once when the pause ends. A repeat of the same delivery is kept once, and a routine
 * keeps at most {@link MAX_HELD_RUNS_PER_TRIGGER}; past that a run is recorded as skipped.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { pauseScopeOf } from "../chat/lib/pause-scope";
import { releaseClaim } from "../lib/claim-once";
import { sha256Hex } from "../lib/crypto";

/** Held runs one routine keeps. */
export const MAX_HELD_RUNS_PER_TRIGGER = 20;

/** The gap between two released runs, so a resume does not start every held run at once. */
const RELEASE_SPACING_MS = 2000;

const BACKLOG_FULL = `Skipped: paused, and ${String(MAX_HELD_RUNS_PER_TRIGGER)} runs were already waiting.`;

interface HeldArgs {
    claim?: { claimedAt: number; key: string; scope: string };
    firing?: number;
    payload?: string;
    releaseUnlessRun?: boolean;
    webhookPrompt?: string;
}

/** Keeps the run of `args` (`executeTrigger`'s own) for the end of the pause. */
export const holdTriggerRun = internalMutation
    .input({ args: v.any(), triggerId: v.id("triggers") })
    .output(v.null())
    .mutation(async ({ args: { args, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (!trigger) {
            return null;
        }

        const { claim, firing, payload, releaseUnlessRun, webhookPrompt } = args as HeldArgs;
        const key = await sha256Hex(JSON.stringify([firing ?? null, payload ?? null, webhookPrompt ?? null]));
        const held = await ctx.db
            .query("heldTriggerRuns")
            .withIndex("by_triggerId", (q) => q.eq("triggerId", triggerId))
            .take(MAX_HELD_RUNS_PER_TRIGGER);

        if (held.some((row) => row.key === key)) {
            return null;
        }

        if (held.length >= MAX_HELD_RUNS_PER_TRIGGER) {
            await ctx.db.insert("triggerExecutions", {
                completedAt: ctx.now,
                error: BACKLOG_FULL,
                startedAt: ctx.now,
                status: "filtered",
                triggerId,
                userId: trigger.userId,
            });

            // A permanent claim would refuse the sender's redelivery of a run that never happened.
            if (claim && releaseUnlessRun) {
                await releaseClaim(ctx, claim.scope, claim.key, claim.claimedAt);
            }

            return null;
        }

        await ctx.db.insert("heldTriggerRuns", { args, createdAt: ctx.now, key, triggerId, userId: trigger.userId });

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

/** A deleted routine keeps no held run. */
export const deleteHeldTriggerRuns = async (ctx: Pick<MutationCtx, "db">, triggerId: Doc<"triggers">["_id"]): Promise<void> => {
    const held = await ctx.db
        .query("heldTriggerRuns")
        .withIndex("by_triggerId", (q) => q.eq("triggerId", triggerId))
        .take(MAX_HELD_RUNS_PER_TRIGGER);

    for (const row of held) {
        await ctx.db.delete("heldTriggerRuns", row._id);
    }
};
