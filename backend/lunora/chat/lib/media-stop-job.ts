/**
 * The media jobs' side of Stop (`chat/media-stop.ts`): a job asks whether its person stopped it since `/chat/media` took the request,
 * before the provider's call and again before it stores the result, and settles the pending row as "Stopped" when they did.
 *
 * What a stop costs: stopped before the provider's call, the day's allowance units `/chat/media` charged come back (the call was never
 * made). Stopped after it, nothing comes back: the provider ran, and its result is dropped, not stored and not shown.
 *
 * A job from anywhere else (the chat tools, the workflows) carries no `requestedAt`: nobody can stop it from here, and its row is not
 * stamped with an author, so Stop never ends its pending row (`chat/media-stop.ts`).
 */
import { internal } from "../../_generated/internal";
import type { ActionCtx as ActionContext } from "../../_generated/server";
import type { Agent } from "../../agent/client";
import type { ChargeReceipt } from "./charge-receipt";
import { refundDailyUnits } from "./daily-limit";
import { stoppedMediaReply } from "./media-run-stamp";

export interface MediaStopWatch {
    /**
     * Marks the pending row "Stopped", and gives the charge back when `providerCalled` is false: once, whatever the save does (a save that
     * throws still refunds, and a second settle of the same run does not refund again).
     */
    settle: (options: { providerCalled: boolean }) => Promise<void>;
    /** Whether the run's person stopped it since the request was taken. A run nobody can stop answers `false` without a read. */
    stopped: () => Promise<boolean>;
}

export const watchMediaStop = (
    context: ActionContext,
    {
        agent,
        charge,
        model,
        pendingMessageId,
        providerMetadata,
        requestedAt,
        threadId,
        userId,
    }: {
        agent: Pick<Agent, "saveMessage">;
        charge: ChargeReceipt | undefined;
        model: string;
        pendingMessageId: string;
        /** What the pending row carries, kept on the stopped row (the job stamp). */
        providerMetadata: unknown;
        requestedAt: number | undefined;
        threadId: string;
        userId: string;
    },
): MediaStopWatch => {
    if (requestedAt === undefined) {
        return { settle: async () => undefined, stopped: async () => false };
    }

    let refunded = false;

    return {
        settle: async ({ providerCalled }) => {
            const reply = stoppedMediaReply(providerMetadata);

            try {
                await agent.saveMessage(context, {
                    message: reply.message,
                    metadata: { model, providerMetadata: reply.providerMetadata },
                    pendingMessageId,
                    threadId,
                });
            } finally {
                if (!providerCalled && charge && !refunded) {
                    refunded = true;
                    await refundDailyUnits(context, userId, charge);
                }
            }
        },
        stopped: async () => await context.runQuery(internal.chat.media_stop.stoppedMediaSince, { since: requestedAt, threadId, userId }),
    };
};
