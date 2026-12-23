/**
 * The media jobs' side of the allowance and of Stop (`chat/media-stop.ts`).
 *
 * The allowance: `/chat/media` charges the day's units BEFORE it queues the job and hands the job the receipt. A job that ends without
 * having called the provider tries to give them back, once ({@link mediaRunRefund}): when its person stopped it, and also when ANY failure
 * ends it first (a reference the recheck refuses, a masking read that throws, a plan that cannot be read, a setup step before its reply row
 * exists). A run that did call the provider keeps the charge, whatever happens to its result. A job with no receipt (an admin, a tier with
 * no limit, a tool's or workflow's call) gives back nothing.
 *
 * What decides "called" and "given back" is durable (`chat/media-refund.ts`, two claims per run), not this closure: the lapse handler of a
 * job whose delivery died, or that the queue never delivered, gives the charge back too, and the claims make it once in total. A refund
 * that fails is retried a few times through the scheduler, then logged.
 *
 * Stop is cooperative: a job asks whether its person stopped it since `/chat/media` took the request, before the provider's call and again
 * before it stores the result, and settles the pending row as "Stopped" when they did. A Stop that commits after the job's last read, before
 * the provider call, still lets the call happen: the charge is kept and the result dropped. A job from anywhere else (the chat tools, the workflows) carries no
 * `requestedAt`: nobody can stop it from here, and its row is not stamped with an author, so Stop never ends its pending row.
 */
import { internal } from "../../_generated/internal";
import type { ActionCtx as ActionContext } from "../../_generated/server";
import type { Agent } from "../../agent/client";
import { refundMediaCharge } from "../media-refund";
import type { ChargeReceipt } from "./charge-receipt";
import { refundDailyUnits } from "./daily-limit";
import { stoppedMediaReply } from "./media-run-stamp";

export interface MediaRun {
    /**
     * Call just before the provider is called: from then on the charge is spent and nothing gives it back. `false` means do NOT call: the
     * charge was already given back (the lapse handler got there first), so the call would be free. Throws when the mark could not be
     * written, which also means no call (the mark decides, so a run without it never reaches the provider).
     */
    markProviderCalled: () => Promise<boolean>;
    /**
     * Tries to give the charge back when the provider was not called: once however often it is asked, and never throws (best-effort: a
     * refund that fails is retried through the scheduler and then logged, `chat/media-refund.ts`; the failure that led here stays the job's
     * outcome).
     */
    refundUnused: () => Promise<void>;
}

export const mediaRunRefund = (
    context: Pick<ActionContext, "runMutation" | "runQuery" | "scheduler">,
    { charge, jobId, userId }: { charge: ChargeReceipt | undefined; jobId?: string; userId: string },
): MediaRun => {
    let providerCalled = false;
    let refunded = false;

    return {
        markProviderCalled: async () => {
            // A run with no receipt has nothing to give back, and one with no job id (a tool's call) is no queue job: nothing to decide.
            if (
                charge !== undefined &&
                jobId !== undefined &&
                !(await context.runMutation(internal.chat.media_refund.markMediaProviderCalled, { jobId, userId }))
            ) {
                return false;
            }

            providerCalled = true;

            return true;
        },
        refundUnused: async () => {
            if (providerCalled || charge === undefined || refunded) {
                return;
            }

            refunded = true;

            try {
                if (jobId === undefined) {
                    // Not a queue job: nobody else can give it back, so there is nothing to decide with.
                    await refundDailyUnits(context, userId, charge);

                    return;
                }

                await refundMediaCharge(context, { charge, jobId, userId });
            } catch (error) {
                // Never throws: the failure that led here stays the job's outcome. The refund claim, if taken, is retried by the scheduler.
                console.error("Could not give a media run's charge back:", error);
            }
        },
    };
};

export interface MediaStopWatch {
    /**
     * Marks the pending row "Stopped" and gives the charge back when the provider was not called (`MediaRun.refundUnused`): whatever the
     * save does, a save that throws still refunds, and settling twice refunds once.
     */
    settle: () => Promise<void>;
    /** Whether the run's person stopped it since the request was taken. A run nobody can stop answers `false` without a read. */
    stopped: () => Promise<boolean>;
}

export const watchMediaStop = (
    context: ActionContext,
    {
        agent,
        model,
        pendingMessageId,
        providerMetadata,
        requestedAt,
        run,
        threadId,
        userId,
    }: {
        agent: Pick<Agent, "saveMessage">;
        model: string;
        pendingMessageId: string;
        /** What the pending row carries, kept on the stopped row (the job stamp). */
        providerMetadata: unknown;
        requestedAt: number | undefined;
        run: MediaRun;
        threadId: string;
        userId: string;
    },
): MediaStopWatch => {
    if (requestedAt === undefined) {
        return { settle: async () => undefined, stopped: async () => false };
    }

    return {
        settle: async () => {
            const reply = stoppedMediaReply(providerMetadata);

            try {
                await agent.saveMessage(context, {
                    message: reply.message,
                    metadata: { model, providerMetadata: reply.providerMetadata },
                    pendingMessageId,
                    threadId,
                });
            } finally {
                await run.refundUnused();
            }
        },
        stopped: async () => await context.runQuery(internal.chat.media_stop.stoppedMediaSince, { since: requestedAt, threadId, userId }),
    };
};
