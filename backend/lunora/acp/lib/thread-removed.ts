import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { endHostStream } from "../../chat/streaming/persistent/host";
import { patchRow } from "../../lib/patch";
import { isWorkerThread } from "../../sub-agents/worker-thread";
import { LIVE_STREAM_BATCH, sendHostCancel, settleWorkerRun } from "./finish";
import { isHostRunThread } from "./host-thread";
import { endSessionRow, sessionOfThread } from "./sessions";
import { forkStartLapsed, startCallOf } from "./undecided-fork";
import { withdrawPermissionAnswers, withdrawSend, withdrawUnclaimedStart } from "./withdraw";

/**
 * A host thread was deleted (soft or hard): its live turn and its session go with it. Without this the turn stays
 * `running` until the reaper times it out, the desktop keeps posting into a thread nobody can open, and the session
 * reads as live.
 *
 * The turn ends without a reply (the thread is going away, and `saveHostReply` would only add a row for the delete
 * to catch), its host is asked to cancel while the session still counts as live (a cancel is refused for an ended
 * one), and then the session is ended. The row stays as the tombstone `session_open` reads to tell the desktop the
 * session is over: with it gone, a redelivered open would make a new thread. Idempotent, so every delete path and a
 * paged hard delete may call it again.
 *
 * A soft delete can be undone (`restoreHostThread`); a hard delete cannot.
 */
export const endHostThread = async (ctx: MutationCtx, thread: Pick<Doc<"threads">, "_id" | "runner">, now: number): Promise<void> => {
    if (!isHostRunThread(thread)) {
        return;
    }

    // The line behind a worker's current run ends first, or the end of that run would start the next message here.
    if (await isWorkerThread(ctx, thread._id)) {
        const { cancelQueuedWorkerRuns } = await import("../../sub-agents/functions");

        await cancelQueuedWorkerRuns(ctx, thread._id);
    }

    for (;;) {
        const { page: live } = await ctx.db.persistentStreams.findMany({
            limit: LIVE_STREAM_BATCH,
            where: { producer: "host", status: { in: ["pending", "streaming"] }, threadId: thread._id },
        });
        let ended = 0;

        for (const stream of live) {
            const wasLive = await endHostStream(ctx, stream, { reason: "stopped", status: "done" }, now);

            if (wasLive) {
                // A prompt or answer the computer has not taken must not be delivered once the thread is gone.
                await withdrawSend(ctx, stream, now);
                await withdrawPermissionAnswers(ctx, stream, now);
                await sendHostCancel(ctx, stream, now);
                // A worker run waiting on this turn ends with the thread.
                await settleWorkerRun(ctx, stream, { kind: "cancelled" });
                ended += 1;
            }
        }

        if (live.length < LIVE_STREAM_BATCH || ended === 0) {
            break;
        }
    }

    const session = await sessionOfThread(ctx, thread._id);

    if (session && session.status !== "ended") {
        await endSessionRow(ctx, session, now);

        // A fork's start the computer has not taken is taken back with its chat. Only a fork's: a chat deleted and restored comes back
        // `offline` and may still be waiting on its first start.
        if (session.awaitingForkResult === true && session.status === "starting") {
            await withdrawUnclaimedStart(ctx, session, now);
        }
    }
};

/** Whether the computer took this session's `acp_start`: one still claimed or answered can be followed by the agent's open report. */
const startWasTaken = async (ctx: MutationCtx, session: Pick<Doc<"acpSessions">, "createdAt" | "deviceId" | "threadId" | "userId">): Promise<boolean> => {
    const call = await startCallOf(ctx, session);

    return call?.status === "claimed" || call?.status === "completed";
};

/**
 * A soft-deleted host thread was restored (undo). The session the delete ended comes back `offline`: not live, but no
 * longer a tombstone, so a desktop that still holds the session posts its next turn into the thread again (a post
 * moves the status on) and a redelivered `session_open` is no longer told the session is over. Whether the host is
 * still there is not known here; a session the desktop had closed itself stays `offline` too, and nothing posts to
 * it. The turn the delete cut short stays ended. Idempotent.
 * A session of a device that was removed since stays ended.
 */
export const restoreHostThread = async (ctx: MutationCtx, thread: Pick<Doc<"threads">, "_id" | "runner">, now: number): Promise<void> => {
    if (!isHostRunThread(thread)) {
        return;
    }

    const session = await sessionOfThread(ctx, thread._id);

    // A fork the agent never opened stays ended when the delete came before the computer took its `acp_start`: that start is withdrawn or
    // lapses, and a session brought back as `offline` would wait on a start that can no longer open it. A start the computer already took
    // (`claimed`, or done) can still be answered by the agent's `session_open`, so that session comes back like any other, unless the restore
    // is itself past the start's lapse (`forkStartLapsed`): the agent cannot open any more, so the session stays ended rather than wait for it.
    if (session?.awaitingForkResult === true && (!(await startWasTaken(ctx, session)) || (await forkStartLapsed(ctx, session, now)))) {
        return;
    }

    // A revoked device is deleted, and its sessions stay ended: nothing is left to post.
    if (session?.status === "ended" && (await ctx.db.devices.findFirst({ where: { _id: session.deviceId } }))) {
        // A fork that still waits on its agent's report holds its source again: the delete took the mark (`endSessionRow`), and the agent may
        // yet fork the source's session, so a turn sent into the source meanwhile would be in the fork and not in its chat. The source is the
        // parent of the branch link, which stays until the agent reports; `hasUndecidedFork` lets go once the start lapses.
        const link =
            session.awaitingForkResult === true ? await ctx.db.threadRelationships.findFirst({ where: { branchType: "branch", threadId: thread._id } }) : null;

        await patchRow(ctx.db, "acpSessions", session, {
            status: "offline",
            updatedAt: now,
            ...(link && { forkSourceThreadId: link.parentThreadId }),
        });
    }
};
