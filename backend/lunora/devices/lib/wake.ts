/**
 * The end of a background command that wakes its chat: the computer's signed report is taken here, once per command, and
 * the woken turn is claimed, charged and queued (`../wake.ts`). The turn is one nobody typed, so it answers to what a pull
 * request watch's does; it gets no tools, so it can start nothing and no other wake follows from it.
 */
import { internal } from "../../_generated/internal";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { threadIsShared } from "../../agent/live-grant";
import { setInputNeeded } from "../../agent/table-writes";
import { modelOfThread } from "../../agent/thread-model";
import { activeGoalsOf } from "../../chat/goals/rows";
import { ownerRequestOpen } from "../../chat/lib/owner-run-guard";
import { hasStreamingEdit } from "../../chat/lib/streaming-edit";
import { cutText } from "../../lib/cut-text";
import { enqueueJobAfterCommit } from "../../lib/job-queue";
import { JOB_LEASE_MS } from "../../lib/job-once";
import { patchRow } from "../../lib/patch";
import { notify } from "../../notifications/notify";
import { wakeLeaseHeld } from "../../source-control/pr-watch-wake-lease";
import { chargeRound, refundRoundKeys, roundQuotaKeys, roundWindowEnds } from "../../tasks/account";
import { isDeviceEligibleThread } from "../internal";
import { MAX_WAKE_OUTPUT_BYTES } from "./constants";
import { runningCommandsEnd } from "./jobs";
import { isTerminalCallStatus } from "./state";
import { wakePayer } from "./wake-payer";

/** How long a claimed wake holds the chat: longer than its job can run, as a pull request watch's (`PR_WATCH_WAKE_LEASE_MS`). */
const COMMAND_WAKE_LEASE_MS = JOB_LEASE_MS + 5 * 60_000;

/** A chat still busy this long after the command ended is not asked again: the computer drops its report soon (`REPORT_KEPT` in `jobs.rs`). */
const GIVE_UP_AFTER_SECONDS = 55 * 60;

/** How long a wake that waits for a busy chat stays shown and stoppable; renewed as the computer asks again, every 30 s. */
const WAITING_SHOWN_MS = 5 * 60_000;

/** Pending rows one check reads; a chat has one per reply being written. */
const PENDING_ROWS = 20;

/** A reply whose row is still unfinished. Rows after `ownAfterOrder` are the asking wake's own. */
const hasPendingReply = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">, ownAfterOrder: number | undefined): Promise<boolean> => {
    const rows = await ctx.db
        .query("messages")
        .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", threadId).eq("status", "pending"))
        .take(PENDING_ROWS);

    return rows.some((row) => ownAfterOrder === undefined || row.order <= ownAfterOrder);
};

/**
 * The chat is at something a woken turn would talk over: a reply or an edit running or paused, a request or question that
 * waits for the owner, or a goal at work. A wake asking about its own run passes the `order` its prompt follows.
 */
export const isChatBusy = async (ctx: Pick<MutationCtx, "db">, thread: Doc<"threads">, now: number, ownAfterOrder?: number): Promise<boolean> => {
    const liveReply = await ctx.db.persistentStreams.findFirst({ where: { status: { in: ["pending", "streaming"] }, threadId: thread._id as string } });

    if (liveReply !== null || (await hasStreamingEdit(ctx, thread._id)) || (await hasPendingReply(ctx, thread._id, ownAfterOrder))) {
        return true;
    }

    if (await ownerRequestOpen(ctx, thread, now)) {
        return true;
    }

    const goals = await activeGoalsOf(ctx, thread._id);

    return goals.length > 0;
};

/** What the computer signed about a command that ended, as far as it is used. */
export interface CommandEnd {
    callId: string;
    endedSecondsAgo: number;
    exitCode?: number;
    jobId: string;
    output: string;
    reason?: string;
    truncated: boolean;
}

/** The last {@link MAX_WAKE_OUTPUT_BYTES} of `text`: the computer cuts it already, and is not trusted to have. */
const tailOf = (text: string): string => {
    const bytes = new TextEncoder().encode(text);

    return bytes.length <= MAX_WAKE_OUTPUT_BYTES ? text : new TextDecoder().decode(bytes.slice(-MAX_WAKE_OUTPUT_BYTES));
};

export const readCommandEnd = (report: Record<string, unknown>): CommandEnd | null => {
    const { callId, endedSecondsAgo, exitCode, jobId, output, reason, truncated } = report;

    if (typeof callId !== "string" || typeof jobId !== "string" || typeof output !== "string") {
        return null;
    }

    return {
        callId,
        endedSecondsAgo: typeof endedSecondsAgo === "number" ? endedSecondsAgo : 0,
        jobId,
        output: tailOf(output),
        truncated: truncated === true,
        ...(typeof exitCode === "number" && Number.isSafeInteger(exitCode) && { exitCode }),
        ...(typeof reason === "string" && { reason: cutText(reason, 200) }),
    };
};

/** The person is told that a command ended and no reply was written. The computer's name alone: the chat may be locked or shared by now. */
export const tellCommandEnded = async (ctx: MutationCtx, call: Doc<"deviceCalls">): Promise<void> => {
    await notify(ctx, {
        dedupeKey: `command-wake:${String(call._id)}`,
        link: `/chat/${String(call.threadId)}`,
        title: call.deviceName,
        type: "command_ended",
        userId: call.userId,
    });
};

/**
 * Takes the signed report of a command's end: `false` when the computer shall ask again (the chat is busy with a reply or
 * another wake, or the call's result is not in yet), `true` when nothing more is to come of it. In that case the woken turn
 * is queued, or there is none and, where the chat is still there, the person is told why not by a notice.
 */
export const takeCommandEnd = async (ctx: MutationCtx, device: Doc<"devices">, ended: CommandEnd): Promise<boolean> => {
    const { userId } = device;
    const call = await ctx.db.deviceCalls.findFirst({ where: { _id: ended.callId as Doc<"deviceCalls">["_id"], deviceId: device._id, userId } });

    // Taken already, stopped, read by the agent, or never owed one.
    if (call?.jobWake !== true || call.threadId === undefined) {
        return true;
    }

    // The result that names the job is still on its way.
    if (!isTerminalCallStatus(call.status)) {
        return false;
    }

    const { threadId } = call;
    const thread = await ctx.db.get("threads", threadId);

    if (call.jobId !== ended.jobId || thread === null || thread.userId !== userId || thread.deleted === true || thread.deletingAt !== undefined) {
        await ctx.db.patch("deviceCalls", call._id, { jobExpiresAt: 0, jobWake: false });

        return true;
    }

    const isBusy = (await isChatBusy(ctx, thread, ctx.now)) || (await wakeLeaseHeld(ctx, userId, threadId, ctx.now));

    if (isBusy && ended.endedSecondsAgo < GIVE_UP_AFTER_SECONDS) {
        // Still owed, so its row must not lapse: it is counted against the chat's limit and the person can still stop it.
        if (call.jobEndedAt === undefined || (call.jobExpiresAt ?? 0) < ctx.now + WAITING_SHOWN_MS / 2) {
            await ctx.db.patch("deviceCalls", call._id, { jobEndedAt: ctx.now - ended.endedSecondsAgo * 1000, jobExpiresAt: ctx.now + WAITING_SHOWN_MS });
        }

        return false;
    }

    // It runs no more, and what becomes of its wake is decided now.
    await ctx.db.patch("deviceCalls", call._id, { jobExpiresAt: 0, ...(ended.exitCode !== undefined && { exitCode: ended.exitCode }) });

    // The last command ended, so none waits for the person any more (`person-wait.ts`).
    if ((await runningCommandsEnd(ctx, threadId, ctx.now)) === undefined) {
        await setInputNeeded(ctx.db, threadId, undefined);
    }

    const isOwnersAlone = isDeviceEligibleThread(thread, userId, await threadIsShared(ctx, thread));
    const payer = !isBusy && isOwnersAlone ? await wakePayer(ctx, thread, userId) : undefined;
    const charged = payer === undefined ? [] : roundQuotaKeys(payer);
    // The windows before and after the charge: a refund is paid only into one both name (`refundRoundKeys`).
    const endsBefore = await roundWindowEnds(ctx, userId, charged);

    if (payer === undefined || !(await chargeRound(ctx, userId, payer))) {
        await ctx.db.patch("deviceCalls", call._id, { jobWake: false });
        await tellCommandEnded(ctx, call);

        return true;
    }

    const endsAfter = await roundWindowEnds(ctx, userId, charged);
    const claim = ctx.now + COMMAND_WAKE_LEASE_MS;

    await patchRow(ctx.db, "deviceCalls", call, {
        jobWake: false,
        wakeEnd: {
            output: ended.output,
            truncated: ended.truncated,
            ...(ended.exitCode !== undefined && { exitCode: ended.exitCode }),
            ...(ended.reason !== undefined && { reason: ended.reason }),
        },
        wakeLeaseUntil: claim,
        wakeRefund: { keys: charged, windowEnds: endsBefore.map((end, index) => Math.min(end, endsAfter[index] ?? end)) },
    });

    await enqueueJobAfterCommit(
        ctx,
        internal.devices.wake.runCommandWake,
        {
            callId: call._id,
            claim,
            model: modelOfThread(thread),
            organizationId: thread.organizationId ?? null,
            threadId: threadId as string,
            userId,
        },
        {
            once: {
                jobId: `command-wake:${String(call._id)}:${String(claim)}`,
                onLapse: { args: { answered: false, callId: call._id, claim }, ref: internal.devices.wake.finishCommandWake },
                userId,
            },
            shardKey: userId,
        },
    );

    return true;
};

/**
 * Ends a claimed wake, once: the chat is free again, a round the model was never asked with is given back, and a wake that
 * wrote no reply is told as a notice. A claim that is not this one's is left alone.
 */
export const endCommandWake = async (ctx: MutationCtx, call: Doc<"deviceCalls">, claim: number, answered: boolean): Promise<void> => {
    if (call.wakeLeaseUntil !== claim) {
        return;
    }

    if (call.wakeRefund !== undefined) {
        await refundRoundKeys(ctx, call.userId, call.wakeRefund.keys, call.wakeRefund.windowEnds, ctx.now);
    }

    await patchRow(ctx.db, "deviceCalls", call, { wakeEnd: undefined, wakeLeaseUntil: undefined, wakeRefund: undefined });

    if (!answered) {
        await tellCommandEnded(ctx, call);
    }
};
