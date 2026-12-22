/**
 * The media jobs' side of the allowance and of Stop (`chat/media-stop.ts`).
 *
 * The allowance: `/chat/media` charges the day's units BEFORE it queues the job and hands the job the receipt. A job that ends without
 * having called the provider tries to give them back, once ({@link mediaRunRefund}): when its person stopped it, and also when ANY failure
 * ends it first (a reference the recheck refuses, a masking read that throws, a plan that cannot be read, a setup step before its reply row
 * exists). The refund is best-effort: one that fails is logged and not retried. A run that did call the provider keeps the charge, whatever
 * happens to its result. A job with no receipt (an admin, a tier with no limit, a tool's or workflow's call) gives back nothing.
 *
 * Stop is cooperative: a job asks whether its person stopped it since `/chat/media` took the request, before the provider's call and again
 * before it stores the result, and settles the pending row as "Stopped" when they did. A Stop that commits after the job's last read, before
 * the provider call, still lets the call happen: the charge is kept and the result dropped. A job from anywhere else (the chat tools, the workflows) carries no
 * `requestedAt`: nobody can stop it from here, and its row is not stamped with an author, so Stop never ends its pending row.
 */
import { internal } from "../../_generated/internal";
import type { ActionCtx as ActionContext } from "../../_generated/server";
import type { Agent } from "../../agent/client";
import type { ChargeReceipt } from "./charge-receipt";
import { refundDailyUnits } from "./daily-limit";
import { stoppedMediaReply } from "./media-run-stamp";

export interface MediaRun {
    /** Call just before the provider is called: from then on the charge is spent and nothing gives it back. */
    markProviderCalled: () => void;
    /**
     * Tries to give the charge back when the provider was not called: once however often it is asked, and never throws (best-effort: a
     * refund that fails is logged by `refundDailyUnits`, not retried; the failure that led here stays the job's outcome).
     */
    refundUnused: () => Promise<void>;
}

export const mediaRunRefund = (
    context: Pick<ActionContext, "runMutation">,
    { charge, userId }: { charge: ChargeReceipt | undefined; userId: string },
): MediaRun => {
    let providerCalled = false;
    let refunded = false;

    return {
        markProviderCalled: () => {
            providerCalled = true;
        },
        refundUnused: async () => {
            if (providerCalled || charge === undefined || refunded) {
                return;
            }

            refunded = true;
            await refundDailyUnits(context, userId, charge);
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
