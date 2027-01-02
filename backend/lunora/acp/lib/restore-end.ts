import type { Doc } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { recordBlockEnd, recordRestoreEnd } from "./checkpoint-rows";
import { RESTORE_PLAN_KEEP_MS } from "./constants";
import { dropWorkCheckpoint } from "./drop-work-checkpoint";
import { phraseOfRefusal } from "./restore-reasons";
import { isAnswer, isDryRun, parseRestoreOutput, restoredFiles, restoreModeOf } from "./restore-result";
import { sessionOfThread } from "./sessions";

/**
 * The output a finished `acp_restore` call may keep in its row, decided before the terminal write (`completeDeviceCall`): the closed document that passed
 * the shape check, re-serialised, of a COMPLETED call whose thread is still there, and nothing else. A dry run keeps its list of paths; an apply keeps
 * only its phrase and two counts (so the client that asked can read its own result by the call's id, whatever a later restore left on the checkpoint),
 * never a list. A call that failed, was denied or answered with anything but the closed shape keeps none, and neither does one answered after its thread
 * was deleted. A kept list is blanked when the person's client acknowledges it, and ten minutes after the answer at the latest (`clearRestorePlan`).
 */
export const restoreOutputToKeep = (input: string, status: "completed" | "denied" | "failed", output: string | undefined, threadLive: boolean): string => {
    const parsed = threadLive && status === "completed" ? parseRestoreOutput(output) : undefined;

    return parsed !== undefined && (isDryRun(input) || isAnswer(parsed)) ? JSON.stringify(parsed) : "";
};

/**
 * What the end of an `acp_restore` call means (run by `onAcpCallEnded` with the call as it was BEFORE its terminal write, so `input` is still the signed
 * input). A dry run that answered schedules the clearing of its list. An apply records how it ended on its checkpoint (a phrase and two counts, never a
 * path), and when files were put back it marks the session so the agent's next prompt carries the one fixed notice. A call that names a `block` records
 * only which blocks are undone. The device's answer is untrusted: a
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

    const mode = restoreModeOf(input);

    if (mode?.kind === "plan") {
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

    // One block leaves no mark of a restored folder: "Restore files" stays offered and no divider says the files were put back.
    if (mode?.kind !== "block") {
        await recordRestoreEnd(
            ctx,
            input.checkpointId,
            call.userId,
            { at: now, phrase, ...(answered?.counts !== undefined && { counts: answered.counts }) },
            restoredFiles(phrase),
        );
    } else if (restoredFiles(phrase)) {
        await recordBlockEnd(ctx, input.checkpointId, call.userId, mode.id, mode.redo);
    }

    // The call names the thread, so neither write depends on the checkpoint having outlived the restore (retention may have removed it).
    const session = call.threadId === undefined ? null : await sessionOfThread(ctx, call.threadId);

    // Again, however it ended: a turn typed on the computer while the restore waited can have written the work state anew.
    await dropWorkCheckpoint(ctx, session);

    if (restoredFiles(phrase) && session) {
        await ctx.db.patch("acpSessions", session._id, { restoreNoticePending: true });
    }
};
