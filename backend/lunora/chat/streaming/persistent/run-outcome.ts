import type { Id } from "../../../_generated/dataModel";
import type { QueryCtx } from "../../../_generated/server";

/**
 * Where a run named by id stands when a stop found it no longer live:
 * - `not_found`: no such run in this thread (never one, or purged after its retention);
 * - `superseded`: a newer run or edit has started in the thread since (`threads.runSeq` passed the run's own), so the caller's run
 *   is over and another is the thread's now; the counter outlives the streams, so a purged replacement still counts;
 * - `finished`: it is the thread's latest run and has ended, so the stop is a no-op the caller may repeat.
 * `status` is the run's final status; a run that failed reads `error` though its last chunk closed the stream as `done`.
 */
export type RunStopOutcome = { outcome: "finished"; status: string } | { outcome: "not_found" } | { outcome: "superseded"; status: string };

export const readRunStopOutcome = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, streamId: string): Promise<RunStopOutcome> => {
    // By a `where` read, not `db.get`: the id came from a request and may not be one.
    const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId as Id<"persistentStreams">, threadId } });

    if (!stream) {
        return { outcome: "not_found" };
    }

    const thread = await ctx.db.get("threads", threadId);
    const status = stream.runFailed ? "error" : stream.status;

    return { outcome: (thread?.runSeq ?? 0) > (stream.runSeq ?? 0) ? "superseded" : "finished", status };
};
