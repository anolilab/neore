/**
 * What the end of an `acp_handoff` call means (`docs/agents/backend-acp.md`). The answer's own transaction only records and schedules:
 *
 * - A plan that answered schedules the blanking of its list of paths, as a move's does.
 * - A capture that answered turns its row to `captured` and schedules the switch (`acp/handoff.ts#runHandoffSwitch`). Any other end turns the row to `failed`
 *   with a closed reason and frees the chat.
 * - A delete turns the row to `deleted`, or keeps why it was not.
 */
import type { Doc } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { logger } from "../../lib/logger";
import { patchRow } from "../../lib/patch";
import { runAfterOnShard } from "../../lib/shard-scheduler";
import type { HandoffReason } from "./handoff-result";
import { carriedCountOf, parseHandoffOutput, reasonOfHandoffWord } from "./handoff-result";
import type { HandoffWork } from "./handoff-work";
import { failHandoff, handoffOfCall, handoffsOfThread } from "./handoff-work";
import { MOVE_PLAN_KEEP_MS, MOVE_READY_BOUND_MS } from "./move-marker";

interface CallEnd {
    error?: string;
    output?: string;
    status: "completed" | "denied" | "expired" | "failed";
}

export const reasonOfHandoffCall = (call: Pick<Doc<"deviceCalls">, "error" | "status">): HandoffReason =>
    call.status === "expired" ? "timed_out" : reasonOfHandoffWord(call.error);

/** A completed call whose answer is not the document it was asked for: a redelivery signs a bare `accepted`, so the work may have been done and nothing here can tell. */
const reasonOfEnd = (end: CallEnd): HandoffReason => {
    if (end.status !== "completed") {
        return reasonOfHandoffCall({ error: end.error, status: end.status });
    }

    return end.output?.trim() === "accepted" ? "interrupted" : "failed";
};

/**
 * Whether a capture that ended without its answer may have left the branch on the remote: the computer had the call, and did not say that it stopped before the
 * push or that the remote refused the branch. A crash, a deadline and a lost answer all look like that from here. "Had" is `claimedAt` and never the status:
 * a call whose lease lapsed is `pending` again (`acp/calls.ts#checkAcpCall`) while the computer still works on it.
 */
const mayHavePushed = (call: Pick<Doc<"deviceCalls">, "claimedAt">, end: CallEnd): boolean => {
    if (call.claimedAt === undefined) {
        return false;
    }

    const reason = reasonOfEnd(end);

    return end.status !== "denied" || reason === "interrupted" || reason === "push_unknown";
};

/** Takes the marker of this handoff off its session, so the chat's other actions are free. A marker of another call is left. */
export const freeHandoffSession = async (ctx: Pick<MutationCtx, "db">, row: HandoffWork): Promise<void> => {
    const session = await ctx.db.get("acpSessions", row.sessionId);

    if (session?.move?.callId === row.callId) {
        await patchRow(ctx.db, "acpSessions", session, { move: undefined, moveKind: undefined });
    }
};

const onCaptureEnded = async (ctx: MutationCtx, call: Doc<"deviceCalls">, end: CallEnd, now: number): Promise<void> => {
    const row = call.threadId === undefined ? undefined : await handoffOfCall(ctx, call.threadId, call._id as string);

    if (row?.state !== "planned" || row.userId !== call.userId) {
        return;
    }

    const captured = end.status === "completed" ? parseHandoffOutput(end.output) : undefined;

    if (captured?.phrase !== "captured") {
        await failHandoff(ctx, row, reasonOfEnd(end), now, { maybeOnRemote: mayHavePushed(call, end) });
        await freeHandoffSession(ctx, row);

        return;
    }

    await patchRow(ctx.db, "acpHandoffWork", row, {
        commitsAhead: captured.commits,
        fileCount: carriedCountOf(captured),
        seal: captured.seal,
        state: "captured",
        updatedAt: now,
    });

    const session = await ctx.db.get("acpSessions", row.sessionId);

    if (session?.move?.callId === row.callId && session.move.state === "copying") {
        await patchRow(ctx.db, "acpSessions", session, { move: { ...session.move, state: "ready", until: now + MOVE_READY_BOUND_MS } });
    }

    try {
        await runAfterOnShard(ctx.scheduler, 0, internal.acp.handoff.runHandoffSwitch, { workId: row._id }, row.userId);
        await runAfterOnShard(ctx.scheduler, MOVE_READY_BOUND_MS + 1000, internal.acp.handoff.expireHandoff, { workId: row._id }, row.userId);
    } catch (error) {
        logger.warn("acp: the switch of a handoff was not scheduled", {
            errorClass: error instanceof Error ? error.constructor.name : typeof error,
            threadId: row.threadId,
        });

        await failHandoff(ctx, row, "failed", now);
        await freeHandoffSession(ctx, row);
    }
};

const onDeleteEnded = async (ctx: MutationCtx, call: Doc<"deviceCalls">, end: CallEnd, now: number): Promise<void> => {
    const rows = call.threadId === undefined ? [] : await handoffsOfThread(ctx, call.threadId);
    const row = rows.find((candidate) => candidate.deleteCallId === (call._id as string));

    if (!row || row.userId !== call.userId) {
        return;
    }

    const deleted = end.status === "completed" && parseHandoffOutput(end.output)?.phrase === "deleted";

    await patchRow(ctx.db, "acpHandoffWork", row, {
        deleteCallId: undefined,
        deleteReason: deleted ? undefined : reasonOfEnd(end),
        deletingUntil: undefined,
        updatedAt: now,
        ...(deleted && { state: "deleted" as const }),
    });
};

/** Run by `onAcpCallEnded` with the call as it was BEFORE its terminal write. `end.output` is the computer's signed answer, judged here and nowhere trusted. */
export const onHandoffEnded = async (ctx: MutationCtx, call: Doc<"deviceCalls">, input: Record<string, unknown>, end: CallEnd, now: number): Promise<void> => {
    switch (input.mode) {
        case "capture": {
            await onCaptureEnded(ctx, call, end, now);

            return;
        }
        case "delete": {
            await onDeleteEnded(ctx, call, end, now);

            return;
        }
        default: {
            if (end.status === "completed" && parseHandoffOutput(end.output)?.phrase === "planned") {
                await ctx.scheduler.runAfter(MOVE_PLAN_KEEP_MS, internal.acp.move.clearMovePlan, { callId: call._id });
            }
        }
    }
};
