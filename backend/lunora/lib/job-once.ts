/**
 * The claim-once wrapper for queue jobs that have no row of their own to claim
 * on (`enqueueJob(ref, args, { once })`, `lib/job-queue.ts`). Today that is
 * media generation from `/chat/media`: every delivery would be a paid provider
 * call, and the queue delivers at least once.
 *
 * ## Claim, work, complete — and what a crash costs
 *
 * The claim (`lib/claim-once.ts:claimLease`) is taken BEFORE the target runs and
 * completed after it returns or throws. A redelivery at any point — while the
 * first delivery still runs (a lost ack, a dispatch timeout) or after it ended —
 * finds the claim taken and does nothing, so two paid calls never happen.
 *
 * A target that throws has already handled its failure (the generate actions
 * mark their pending message failed), so a throw completes the claim like a
 * success. A delivery that dies without reaching `finally` (isolate eviction)
 * leaves the lease uncompleted; once it lapses ({@link JOB_LEASE_MS}, longer
 * than any delivery may run) the cron tick runs the job's `onLapse` — for media,
 * `chat/media-abandon.ts` marks the pending message stamped with this `jobId`
 * failed so the UI stops
 * spinning and the user can retry. The job is deliberately NOT re-run: a dead
 * delivery may already have paid for its generation.
 *
 * ## A skipped job gives its claim back
 *
 * A target that did nothing, and spent nothing, because the work is switched
 * off right now (a person's opt-out) answers `{ skipped: true }`. The claim is
 * then RELEASED instead of completed, so the same `jobId` can be sent again
 * once the work is allowed. Only a target that never made a paid call or a write
 * may answer so; any other outcome, a throw included, completes the claim.
 */
import type { FunctionReference } from "lunorash/client";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalMutation } from "../_generated/server";
import { claimOnce, JOB_CLAIM_TTL_MS } from "./claim-once";
import { JOB_DISPATCH_TIMEOUT_MS } from "./job-queue-config";

/** Longer than any single delivery may run, so a live delivery is never reaped. */
export const JOB_LEASE_MS = JOB_DISPATCH_TIMEOUT_MS + 60 * 1000;

/** The scope of a job's claim; a caller that must know whether a job is still held (`tasks/schedule-ideas.ts`) reads it. */
export const JOB_SCOPE = "job";

/** Claim `jobId`, run the `target` action with `args`, then complete the claim. A refused claim runs nothing. */
export const runJobOnce = internalAction
    .input({
        args: v.optional(v.any()),
        jobId: v.string(),
        /** Run once if the delivery dies mid-job (see the module comment). */
        onLapse: v.optional(v.object({ args: v.optional(v.string()), target: v.string() })),
        /** `<module>:<export>` of an internal ACTION — set by `enqueueJob`, never by a client. */
        target: v.string(),
        userId: v.optional(v.string()),
    })
    .output(v.null())
    .action(async ({ args: { args, jobId, onLapse, target, userId }, ctx }) => {
        const claimed = await ctx.runMutation(internal.lib.claim_once.claimKey, {
            key: jobId,
            leaseMs: JOB_LEASE_MS,
            onLapse,
            scope: JOB_SCOPE,
            ttlMs: JOB_CLAIM_TTL_MS,
            userId,
        });

        if (!claimed) {
            return null;
        }

        let skipped = false;

        try {
            const reference = { __lunoraRef: target } as unknown as FunctionReference<"action", Record<string, unknown>, unknown>;

            // The claim key goes along as `jobId`, so the target can tag what it creates with it.
            const result = await ctx.runAction(reference, { ...(args as Record<string, unknown> | undefined), jobId });

            skipped = typeof result === "object" && result !== null && (result as { skipped?: unknown }).skipped === true;
        } finally {
            await (skipped
                ? ctx.runMutation(internal.lib.claim_once.releaseKey, { key: jobId, scope: JOB_SCOPE })
                : ctx.runMutation(internal.lib.claim_once.completeKey, { key: jobId, scope: JOB_SCOPE }));
        }

        return null;
    });

/**
 * The lapse of a job the queue gave up on (`queues.ts`, the dead-letter consumer). Such a job may never have been claimed, so the lease
 * reaper never sees it. But a dead-lettered message can also belong to a job that IS being worked (one delivery claimed it and is still
 * running while later dispatches failed in transport): the handler must not act on that one. So it takes the job's claim first, as a
 * delivery would: held (a delivery has it, running or done) means the lease reaper owns the outcome and nothing is done; taken here
 * means no delivery ever ran it, the claim now keeps one from running it later, and the job's own `onLapse` is scheduled with the job's
 * id as `claimKey`, as the reaper would. `true` when it was scheduled.
 */
export const lapseUnclaimedJob = internalMutation
    .input({
        jobId: v.string(),
        onLapse: v.object({ args: v.optional(v.string()), target: v.string() }),
        userId: v.optional(v.string()),
    })
    .output(v.boolean())
    .mutation(async ({ args: { jobId, onLapse, userId }, ctx }) => {
        if (!(await claimOnce(ctx, JOB_SCOPE, jobId, JOB_CLAIM_TTL_MS, userId))) {
            return false;
        }

        const args = onLapse.args ? (JSON.parse(onLapse.args) as Record<string, unknown>) : {};

        await ctx.scheduler.runAfter(0, onLapse.target, { ...args, claimKey: jobId });

        return true;
    });
