import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { endHostStream } from "../../chat/streaming/persistent/host";
import { patchRow } from "../../lib/patch";
import { isWorkerThread } from "../../sub-agents/worker-thread";
import { LIVE_STREAM_BATCH, sendHostCancel, settleWorkerRun } from "./finish";
import { isHostRunThread } from "./host-thread";
import { settleRun } from "./run-origin";
import { endSessionRow, sessionOfThread } from "./sessions";
import { clearMovePlansOf } from "./move-plan";
import { forkStartLapsed, startWasTaken } from "./undecided-fork";
import { withdrawPermissionAnswers, withdrawQuestionAnswers, withdrawSend, withdrawSteersOfThread, withdrawUnclaimedStart } from "./withdraw";

/**
 * A host thread was deleted (soft or hard): its live turn and its session go with it. Without this the turn stays
 * `running` until the reaper times it out, the desktop keeps posting into a thread nobody can open, and the session
 * reads as live.
 *
 * The turn ends without a reply (the thread is going away, and `saveHostReply` would only add a row for the delete
 * to catch), its host is asked to cancel while the session still counts as live (a cancel is refused for an ended
 * one), and then the session is ended. The row stays as the tombstone `session_open` reads to tell the desktop the
 * session is over: with it gone, a redelivered open would make a new thread. A hard delete takes the row at its end and
 * leaves a record of the session in its place (`session-over.ts#recordSessionGone`), which `session_open` reads the
 * same way. Idempotent, so every delete path and a paged hard delete may call it again.
 *
 * The agent's process is not ended from here: its computer asks, and is told a moment later (`session-over.ts`), so an Undo finds it running.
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

    // Words added to a turn that the computer has not taken are not delivered for a chat that is gone, whether or not a turn is live.
    await withdrawSteersOfThread(ctx, thread._id, now);

    // repo-rule-disable-next-line endless-mutation-loop -- a thread has at most one live host stream (ingest answers busy to a second), so a pass ends one; LIVE_STREAM_BATCH only bounds a thread that broke that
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
                await withdrawQuestionAnswers(ctx, stream, now);
                await sendHostCancel(ctx, stream, now);
                // A worker run waiting on this turn ends with the thread.
                await settleWorkerRun(ctx, stream, { kind: "cancelled" });
                // So does what a schedule started: nobody can see any more what it did.
                await settleRun(ctx, stream, { kind: "stopped", text: "" });
                ended += 1;
            }
        }

        if (live.length < LIVE_STREAM_BATCH || ended === 0) {
            break;
        }
    }

    const session = await sessionOfThread(ctx, thread._id);

    // A list of paths a move's plan left unread goes with the chat, now and not at the ten-minute mark.
    if (session) {
        await clearMovePlansOf(ctx, [session]);
    }

    if (session && session.status !== "ended") {
        await endSessionRow(ctx, session, now);

        // A fork's start the computer has not taken is taken back with its chat. Only a fork's: a chat deleted and restored comes back
        // `offline` and may still be waiting on its first start.
        if (session.awaitingForkResult === true && session.status === "starting") {
            await withdrawUnclaimedStart(ctx, session, now);
        }
    }
};

/**
 * A soft-deleted host thread was restored (undo). The session the delete ended comes back `offline`: not live, but no
 * longer a tombstone, so a desktop that still holds the session posts its next turn into the thread again (a post
 * moves the status on) and a redelivered `session_open` is no longer told the session is over. Whether the host is
 * still there is not known here, except when it was told to end the agent (`agentStoppedAt`), which leaves the session ended; a session the desktop had closed itself stays `offline` too, and nothing posts to
 * it. The turn the delete cut short stays ended. Idempotent.
 * A session of a device that was removed since stays ended.
 */
export const restoreHostThread = async (ctx: MutationCtx, thread: Pick<Doc<"threads">, "_id" | "runner">, now: number): Promise<void> => {
    if (!isHostRunThread(thread)) {
        return;
    }

    const session = await sessionOfThread(ctx, thread._id);

    // A session whose start failed (`openFailed`) was ended by that failure, not by the delete: it stays ended and marked, so the restored chat
    // goes on with the next send (`canReopenSession`). Brought back `offline` it would wait for an agent that never opened, and every send would fail.
    if (session?.openFailed === true) {
        return;
    }

    // A session the app's stop ended (`stoppedBy`) stays ended too: nothing is there to take a turn, and the restored chat goes on with the next send in a new one.
    if (session?.stoppedBy !== undefined) {
        return;
    }

    // The computer was told to end the agent, so nothing is there to take a turn: the session stays ended, as one closed at the computer.
    if (session?.agentStoppedAt !== undefined) {
        return;
    }

    // A fork the agent never opened stays ended when the delete came before the computer took its `acp_start`: that start is withdrawn or
    // lapses, and a session brought back as `offline` would wait on a start that can no longer open it. A start the computer already took
    // (`claimed`, or done) can still be answered by the agent's `session_open`, so that session comes back like any other, unless the restore
    // is itself past the start's lapse (`forkStartLapsed`): the agent cannot open any more, so the session stays ended rather than wait for it.
    if (session?.awaitingForkResult === true && (!(await startWasTaken(ctx, session)) || (await forkStartLapsed(ctx, session, now)))) {
        return;
    }

    // A revoked device is deleted, and its sessions stay ended: nothing is left to post.
    if (session?.status === "ended" && (await ctx.db.devices.findFirst({ where: { _id: session.deviceId } }))) {
        // A fork that still waits on its agent's report keeps holding its source: the delete left the mark in place while the claimed start was
        // live (`endSessionRow`), so the restore only has to leave it. A row deleted before that rule (mark already cleared) gets it back from
        // the branch link, the parent of which is the source; `hasUndecidedFork` lets go once the start lapses.
        const link =
            session.awaitingForkResult === true && session.forkSourceThreadId === undefined
                ? await ctx.db.threadRelationships.findFirst({ where: { branchType: "branch", threadId: thread._id } })
                : null;

        await patchRow(ctx.db, "acpSessions", session, {
            status: "offline",
            updatedAt: now,
            ...(link && { forkSourceThreadId: link.parentThreadId }),
        });
    }
};
