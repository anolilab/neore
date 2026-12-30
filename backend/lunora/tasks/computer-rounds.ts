/**
 * What the state machine (`internal.ts`) and a request (`functions.ts`) ask of a round on the person's computer: whether its agent is at work, its end when the task is
 * called off, and the row of a slot the computer could not use.
 */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { stopHostTurn } from "../acp/lib/finish";
import type { RunRefusal } from "../acp/lib/run-place";
import { RUN_REFUSALS } from "../acp/lib/run-place";
import { isLiveStream } from "../chat/streaming/persistent/host";
import { patchById, patchRow } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { notifyQuietly } from "../notifications/notify";
import { RELEASED_CHECK } from "./check-state";
import type { TaskSkipReason } from "./logic";
import { firstStuckCheckAt } from "./logic";
import { failedTaskPatch, nextWait } from "./round-end";
import { isByPerson, judgeRun } from "./schedule-pause";
import type { TaskComputerRun, TaskRunOrigin } from "./validators";

type Task = Doc<"tasks">;
type Round = Doc<"taskRuns">;

/** The newest round of a task, when it stands for slots that were skipped for this very reason. */
const sameSkipBefore = async (ctx: MutationCtx, task: Task, reason: TaskSkipReason, except?: Round): Promise<Round | undefined> => {
    const newest = await ctx.db
        .query("taskRuns")
        .withIndex("by_task_and_startedAt", (q) => q.eq("taskId", task._id))
        .order("desc")
        .take(2);
    const before = newest.find((round) => round._id !== except?._id);

    return before?.skipped?.reason === reason ? before : undefined;
};

/**
 * A slot the computer could not use. The slots in a row that passed for one reason are one row in the history and one notice: a computer that is off over the weekend
 * is told once. A task that repeats goes back to rest; one the person started, or that does not repeat, has failed, as nothing would start it again. `round`: it was
 * claimed already, and the computer left it out.
 */
export const skipComputerRound = async (
    ctx: MutationCtx,
    task: Task,
    { cycle, origin, refusal, round }: { cycle: string; origin: TaskRunOrigin; refusal: RunRefusal; round?: Round },
): Promise<void> => {
    const { now } = ctx;
    const { outcome, text } = RUN_REFUSALS[refusal];
    const reason = `computer_${refusal}` as const;
    const byPerson = isByPerson(task.cycleOrigin ?? origin);
    const before = await sameSkipBefore(ctx, task, reason, round);
    const { count, pause } = judgeRun({ before: task.runStreak, byPerson, message: text, now, outcome, repeats: task.nextRunAt !== undefined });

    if (round !== undefined) {
        // It has a chat of its own, which says why nothing was sent, so it keeps its row.
        await patchRow(ctx.db, "taskRuns", round, { completedAt: now, skipped: { count: 1, lastAt: now, reason }, status: "skipped" });
    } else if (before?.skipped === undefined) {
        await ctx.db.insert("taskRuns", {
            completedAt: now,
            cycle,
            origin,
            round: 0,
            skipped: { count: 1, lastAt: now, reason },
            startedAt: now,
            status: "skipped",
            taskId: task._id,
            userId: task.userId,
        });
    } else {
        await ctx.db.patch("taskRuns", before._id, { completedAt: now, skipped: { count: before.skipped.count + 1, lastAt: now, reason } });
    }

    const rests = task.recurring && !byPerson && pause === undefined;

    await patchById(ctx.db, "tasks", task._id, {
        ...(rests ? { ...RELEASED_CHECK, activeCycle: undefined, status: "todo" as const, updatedAt: now } : failedTaskPatch(text, now)),
        ...(pause?.patch ?? (await nextWait(ctx, task, now))),
        computerWait: undefined,
        lastSkipNote: undefined,
        lastSkippedAt: now,
        lastSkipReason: reason,
        runStreak: count > 0 ? { count } : undefined,
    });

    if (!rests && pause === undefined) {
        await noteShardDue(ctx, firstStuckCheckAt(now), task.userId);
    }

    if (pause !== undefined || before === undefined) {
        await notifyQuietly(ctx, {
            body: pause?.notice ?? text,
            dedupeKey: `task-skipped:${task._id}:${cycle}`,
            emailOutcome: true,
            link: "/tasks",
            outcome: "failure",
            title: task.title,
            type: "task",
            userId: task.userId,
        });
    }
};

/** The round under way of a task on a computer. */
const roundUnderWay = async (ctx: Pick<QueryCtx, "db">, { activeCycle: cycle, computerAgent }: Task): Promise<Round | undefined> => {
    if (computerAgent === undefined || cycle === undefined) {
        return undefined;
    }

    const round = await ctx.db
        .query("taskRuns")
        .withIndex("by_cycle_and_round", (q) => q.eq("cycle", cycle).eq("round", 0))
        .first();

    return round?.status === "running" ? round : undefined;
};

/** The turn of that round, while it lives. */
export const liveComputerTurn = async (ctx: Pick<QueryCtx, "db">, task: Task): Promise<Doc<"persistentStreams"> | undefined> => {
    const round = await roundUnderWay(ctx, task);
    const stream = round?.computer?.streamId === undefined ? null : await ctx.db.get("persistentStreams", round.computer.streamId);

    return stream !== null && isLiveStream(stream) ? stream : undefined;
};

/** A round that was claimed and has not gone to its computer. */
export const unsentRoundOf = async (ctx: Pick<QueryCtx, "db">, task: Task): Promise<Round | undefined> => {
    const round = await roundUnderWay(ctx, task);

    return round?.computer?.streamId === undefined ? round : undefined;
};

/** Where the round under way stands on its computer, for the person who waits for it. */
export const computerRunOf = async (ctx: QueryCtx, task: Task): Promise<TaskComputerRun | null> => {
    if (task.status === "queued" && task.computerWait !== undefined && task.computerWait.cycle === task.activeCycle) {
        return { reason: task.computerWait.reason, state: "waiting_for_computer", until: task.computerWait.until };
    }

    if (task.status !== "running") {
        return null;
    }

    const turn = await liveComputerTurn(ctx, task);
    const threadId = turn?.threadId ?? null;

    return turn?.hostWaitsUntil === undefined ? { state: "running", threadId } : { state: "waiting_for_person", threadId, until: turn.hostWaitsUntil };
};

/**
 * Ends the round of a task that is cancelled or deleted: its agent is stopped, best effort as every Stop, and one that has not gone to its computer goes nowhere. `task` is
 * the row as it was, with its cycle.
 */
export const stopComputerRound = async (ctx: MutationCtx, task: Task): Promise<void> => {
    const turn = await liveComputerTurn(ctx, task);
    const unsent = await unsentRoundOf(ctx, task);

    if (turn !== undefined) {
        await stopHostTurn(ctx, turn, ctx.now);
    }

    if (unsent !== undefined) {
        await ctx.db.patch("taskRuns", unsent._id, { completedAt: ctx.now, status: "cancelled" });
    }
};
