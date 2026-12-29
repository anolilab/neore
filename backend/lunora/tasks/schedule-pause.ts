/**
 * What a run that could not start, or failed for a reason only its owner can cure, does to a task and its schedule: whether the schedule
 * pauses, what the owner is told, and what the run history keeps. Pure; `internal.ts` writes it. Runs count as a trigger's do
 * (`triggers/failure-streak.ts`).
 */
import type { Doc } from "../_generated/dataModel";
import type { RunOutcome } from "../triggers/failure-streak";
import { advanceStreak, pausedNoticeBody } from "../triggers/failure-streak";
import type { TaskRunOrigin, TaskStartRefusal } from "./validators";

type RunStreak = Doc<"tasks">["runStreak"];

/** How each refusal counts: a daily limit passes by itself. */
const REFUSAL_OUTCOME: Record<TaskStartRefusal, RunOutcome> = {
    account: "user-fixable",
    coding_agent_cap: "user-fixable",
    daily_limit: "transient",
    left_organization: "permanent",
    model: "user-fixable",
};

/** Whether the person asked for this run themselves: they see how it ends, and it says nothing about the schedule. */
export const isByPerson = (origin: TaskRunOrigin): boolean => origin === "manual" || origin === "retry";

interface Run {
    before: RunStreak;
    /** {@link isByPerson} of the run. */
    byPerson: boolean;
    message: string;
    now: number;
    outcome: RunOutcome;
    /** Whether the task has a next slot to lose. */
    repeats: boolean;
}

interface JudgedRun {
    count: number;
    /**
     * Set when this run pauses the schedule. `patch` takes it out of the due index and says why; its times are kept (`resumeTaskSchedule`
     * starts it again), and the sweep for stuck tasks leaves it alone, as `notice` told its owner.
     */
    pause?: { notice: string; patch: { nextRunAt: undefined; schedulePaused: { at: number; reason: string }; stuckCheckAt: undefined } };
}

export const judgeRun = ({ before, byPerson, message, now, outcome, repeats }: Run): JudgedRun => {
    // One the person started counts only when no later run can go better.
    const { pause, streak } = advanceStreak(before?.count ?? 0, byPerson && outcome !== "permanent" ? "transient" : outcome);

    return {
        count: streak,
        ...(pause &&
            repeats && {
                pause: {
                    notice: pausedNoticeBody(message, outcome === "permanent", "task"),
                    patch: { nextRunAt: undefined, schedulePaused: { at: now, reason: message }, stuckCheckAt: undefined },
                },
            }),
    };
};

/** A run started: what kept earlier ones from starting is told and recorded afresh, while the count goes on until a run succeeds. */
export const afterStart = (before: RunStreak): RunStreak => (before !== undefined && before.count > 0 ? { count: before.count } : undefined);

/** A run refused at its start. Each cause is told, and kept in the run history, once until a run starts again. */
export const judgeRefusal = ({ cause, ...run }: Omit<Run, "outcome"> & { cause: TaskStartRefusal }) => {
    const { before, byPerson, message } = run;
    const { count, pause } = judgeRun({ ...run, outcome: REFUSAL_OUTCOME[cause] });
    // A row from before `logged` was kept has one for the cause it told.
    const logged = before?.logged ?? (before?.told === undefined ? [] : [before.told]);
    const isNew = !logged.includes(cause);

    return {
        isNew,
        notice: pause?.notice ?? (byPerson || before?.told === cause ? undefined : message),
        pause,
        refusals: { count, logged: isNew ? [...logged, cause] : logged, told: byPerson ? before?.told : cause },
    };
};
