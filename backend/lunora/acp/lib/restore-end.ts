import type { Doc } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { recordRestoreEnd } from "./checkpoint-rows";
import { RESTORE_PLAN_KEEP_MS } from "./constants";
import { phraseOfRefusal } from "./restore-reasons";
import { isAnswer, parseRestoreOutput, restoredFiles } from "./restore-result";
import { sessionOfThread } from "./sessions";

/** Whether a call's signed input asked for a dry run. Input that cannot be read is no dry run, so it keeps nothing. */
const isDryRun = (input: string): boolean => {
    try {
        return (JSON.parse(input) as { dryRun?: unknown }).dryRun === true;
    } catch {
        return false;
    }
};

/**
 * The output a finished `acp_restore` call may keep in its row, decided before the terminal write (`completeDeviceCall`): the closed document of a
 * COMPLETED DRY RUN, re-serialised from what passed the shape check, and nothing else. An apply keeps none (its phrase and counts go to the checkpoint,
 * `onRestoreEnded`), and a dry run that failed, was denied, or answered with anything but the closed shape keeps none either: the list of paths is
 * never stored for a call that did not complete cleanly. A kept list is blanked when the person's client acknowledges it, and ten minutes after the
 * answer at the latest (`clearRestorePlan`).
 */
export const restoreOutputToKeep = (input: string, status: "completed" | "denied" | "failed", output: string | undefined): string => {
    const parsed = isDryRun(input) && status === "completed" ? parseRestoreOutput(output) : undefined;

    return parsed === undefined ? "" : JSON.stringify(parsed);
};

/**
 * What the end of an `acp_restore` call means (run by `onAcpCallEnded` with the call as it was BEFORE its terminal write, so `input` is still the signed
 * input). A dry run that answered schedules the clearing of its list. An apply records how it ended on its checkpoint (a phrase and two counts, never a
 * path), and when files were put back it marks the session so the agent's next prompt carries the one fixed notice. The device's answer is untrusted: a
 * phrase off the list, or a document that is not the closed shape, is `failed`.
 */
export const onRestoreEnded = async (
    ctx: MutationCtx,
    call: Doc<"deviceCalls">,
    input: Record<string, unknown>,
    end: { error?: string; output?: string; status: "completed" | "denied" | "expired" | "failed" },
    now: number,
): Promise<void> => {
    const parsed = end.status === "completed" ? parseRestoreOutput(end.output) : undefined;

    if (input.dryRun === true) {
        if (parsed !== undefined) {
            await ctx.scheduler.runAfter(RESTORE_PLAN_KEEP_MS, internal.acp.checkpoints.clearRestorePlan, { callId: call._id });
        }

        return;
    }

    if (typeof input.checkpointId !== "string") {
        return;
    }

    const answered = isAnswer(parsed) ? parsed : undefined;
    const phrase = answered?.phrase ?? (end.status === "expired" ? "no_answer" : phraseOfRefusal(end.error));
    const row = await recordRestoreEnd(
        ctx,
        input.checkpointId,
        call.userId,
        { at: now, phrase, ...(answered?.counts !== undefined && { counts: answered.counts }) },
        restoredFiles(phrase),
    );

    if (row && restoredFiles(phrase)) {
        const session = await sessionOfThread(ctx, row.threadId);

        if (session) {
            await ctx.db.patch("acpSessions", session._id, { restoreNoticePending: true });
        }
    }
};
