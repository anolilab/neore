/**
 * "Retry now" for a run that is waiting out a provider's rate limit
 * (`chat/lib/rate-limit-pause.ts`). Stopping it is the ordinary stop
 * (`abortThreadStream`); this ends the wait early instead.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { authMutation, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { pauseScopeOfThread, throwPaused } from "./lib/pause-scope";
import { threadGateOutcome, throwUnlessGranted } from "./lib/thread-gate";

/**
 * Resume the thread's paused run now. Same caller check as Stop (write access to the thread). The resume is the one the
 * pause queued for its retry time, queued again for now: whichever runs first claims the pause, the other does nothing,
 * so a double click or a click at the moment the wait ends resumes the run once.
 */
export const retryRateLimitedRun = authMutation
    .use(rateLimit("chat/stream"))
    .input({
        /** The pause the person saw: a Resume of an earlier one does nothing to the reply's current pause. */
        pauseId: v.optional(v.string().max(MAX_LENGTH.short)),
        /** The one paused reply a manual Resume is for; absent: every paused reply of the thread (Retry now). */
        streamId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ resumed: v.boolean() }))
    .mutation(async ({ args: { pauseId, streamId, threadId, unlockProof }, ctx }) => {
        const { userId } = ctx.user;

        throwUnlessGranted(
            await threadGateOutcome(ctx, { level: "write", primary: true, threadId, unlockProof, userId }),
            "Write access denied to this thread",
        );

        const stream =
            streamId === undefined ? null : await ctx.db.persistentStreams.findFirst({ where: { _id: streamId as Id<"persistentStreams">, threadId } });

        const thread = stream?.pauseHeld === true ? await ctx.db.get("threads", threadId) : null;

        // Refused aloud: the mutation below would skip it and answer `resumed: false`.
        if (stream?.pauseHeld === true && stream.userId !== userId && thread?.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Only the person whose reply this is, or the chat's owner, can resume it.");
        }

        const paused = await pauseScopeOfThread(ctx, threadId, userId);

        if (paused !== undefined) {
            throwPaused(paused);
        }

        const resumed = await ctx.runMutation(internal.chat.streaming.persistent.library.retryPausedRunsNow, {
            ...(pauseId !== undefined && { pauseId }),
            resumedBy: userId,
            threadId,
            ...(streamId !== undefined && { streamId }),
        });

        ctx.log.event("chat.retry_rate_limited_run", { resumed });

        return { resumed };
    });
