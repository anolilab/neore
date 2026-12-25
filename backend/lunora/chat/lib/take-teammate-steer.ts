/**
 * The take of a teammate's held message at a run's step boundary (`steering.ts#deliverSteers`). One sender's one
 * message, saved as their own row and marked on the stream, in one transaction with every check it rests on: a
 * delivery either commits with its latch or not at all.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { insertSteerRow } from "../../agent/steer-rows";
import { TEAMMATE_STEERING } from "../../env";
import { patchRow } from "../../lib/patch";
import { activeGoalsOf } from "../goals/rows";
import { deliveredSteer, isDueSteer, lapseHeldSteers } from "./held-steer";
import { epochOf } from "./run-epoch";
import { viewText } from "./sensitive-terms";
import type { SteerEntry } from "./steer-queue";
import { threadGateOutcome } from "./thread-gate";

export interface TeammateTake {
    messageId: string;
    parts: { sentAt: number; text: string }[];
    teammate: true;
    /** As the model reads it: the sender's sensitive terms as the label. */
    text: string;
}

/**
 * `null` when nothing is due, or the run may not take it: the run holds an older epoch, a goal would carry on from it,
 * or its author may no longer write (their message then lapses). The caller has checked that the stream is the run
 * user's, live, not asked to pause, and its chat not locked since.
 */
export const takeTeammateSteer = async (
    ctx: MutationCtx,
    args: { pendingMessageId: string; runEpoch: number; stream: Doc<"persistentStreams">; threadId: Id<"threads"> },
): Promise<TeammateTake | null> => {
    const { pendingMessageId, runEpoch, stream, threadId } = args;
    const entries = (stream.steers ?? []) as SteerEntry[];

    if (stream.openToTeammates !== true || epochOf(stream) !== runEpoch || stream.pause !== undefined) {
        return null;
    }

    if (!TEAMMATE_STEERING) {
        const lapsed = lapseHeldSteers(entries);

        if (lapsed) {
            await patchRow(ctx.db, "persistentStreams", stream, { steers: lapsed });
        }

        return null;
    }

    const due = entries.find((entry) => isDueSteer(entry, ctx.now));
    const authorId = due?.authorId;

    if (!due || authorId === undefined) {
        return null;
    }

    const goals = await activeGoalsOf(ctx, threadId);

    if (goals.length > 0) {
        return null;
    }

    // The grant as the primary holds it now: the message was proposed under one that may be gone.
    if ((await threadGateOutcome(ctx, { level: "write", primary: true, threadId, unlockProof: undefined, userId: authorId })) !== "ok") {
        await patchRow(ctx.db, "persistentStreams", stream, {
            steers: entries.map((entry) => (entry === due ? { authorId, id: entry.id, status: "lapsed" as const } : entry)),
        });

        return null;
    }

    const text = due.text ?? "";
    const row = await insertSteerRow(ctx, { pendingMessageId, teammate: true, text, threadId, userId: authorId });

    if (!row) {
        return null;
    }

    await patchRow(ctx.db, "persistentStreams", stream, {
        steers: entries.map((entry) => (entry === due ? deliveredSteer(entry, { messageId: row.messageId, pendingMessageId }) : entry)),
        teammateLatched: true,
    });

    ctx.log.event("chat.teammate_steer", { outcome: "delivered" });

    const seen = viewText(text);

    return { messageId: row.messageId, parts: [{ sentAt: due.sentAt ?? ctx.now, text: seen }], teammate: true, text: seen };
};
