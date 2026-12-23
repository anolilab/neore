/**
 * A reply the person paused (`chat/run-pause.ts`) holds the work it delegated too: its queued sub-agent runs do not start and
 * no result is posted into the chat while it stands. Only the thread owner's own reply holds anything (only theirs can
 * delegate), and only the runs sent since it started: a collaborator's pause, an earlier reply's queue and a message the
 * owner sent a worker directly go on. Ending the pause releases or cancels them in the same transaction. A pause of a bot
 * or of everything (`pause-scope.ts`) holds every queued run it covers on top of that, and never cancels one.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { pauseScopeOfThread } from "./pause-scope";

/** A thread has one or two live replies; the bound is for a runaway one. */
const LIVE_READ = 10;

/** How long a paused run keeps its place before it times out, like an unanswered tool approval. */
export const HELD_PAUSE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** When the thread owner's paused reply started, or `undefined` when no pause of theirs holds the thread. */
const heldSince = async (ctx: Pick<QueryCtx, "db">, threadId: string): Promise<number | undefined> => {
    const thread = await ctx.db.get("threads", threadId as Id<"threads">);

    for (const status of ["pending", "streaming"]) {
        const live = await ctx.db
            .query("persistentStreams")
            .withIndex("by_threadId_status", (q) => q.eq("threadId", threadId).eq("status", status))
            .take(LIVE_READ);
        const held = live.find((stream) => stream.pauseHeld === true && stream.userId === thread?.userId);

        if (held !== undefined) {
            return held._creationTime;
        }
    }

    return undefined;
};

/** Whether the owner's paused reply holds results off the thread. */
export const isThreadHeld = async (ctx: Pick<QueryCtx, "db">, threadId: string): Promise<boolean> => (await heldSince(ctx, threadId)) !== undefined;

/** Whether `run` was sent by the reply that started at `since`, rather than before it or by the owner directly. */
export const isSentByReply = (run: Pick<Doc<"subAgentRuns">, "createdAt" | "dispatchedBy">, since: number): boolean =>
    run.dispatchedBy !== "user" && run.createdAt >= since;

type HeldRun = Pick<Doc<"subAgentRuns">, "createdAt" | "dispatchedBy" | "parentThreadId">;

/** Held by the paused reply that sent it, whatever else holds it. */
export const isRunHeldByReply = async (ctx: Pick<QueryCtx, "db">, run: HeldRun): Promise<boolean> => {
    const since = await heldSince(ctx, run.parentThreadId);

    return since !== undefined && isSentByReply(run, since);
};

/** Held by the reply that sent it, or by a pause of its owner's (their bot, or everything), which holds every queued run it covers. */
export const isRunHeld = async (ctx: Pick<QueryCtx, "db">, run: HeldRun): Promise<boolean> =>
    (await pauseScopeOfThread(ctx, run.parentThreadId)) !== undefined || (await isRunHeldByReply(ctx, run));

export type EndedPause = Pick<Doc<"persistentStreams">, "_creationTime" | "threadId" | "userId">;

/** Starts what the ended pause held. Called where a held pause is resumed or superseded, after the hold is cleared. */
export const releaseHeldWork = async (ctx: MutationCtx, stream: EndedPause): Promise<void> => {
    // Loaded lazily: the sub-agent module reads this one.
    const { releaseHeldRuns } = await import("../../sub-agents/functions");

    await releaseHeldRuns(ctx, stream);
};

/** Ends what the pause held, for a pause that expired or that its owner stopped. */
export const cancelHeldWork = async (ctx: MutationCtx, stream: EndedPause): Promise<void> => {
    const { cancelHeldRuns } = await import("../../sub-agents/functions");

    await cancelHeldRuns(ctx, stream);
};
