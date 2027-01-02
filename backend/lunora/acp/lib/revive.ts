/**
 * A host turn the reaper timed out, taken up again by its own computer. A laptop asleep for longer than `HOST_STREAM_IDLE_MS` is
 * silent, not dead, and its agent may well be running still: the next post of that same turn continues the reply. What the reaping
 * wrote is undone first (the failed reply, the stop it sent, the thread's status), so nothing is lost or shown twice, and the turn
 * ends as any other when it does. A computer that never comes back leaves the timeout as it was.
 *
 * Only a timeout is taken up: a stop, a revoke, the host's own end or a newer turn in the thread is final, and so is a turn whose
 * reaping reached somebody else (a worker run told it failed, a pull request guide marked failed), the computer having been told to
 * stop it, a chat locked since, one older than the turn cap, a run whose task did something else since, and one whose trigger was changed.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { deleteMessages } from "../../agent/messages";
import { patchThread } from "../../agent/table-writes";
import { isThreadLocked } from "../../lib/thread-lock";
import { patchRow } from "../../lib/patch";
import { noteShardDue } from "../../lib/shard-housekeeping";
import { HOST_STREAM_IDLE_MS, HOST_TURN_MAX_MS } from "./constants";
import { newestHostStream } from "./host-streams";
import { mayReopenRun, reopenRun } from "./run-origin";
import { takeBackReaperCancel } from "./withdraw";

type Stream = Doc<"persistentStreams">;

/** Whether somebody was already told this turn failed, which cannot be taken back. */
const wasReportedElsewhere = async (ctx: MutationCtx, stream: Stream): Promise<boolean> => {
    const threadId = stream.threadId as Id<"threads">;
    const runs = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_childThreadId", (q) => q.eq("childThreadId", threadId))
        .take(20);

    if (runs.some((run) => run.runner?.kind === "host" && run.hostTurnId === stream.hostTurnId)) {
        return true;
    }

    return (await ctx.db.pullRequestGuides.findFirst({ where: { threadId, userId: stream.userId } })) !== null;
};

/** Whether the turn timed out so lately that its computer may still go on with it: until then nothing is to be written behind it. */
export const mayBeTakenUp = (stream: Stream, now: number): boolean =>
    stream.hostEndReason === "timeout" && stream.status === "timeout" && now < stream._creationTime + HOST_TURN_MAX_MS;

/** The stream live again, or undefined when it stays ended. Writes nothing in that case. */
export const reviveTimedOutStream = async (
    ctx: MutationCtx,
    args: { isHeard: boolean; now: number; stream: Stream; thread: Doc<"threads"> },
): Promise<Stream | undefined> => {
    const { isHeard, now, stream, thread } = args;

    if (!mayBeTakenUp(stream, now) || isThreadLocked(thread)) {
        return undefined;
    }

    const newest = await newestHostStream(ctx, stream.threadId as Id<"threads">, ["pending", "streaming", "done", "error", "timeout"]);

    if (newest !== undefined && newest._id !== stream._id) {
        return undefined;
    }

    if (await wasReportedElsewhere(ctx, stream)) {
        return undefined;
    }

    // Its task runs again, or is gone: the turn stays given up, which its computer hears as the answer to this post, and stops the agent.
    if (!(await mayReopenRun(ctx, stream))) {
        return undefined;
    }

    if (!(await takeBackReaperCancel(ctx, stream, now))) {
        return undefined;
    }

    const threadId = stream.threadId as Id<"threads">;
    const reply = stream.hostReplyId === undefined ? null : await ctx.db.get("messages", stream.hostReplyId as Id<"messages">);

    if (reply) {
        await deleteMessages(ctx, [reply]);
    }

    const expiresAt = Math.min(now + HOST_STREAM_IDLE_MS, stream._creationTime + HOST_TURN_MAX_MS);
    // While the agent was not heard of, whether it has the prompt is still for the computer to say.
    const hostState = isHeard ? ("running" as const) : ("received" as const);
    const revived = { expiresAt, hostRevivedAt: now, hostState, status: "streaming" as const };

    await patchRow(ctx.db, "persistentStreams", stream, { ...revived, hostEndReason: undefined, hostReplyId: undefined });
    // The saved reply was the thread's newest row: its end writes the real one, and the leaf must not point at the row that is gone.
    await patchThread(ctx.db, threadId, {
        ...(reply && thread.activeLeafMessageId === reply._id && { activeLeafMessageId: stream.messageId as Id<"messages"> }),
        status: "running",
        updatedAt: now,
    });
    await noteShardDue(ctx, expiresAt);

    await reopenRun(ctx, stream);

    const live: Stream = { ...stream, ...revived };

    delete live.hostEndReason;
    delete live.hostReplyId;

    return live;
};
