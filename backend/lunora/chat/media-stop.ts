/**
 * Stop for a media run (image, video, audio). A media job is not a stream, so the stream aborts reach nothing of it: the
 * job is on the queue, or in the provider's call, and is told to stop by a mark it reads itself.
 *
 * `stopMediaGeneration` records the stop as a claim keyed `<threadId>:<userId>` (scope {@link MEDIA_STOP_SCOPE}), whose
 * `claimedAt` is the stop's time, and ends the caller's pending placeholders of the chat as a visible "Stopped" reply (a
 * finished row, not a failed one: no error, no failure toast). Only the caller's own runs: a person stops what they started,
 * so a collaborator's stop never reaches a run the owner started (`lib/owner-run-guard.ts` covers text streams; here no
 * run of another person can be named at all).
 *
 * A job reads the mark ({@link stoppedMediaSince}) with the time `/chat/media` took the request: a stop at or after it
 * stops the job, and a later request (a regenerate of the same prompt) is not stopped by an older stop. The job checks it
 * before the provider call (no call, and the day's allowance unit comes back: `chat/lib/media-stop-job.ts`) and again
 * before it stores the result (the result is dropped, nothing comes back: the provider was called).
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, internalQuery } from "../_generated/server";
import { claimedAtOf, claimOnce, releaseClaim } from "../lib/claim-once";
import { authMutation, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { mediaRunBy, withStoppedMark } from "./lib/media-run-stamp";
import { STOPPED_MEDIA_TEXT } from "./lib/media-stop-text";
import { threadGateOutcome, throwUnlessGranted } from "./lib/thread-gate";

export const MEDIA_STOP_SCOPE = "media-stop";

/** Longer than any media job may wait on the queue and run; a stop older than that concerns no live job. */
export const MEDIA_STOP_TTL_MS = 60 * 60 * 1000;

const MEDIA_MARKERS = new Set(["__AUDIO_GENERATING__", "__IMAGE_GENERATING__", "__VIDEO_GENERATING__"]);

export const mediaStopKey = (threadId: string, userId: string): string => `${threadId}:${userId}`;

/**
 * Records the stop and ends the caller's pending media rows of the thread as "Stopped". The new claim replaces an earlier one, so
 * its `claimedAt` is this stop's time. The rows are found by the run's own mark (`runBy`), so a row of a run another person started,
 * or one written before the mark, is left as it is.
 */
export const recordMediaStop = internalMutation
    .input({ threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ stopped: v.number() }))
    .mutation(async ({ args: { threadId, userId }, ctx }) => {
        const key = mediaStopKey(threadId, userId);

        await releaseClaim(ctx, MEDIA_STOP_SCOPE, key);
        await claimOnce(ctx, MEDIA_STOP_SCOPE, key, MEDIA_STOP_TTL_MS, userId);

        // A locked chat takes no placeholder text (as `failAbandonedMediaJob`): the mark alone still stops the job.
        const thread = await ctx.db.get("threads", threadId);

        if (thread && isThreadLocked(thread)) {
            return { stopped: 0 };
        }

        const pending = await ctx.db
            .query("messages")
            .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", threadId).eq("status", "pending").eq("tool", false))
            .collect();
        let stopped = 0;

        for (const row of pending) {
            if (!MEDIA_MARKERS.has(row.text ?? "") || mediaRunBy(row.providerMetadata) !== userId) {
                continue;
            }

            await patchRow(ctx.db, "messages", row, {
                message: { content: [{ text: STOPPED_MEDIA_TEXT, type: "text" }], role: "assistant" },
                providerMetadata: withStoppedMark(row.providerMetadata),
                status: "success",
                text: STOPPED_MEDIA_TEXT,
            });
            stopped += 1;
        }

        return { stopped };
    });

/**
 * Stop the caller's media runs in a chat: the ones on the queue and the one in the provider's call. Needs write access to the chat,
 * as a send does; a denied caller gets not found, as for any chat they cannot reach.
 */
export const stopMediaGeneration = authMutation
    .use(rateLimit("chat/update"))
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.object({ stopped: v.number() }))
    .mutation(async ({ args: { threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        // The grant read from the primary, so a revoked writer a replica still lists cannot stop anything.
        throwUnlessGranted(await threadGateOutcome(context, { level: "write", primary: true, threadId, unlockProof, userId }));

        return await context.runMutation(internal.chat.media_stop.recordMediaStop, { threadId, userId });
    });

/** Whether the caller's stop of this chat came at or after `since` (when the job's request was taken). Reads only. */
export const stoppedMediaSince = internalQuery
    .input({ since: v.number(), threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args: { since, threadId, userId }, ctx }) => {
        const stoppedAt = await claimedAtOf(ctx, MEDIA_STOP_SCOPE, mediaStopKey(threadId, userId));

        return stoppedAt !== null && stoppedAt >= since;
    });
