/**
 * What the state machine (`internal.ts`) asks of a round on the person's computer: whether its agent is at work, and the row of a slot the computer could not use. Apart from
 * `computer.ts`, which settles such a round through the state machine.
 */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { isLiveStream } from "../chat/streaming/persistent/host";
import { patchById, patchRow } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { notifyQuietly } from "../notifications/notify";
import { RELEASED_CHECK } from "./check-state";
import type { ComputerSkipReason } from "./computer-place";
import { COMPUTER_SKIPS } from "./computer-place";
import { firstStuckCheckAt } from "./logic";
import { failedTaskPatch, nextWait } from "./round-end";
import { isByPerson, judgeRun } from "./schedule-pause";
import type { TaskRunOrigin } from "./validators";

type Task = Doc<"tasks">;
type Round = Doc<"taskRuns">;

/** The newest round of a task, when it stands for slots that were skipped for this very reason. */
const sameSkipBefore = async (ctx: MutationCtx, task: Task, reason: ComputerSkipReason, except?: Round): Promise<Round | undefined> => {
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
    { cycle, origin, reason, round }: { cycle: string; origin: TaskRunOrigin; reason: ComputerSkipReason; round?: Round },
): Promise<void> => {
    const { now } = ctx;
    const { outcome, text } = COMPUTER_SKIPS[reason];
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

/** The turn of the round a task has at work on a computer, while it lives. */
export const liveComputerTurn = async (ctx: Pick<QueryCtx, "db">, task: Task): Promise<Doc<"persistentStreams"> | undefined> => {
    const cycle = task.computerAgent === undefined ? undefined : task.activeCycle;
    const round =
        cycle === undefined
            ? null
            : await ctx.db
                  .query("taskRuns")
                  .withIndex("by_cycle_and_round", (q) => q.eq("cycle", cycle).eq("round", 0))
                  .first();
    const stream =
        round?.status === "running" && round.computer?.streamId !== undefined ? await ctx.db.get("persistentStreams", round.computer.streamId) : null;

    return stream !== null && isLiveStream(stream) ? stream : undefined;
};
