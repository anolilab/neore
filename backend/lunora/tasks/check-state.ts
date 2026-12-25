/**
 * What "check first" keeps on a task's row, and the patches that move it (`tasks/precheck.ts` explains the flow). Apart from the
 * procedures, so the state machine (`tasks/internal.ts`) and the edits (`tasks/functions.ts`) can use them without a cycle.
 *
 * Two marks, and the task's own state machine keeps each single:
 *
 * - `precheckLook`: a look is under way for a due slot. The task stays at rest meanwhile.
 * - `precheckGiven`: the current work was given a change. It is set by the write that queues the cycle, kept through repair rounds, a
 *   review and a retry, and ends with that work: `committedCheck` when it is done, `RELEASED_CHECK` for every other end. The cursors
 *   therefore move in the same write that marks the task done, never apart from it.
 */
import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { invalidatedState, mergedCursors, PRECHECK_IN_FLIGHT_HORIZON_MS, prunedUnreadable, samePrecheck, sourceKey } from "../lib/check-first";
import { enqueueJob } from "../lib/job-queue";
import type { PrecheckConfig, PrecheckState } from "../triggers/validators";
import type { TaskSkipReason } from "./logic";

type CheckColumns = Pick<
    Doc<"tasks">,
    "checksFirst" | "precheck" | "precheckGiven" | "precheckLook" | "precheckLookedAt" | "precheckSeen" | "precheckState" | "precheckUnreadable"
>;

/** The keys of the sources a task checks now. */
export const checkKeys = (precheck: PrecheckConfig | undefined): string[] => (precheck?.sources ?? []).map((source) => sourceKey(source));

/** Ends work that was given a change without moving a cursor: it failed, was refused, cancelled or rejected, so the next look reports the change again. */
export const RELEASED_CHECK = { precheckGiven: undefined } as const;

/** Ends work that was given a change and is done: the cursors of what it was given commit, unless the task was edited since the look. */
export const committedCheck = (
    task: Pick<CheckColumns, "precheck" | "precheckGiven" | "precheckState">,
    now: number,
): { precheckGiven?: undefined; precheckState?: PrecheckState } => {
    const given = task.precheckGiven;
    const rev = task.precheckState?.rev ?? 0;

    if (!given || given.rev !== rev || given.cursors.length === 0) {
        return RELEASED_CHECK;
    }

    return {
        ...RELEASED_CHECK,
        precheckState: {
            cursors: mergedCursors(task.precheckState?.cursors ?? [], { commit: given.cursors, keys: checkKeys(task.precheck), now }),
            rev: rev + 1,
        },
    };
};

/**
 * The kept chat that holds text a check brought, after a round that ran in `ranIn`: that chat once it quotes some, and it stays the one for as long as the
 * task goes on in it.
 */
export const quotingThread = (
    task: Pick<Doc<"tasks">, "precheckGiven" | "precheckThreadId">,
    { lastRunThreadId, ranIn }: { lastRunThreadId: string | undefined; ranIn: string | undefined },
): string | undefined => {
    const isQuoted = ranIn === lastRunThreadId && (task.precheckGiven?.parts.length ?? 0) > 0;

    return isQuoted || task.precheckThreadId === lastRunThreadId ? lastRunThreadId : undefined;
};

/** Whether a look is still under way. One that never reported (its job died) stops counting after the horizon, and a due slot starts another. */
export const isLookUnderWay = (task: Pick<CheckColumns, "precheckLook">, now: number): boolean =>
    task.precheckLook !== undefined && now - task.precheckLook.startedAt < PRECHECK_IN_FLIGHT_HORIZON_MS;

/** A skipped slot, as the task shows it. `at` is the slot: none when the schedule had no real one, and then nothing is recorded. */
export const skipPatch = (
    at: number | undefined,
    reason: TaskSkipReason,
    note?: string,
): { lastSkipNote?: string; lastSkippedAt?: number; lastSkipReason?: TaskSkipReason } =>
    at === undefined ? {} : { lastSkipNote: note, lastSkippedAt: at, lastSkipReason: reason };

/**
 * The check's columns after an edit. `precheck` is the option the task ends up with. A change to it, or to what the task asks for
 * (`isPurposeChanged`), drops every verdict and moves the revision, so a look under way settles nothing, and lets go of a change the
 * task still held through its review. Counts of a source the task no longer has go with it. Another schedule drops the look under way:
 * its slot is no longer one of the task's.
 */
export const editedCheck = (
    task: CheckColumns,
    precheck: PrecheckConfig | undefined,
    { isPurposeChanged, sameSchedule }: { isPurposeChanged: boolean; sameSchedule: boolean },
): Partial<CheckColumns> => {
    if (precheck === undefined && task.precheck === undefined) {
        return {};
    }

    const keys = checkKeys(precheck);

    return {
        checksFirst: precheck === undefined ? undefined : true,
        precheck,
        precheckLook: precheck && sameSchedule ? task.precheckLook : undefined,
        precheckLookedAt: precheck && task.precheckLookedAt,
        precheckSeen: prunedUnreadable(task.precheckSeen, keys),
        precheckUnreadable: prunedUnreadable(task.precheckUnreadable, keys),
        ...((isPurposeChanged || !samePrecheck(precheck, task.precheck)) && {
            ...RELEASED_CHECK,
            precheckState: invalidatedState(task.precheckState, keys),
        }),
    };
};

/** Marks a look for the slot `slotAt` and queues it. Written before the job is sent, and `updatedAt` is left alone: nothing started yet. */
export const queueTaskLook = async (ctx: MutationCtx, task: Doc<"tasks">, slotAt: number | undefined): Promise<void> => {
    const token = crypto.randomUUID();
    const args = { taskId: task._id, token };

    await ctx.db.patch("tasks", task._id, { precheckLook: { ...(slotAt !== undefined && { slotAt }), startedAt: ctx.now, token } });
    // Once: a look may pay for a model call. A delivery that dies mid-look ends the slot as `check_failed`; the next slot looks again.
    await enqueueJob(internal.tasks.precheck.lookTaskSlot, args, {
        once: { jobId: `task-look:${token}`, onLapse: { args, ref: internal.tasks.precheck.lapseTaskLook }, userId: task.userId },
    });
};
