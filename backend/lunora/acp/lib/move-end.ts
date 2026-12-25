/**
 * What the end of an `acp_move` call means, and the way back for a moved session that never opens (`docs/agents/backend-acp.md`).
 *
 * - A plan that answered schedules the blanking of its list of paths (`clearMovePlan`, `MOVE_PLAN_KEEP_MS`).
 * - An apply that answered `ready` turns the chat's marker to `ready` and schedules the job that switches the chat over (`move.ts#runMoveSwitch`): the
 *   answer's own transaction only records and schedules. Any other end (a refusal, a document that is not the closed shape, an expired call) turns the
 *   marker to `failed` with a closed reason, so the chat is free at once. The computer's words are never kept: they are mapped to the reason list.
 * - A moved session that ends before its agent opened clears its worktree id, sets `reopenInFolder` and turns the divider's note to `failed`, in ONE
 *   mutation: the next send opens a fresh session in the project folder, with the carried conversation (`lib/session-reopen.ts`).
 */
import type { Doc } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { agentSwitchOf } from "../../agent/agent-switch-logic";
import { patchAgentSwitchRow } from "../../agent/table-writes";
import { logger } from "../../lib/logger";
import { patchRow } from "../../lib/patch";
import { runAfterOnShard } from "../../lib/shard-scheduler";
import { clearMovePlanOutput } from "./move-plan";
import { failedMarker, MOVE_PLAN_KEEP_MS, MOVE_READY_BOUND_MS, withoutMoveSentence } from "./move-marker";
import type { MoveReason } from "./move-marker";
import { copiedCountOf, parseMoveOutput, reasonOfMoveWord } from "./move-result";
import { sessionOfThread } from "./sessions";

/** The reason a failed or refused call row carries (a stored code, or a word the computer, the relay or the backend signed), as the closed list says. */
export const reasonOfMoveCall = (call: Pick<Doc<"deviceCalls">, "error" | "status">): MoveReason =>
    call.status === "expired" ? "timed_out" : reasonOfMoveWord(call.error);

/**
 * Run by `onAcpCallEnded` with the call as it was BEFORE its terminal write. `end.output` is the computer's signed answer, judged here and nowhere
 * trusted.
 */
export const onMoveEnded = async (
    ctx: MutationCtx,
    call: Doc<"deviceCalls">,
    input: Record<string, unknown>,
    end: { error?: string; output?: string; status: "completed" | "denied" | "expired" | "failed" },
    now: number,
): Promise<void> => {
    const parsed = end.status === "completed" ? parseMoveOutput(end.output) : undefined;

    if (input.mode === "plan") {
        if (parsed?.phrase === "planned") {
            await ctx.scheduler.runAfter(MOVE_PLAN_KEEP_MS, internal.acp.move.clearMovePlan, { callId: call._id });
        }

        return;
    }

    if (input.mode !== "apply" || typeof input.sessionId !== "string") {
        return;
    }

    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: call.deviceId, hostSessionId: input.sessionId } });
    const marker = session?.move;

    // The marker is this call's: a call that ended after a newer move took the row, or after the marker was settled, changes nothing.
    if (!session || session.userId !== call.userId || marker?.callId !== (call._id as string) || marker.state !== "copying") {
        return;
    }

    if (parsed?.phrase !== "ready") {
        // A redelivered answer signs a bare `accepted`: the work may have been done, and nothing here can tell, so it is read as interrupted.
        let reason = reasonOfMoveCall({ error: end.error, status: end.status });

        if (end.status === "completed") {
            reason = end.output?.trim() === "accepted" ? "interrupted" : "failed";
        }

        await patchRow(ctx.db, "acpSessions", session, { move: failedMarker(marker, reason) });

        return;
    }

    await patchRow(ctx.db, "acpSessions", session, {
        move: { ...marker, branch: parsed.branch, copied: copiedCountOf(parsed.totals), state: "ready", until: now + MOVE_READY_BOUND_MS },
    });

    try {
        await runAfterOnShard(ctx.scheduler, 0, internal.acp.move.runMoveSwitch, { callId: call._id as string, sessionId: session._id }, session.userId);
        await runAfterOnShard(
            ctx.scheduler,
            MOVE_READY_BOUND_MS + 1000,
            internal.acp.move.expireMove,
            { callId: call._id as string, sessionId: session._id },
            session.userId,
        );
    } catch (error) {
        // Nothing runs the switch: the chat stays as it was, usable, and says so.
        logger.warn("acp: the switch-over of a move was not scheduled", {
            error: error instanceof Error ? error.message : String(error),
            threadId: session.threadId,
        });
        await patchRow(ctx.db, "acpSessions", session, { move: failedMarker(marker, "failed") });
    }
};

/** The latest plan a session holds is blanked and forgotten: a new plan replaces it. */
export const dropMovePlan = async (ctx: MutationCtx, session: Doc<"acpSessions">): Promise<void> => {
    if (session.movePlanCallId !== undefined) {
        await clearMovePlanOutput(ctx, session.movePlanCallId);
    }
};

/**
 * A moved session that ended before its agent opened (`endStartingSession`, the desktop's close): the move did not happen for this chat. In this one
 * mutation the failed row forgets its worktree and asks the next session to open in the folder, and the divider that announced the move becomes the note
 * "could not move" with the sentence about the worktree taken out of its handoff (the conversation stays, for the session that opens in the folder). The
 * failed row is never deleted. The worktree stays registered on the computer; the note names its branch. Idempotent: the mark that asks for it is cleared.
 */
export const settleFailedMove = async (ctx: MutationCtx, sessionId: Doc<"acpSessions">["_id"]): Promise<void> => {
    const session = await ctx.db.get("acpSessions", sessionId);

    if (session?.moveNoteId === undefined) {
        return;
    }

    const noteId = ctx.db.normalizeId("messages", session.moveNoteId);
    const note = noteId ? await ctx.db.get("messages", noteId) : null;
    const part = note ? agentSwitchOf(note) : undefined;

    if (noteId && part) {
        const handoff = withoutMoveSentence(part.handoff);

        await patchAgentSwitchRow(ctx.db, noteId, {
            from: part.from,
            ...(handoff !== undefined && { handoff }),
            mode: part.mode,
            move: { outcome: "failed", ...(part.move?.branch !== undefined && { branch: part.move.branch }) },
            startMessageId: part.startMessageId,
            to: part.to,
            ...(part.summarized !== undefined && { summarized: part.summarized }),
        });
    }

    // Only when this is still the chat's newest session: a later one already decided where the chat runs.
    const newest = await sessionOfThread(ctx, session.threadId);

    await patchRow(ctx.db, "acpSessions", session, {
        moveNoteId: undefined,
        ...(newest?._id === session._id && { reopenInFolder: true }),
        worktreeId: undefined,
        worktreeReason: undefined,
        worktreeState: undefined,
    });
};
