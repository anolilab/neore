import type { Id } from "../../../_generated/dataModel";
import type { QueryCtx } from "../../../_generated/server";

/**
 * Where a run named by id stands when a stop found it no longer live:
 * - `not_found`: no such run in this thread (never one, or purged after its retention);
 * - `superseded`: the thread has started a newer run since, so the caller's run is over and another one is the thread's now;
 * - `finished`: it is the thread's latest run and has ended, so the stop is a no-op the caller may repeat.
 * Streams are created in order, so one created at or after this one is newer; a tie counts as newer (fails closed).
 */
export type RunStopOutcome = { outcome: "finished"; status: string } | { outcome: "not_found" } | { outcome: "superseded"; status: string };

export const readRunStopOutcome = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, streamId: string): Promise<RunStopOutcome> => {
    // By a `where` read, not `db.get`: the id came from a request and may not be one.
    const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId as Id<"persistentStreams">, threadId } });

    if (!stream) {
        return { outcome: "not_found" };
    }

    const { page } = await ctx.db.persistentStreams.findMany({ limit: 2, orderBy: [{ _creationTime: "desc" }], where: { threadId } });
    const newer = page.some((other) => other._id !== stream._id && other._creationTime >= stream._creationTime);

    return { outcome: newer ? "superseded" : "finished", status: stream.status };
};
