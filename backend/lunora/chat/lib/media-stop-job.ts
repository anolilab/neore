/**
 * The media jobs' side of Stop (`chat/media-stop.ts`): a job asks whether its person stopped it since `/chat/media` took the request,
 * before the provider's call and again before it stores the result, and settles the pending row as "Stopped" when they did.
 *
 * What a stop costs: stopped before the provider's call, the day's allowance units `/chat/media` charged come back (the call was never
 * made). Stopped after it, nothing comes back: the provider ran, and its result is dropped, not stored and not shown.
 *
 * A job from anywhere else (the chat tools, the workflows) carries no `requestedAt`, so nobody can stop it from here.
 */
import { v } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { ActionCtx as ActionContext } from "../../_generated/server";
import type { Agent } from "../../agent/client";
import { MAX_LENGTH } from "../../lib/validators";
import { refundDailyUnits } from "./daily-limit";
import { mediaRunStamp, withStoppedMark } from "./media-run-stamp";
import { STOPPED_MEDIA_TEXT } from "./media-stop-text";

/** What `/chat/media` charged for the run, so a stop before the provider's call can give it back (`windowStart`: the fixed window it came from). */
export const vMediaCharge = v.object({ count: v.number(), key: v.string().max(MAX_LENGTH.short), windowStart: v.number() });

export interface MediaCharge {
    count: number;
    key: string;
    windowStart: number;
}

export interface MediaStopWatch {
    /** Marks the pending row "Stopped", and gives the charge back when `providerCalled` is false. */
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
        charge: MediaCharge | undefined;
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

    return {
        settle: async ({ providerCalled }) => {
            await agent.saveMessage(context, {
                message: { content: [{ text: STOPPED_MEDIA_TEXT, type: "text" }], role: "assistant" },
                metadata: { model, providerMetadata: withStoppedMark(providerMetadata) as never },
                pendingMessageId,
                threadId,
            });

            if (!providerCalled && charge) {
                await refundDailyUnits(context, userId, charge);
            }
        },
        stopped: async () => await context.runQuery(internal.chat.media_stop.stoppedMediaSince, { since: requestedAt, threadId, userId }),
    };
};

/** The placeholder's `providerMetadata` for a run `userId` started: the job's own mark first, then who started it. */
export const runStampFor = (jobStamp: Record<string, unknown> | undefined, extra: { numImages?: number; userId: string }): Record<string, unknown> => {
    return { ...jobStamp, ...mediaRunStamp({ numImages: extra.numImages, runBy: extra.userId }) };
};
