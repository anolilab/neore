/**
 * The charge of a media run that never reached the provider, given back exactly once, whoever asks: the job itself (a stop, a failure
 * before the provider call), the queue's lapse handler (`chat/media-abandon.ts`: a delivery that died, or a message the queue gave up on
 * and never delivered), or a retry of a refund that failed.
 *
 * Two claims per run, `<jobId>:called` and `<jobId>:refund`, in scope {@link MEDIA_RUN_SCOPE}, decide it in one transaction each:
 *  - the job writes `called` before it calls the provider ({@link markMediaProviderCalled}) and does not call if `refund` is already there;
 *  - a refund takes `refund` only if `called` is not there ({@link claimMediaRefund}).
 * So the charge is either spent (the provider was called) or given back, never both, and given back at most once, whichever of the job, a
 * stop and the lapse handler comes first. A job whose `called` write failed does not call the provider (fail closed).
 *
 * The refund runs on the user's shard, which the claims' shard may not be, so the two steps are not one transaction: the `refund` claim's
 * `result` reads `done` once the units went back, and the refund itself is keyed by the job (`refundDailyCharge`'s `refundKey`, claimed in
 * the same transaction as the units), so a retry of a refund that was applied but whose answer was lost gives nothing twice. A refund that
 * fails keeps the claim without `done` and is retried a bounded number of times with a growing delay ({@link MEDIA_REFUND_RETRY_DELAYS_MS}),
 * then logged as an error. The receipt is server-only: it travels in
 * the job's args and the lapse claim's args, never in a row a reader sees.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { ActionCtx as ActionContext } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { claimOnce, claimRow, hasClaim } from "../lib/claim-once";
import { chatLogger } from "../lib/logger";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { vChargeReceipt } from "./lib/charge-receipt";
import type { ChargeReceipt } from "./lib/charge-receipt";
import { refundDailyUnitsChecked } from "./lib/daily-limit";

export const MEDIA_RUN_SCOPE = "media-run";

/** Longer than any job waits on the queue, runs, and has its refund retried. */
const MEDIA_RUN_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** The wait before each retry of a refund that failed: after the first failure, the second, the third. The fourth failure is logged as an error. */
export const MEDIA_REFUND_RETRY_DELAYS_MS = [60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000] as const;

const DONE = "done";

const calledKey = (jobId: string): string => `${jobId}:called`;
const refundKey = (jobId: string): string => `${jobId}:refund`;

/**
 * Written by the job just before the provider call. `false` when the charge was already given back (the lapse handler got there first):
 * the job must not call the provider then, as the call would be free. Idempotent: a second call of the same job answers `true`.
 */
export const markMediaProviderCalled = internalMutation
    .input({ jobId: v.string().max(MAX_LENGTH.long), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .mutation(async ({ args: { jobId, userId }, ctx }) => {
        if (await hasClaim(ctx, MEDIA_RUN_SCOPE, refundKey(jobId))) {
            return false;
        }

        await claimOnce(ctx, MEDIA_RUN_SCOPE, calledKey(jobId), MEDIA_RUN_CLAIM_TTL_MS, userId);

        return true;
    });

/**
 * `claimed`: this caller gives the charge back. `called`: the provider was called, the charge is spent. `taken`: another caller has it
 * (or already gave it back).
 */
export const claimMediaRefund = internalMutation
    .input({ jobId: v.string().max(MAX_LENGTH.long), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.literal("claimed"), v.literal("called"), v.literal("taken")))
    .mutation(async ({ args: { jobId, userId }, ctx }) => {
        if (await hasClaim(ctx, MEDIA_RUN_SCOPE, calledKey(jobId))) {
            return "called" as const;
        }

        return (await claimOnce(ctx, MEDIA_RUN_SCOPE, refundKey(jobId), MEDIA_RUN_CLAIM_TTL_MS, userId)) ? ("claimed" as const) : ("taken" as const);
    });

/** The units went back: the refund claim reads `done`, so no retry gives them back again. */
export const finishMediaRefund = internalMutation
    .input({ jobId: v.string().max(MAX_LENGTH.long) })
    .output(v.null())
    .mutation(async ({ args: { jobId }, ctx }) => {
        const row = await claimRow(ctx, MEDIA_RUN_SCOPE, refundKey(jobId));

        if (row) {
            await patchRow(ctx.db, "idempotencyClaims", row, { result: DONE });
        }

        return null;
    });

/** Whether the refund of `jobId` was claimed and has not gone through yet: what a scheduled retry reads before it tries. */
export const mediaRefundOpen = internalQuery
    .input({ jobId: v.string().max(MAX_LENGTH.long) })
    .output(v.boolean())
    .query(async ({ args: { jobId }, ctx }) => {
        const row = await claimRow(ctx, MEDIA_RUN_SCOPE, refundKey(jobId));

        return row !== null && row.result !== DONE;
    });

type RefundContext = Pick<ActionContext, "runMutation" | "runQuery" | "scheduler">;

/**
 * Gives a claimed charge back, or schedules the next try. `attempt` is the number of tries already made (0 for the first). Never throws.
 */
export const giveBackMediaCharge = async (
    context: RefundContext,
    { attempt, charge, jobId, userId }: { attempt: number; charge: ChargeReceipt; jobId: string; userId: string },
): Promise<void> => {
    try {
        // Keyed by the job: the units go back once in the user-shard transaction itself, so a retry of a refund that WAS applied but whose answer was lost gives nothing twice.
        if (await refundDailyUnitsChecked(context, userId, { ...charge, refundKey: jobId })) {
            await context.runMutation(internal.chat.media_refund.finishMediaRefund, { jobId });

            return;
        }
    } catch (error) {
        chatLogger.error("Could not record a media refund as given back:", error);
    }

    const delay = MEDIA_REFUND_RETRY_DELAYS_MS[attempt];

    if (delay === undefined) {
        chatLogger.error("A media run's charge could not be given back after every retry; the units stay charged:", { jobId });

        return;
    }

    try {
        await context.scheduler.runAfter(delay, internal.chat.media_refund.retryMediaRefund, { attempt: attempt + 1, charge, jobId, userId });
    } catch (error) {
        chatLogger.error("Could not schedule the retry of a media refund:", error);
    }
};

/**
 * Gives a run's charge back, once, when the provider was not called. The one entry for every caller: it takes the refund claim first, so a
 * second caller (a stop and the lapse handler, say) finds it taken and does nothing.
 */
export const refundMediaCharge = async (
    context: RefundContext,
    { charge, jobId, userId }: { charge: ChargeReceipt; jobId: string; userId: string },
): Promise<"called" | "given-back" | "taken"> => {
    const claimed = await context.runMutation(internal.chat.media_refund.claimMediaRefund, { jobId, userId });

    if (claimed !== "claimed") {
        return claimed === "called" ? "called" : "taken";
    }

    await giveBackMediaCharge(context, { attempt: 0, charge, jobId, userId });

    return "given-back";
};

/** A scheduled retry of a refund that failed: tries again unless the units already went back. */
export const retryMediaRefund = internalAction
    .input({ attempt: v.number(), charge: vChargeReceipt, jobId: v.string().max(MAX_LENGTH.long), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args: { attempt, charge, jobId, userId }, ctx }) => {
        if (await ctx.runQuery(internal.chat.media_refund.mediaRefundOpen, { jobId })) {
            await giveBackMediaCharge(ctx, { attempt, charge, jobId, userId });
        }

        return null;
    });

/**
 * The lapse handler's refund (`chat/media-abandon.ts#failAbandonedMediaJob`): a delivery died, or the queue gave up on the message and
 * never delivered it. Refunds only when the job never marked the provider called.
 */
export const refundLapsedMediaRun = internalAction
    .input({ charge: vChargeReceipt, jobId: v.string().max(MAX_LENGTH.long), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await refundMediaCharge(ctx, args);

        return null;
    });
