/**
 * A reply the person paused (`chat/run-pause.ts`) holds the chat's delegated work too: a queued sub-agent run does not
 * start and an ended one does not post its result while it stands. Releasing is one scheduled mutation, safe to repeat.
 */
import { internal } from "../../_generated/internal";
import type { MutationCtx, QueryCtx } from "../../_generated/server";

/** A thread has one or two live replies; the bound is for a runaway one. */
const LIVE_READ = 10;

/** How long a paused run keeps its place before it times out, like an unanswered tool approval. */
export const HELD_PAUSE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether a reply of the thread is paused by its person. */
export const isThreadHeld = async (ctx: Pick<QueryCtx, "db">, threadId: string): Promise<boolean> => {
    for (const status of ["pending", "streaming"]) {
        const live = await ctx.db
            .query("persistentStreams")
            .withIndex("by_threadId_status", (q) => q.eq("threadId", threadId).eq("status", status))
            .take(LIVE_READ);

        if (live.some((stream) => stream.pauseHeld === true)) {
            return true;
        }
    }

    return false;
};

/**
 * Ends what a pause held. Called wherever a held pause ends: resumed, stopped or superseded starts the queued runs; `cancel`
 * (the pause expired, nobody is waiting for them) ends them uncharged instead.
 */
export const releaseHeldWork = async (ctx: Pick<MutationCtx, "scheduler">, threadId: string, { cancel = false } = {}): Promise<void> => {
    await ctx.scheduler.runAfter(0, internal.sub_agents.functions.releaseHeldRuns, { ...(cancel && { cancel }), parentThreadId: threadId });
};
