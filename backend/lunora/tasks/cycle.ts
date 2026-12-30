/**
 * Starting a task's work: the cycle token, the queue, and what waits for a task that is done. Apart from the runner's procedures (`internal.ts`), so an edit, a finished round
 * and a pause that ended start work the same way.
 */
import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { pauseScopeOf, pauseScopeOfThread } from "../chat/lib/pause-scope";
import { enqueueJob } from "../lib/job-queue";
import { patchById } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { notifyQuietly } from "../notifications/notify";
import type { TaskStatus } from "./logic";
import { canTransition, findUnblockedDependents, firstStuckCheckAt, initialRunStatus, MAX_TASKS_PER_USER } from "./logic";
import type { TaskRunOrigin } from "./validators";

/** Every task the user owns, bounded by the per-user ceiling. */
export const loadUserTasks = async (ctx: QueryCtx, userId: string): Promise<Doc<"tasks">[]> =>
    await ctx.db
        .query("tasks")
        .withIndex("by_user_and_status", (q) => q.eq("userId", userId))
        .take(MAX_TASKS_PER_USER);

export const statusMap = (tasks: ReadonlyArray<Doc<"tasks">>): Map<string, TaskStatus> => new Map(tasks.map((task) => [task._id as string, task.status]));

/** Mints a new cycle and schedules its first round. The caller has checked the transition. */
export const queueCycle = async (ctx: MutationCtx, task: Doc<"tasks">, origin: TaskRunOrigin, now: number): Promise<void> => {
    const cycle = crypto.randomUUID();

    await patchById(ctx.db, "tasks", task._id, { activeCycle: cycle, cycleOrigin: origin, lastError: undefined, status: "queued", updatedAt: now });
    // Jobs queue, not the scheduler (`lib/job-queue.ts`); a redelivery is refused by `claimRound`.
    await enqueueJob(internal.tasks.execute.runTaskRound, { cycle, origin, round: 0, taskId: task._id });
};

/** Whether a pause holds the task: everything of its owner's, or the bot of the chat it would continue. */
export const isTaskPaused = async (ctx: Pick<QueryCtx, "db">, task: Doc<"tasks">): Promise<boolean> => {
    if ((await pauseScopeOf(ctx, { userId: task.userId })) !== undefined) {
        return true;
    }

    const continued = task.runDestination === undefined || task.runDestination === "new_thread" ? undefined : task.lastRunThreadId;

    return continued !== undefined && (await pauseScopeOfThread(ctx, continued, task.userId)) !== undefined;
};

/**
 * Asks `task` to run: queued when its dependencies are done, `blocked` until
 * they are otherwise. Returns the status it landed in, or `undefined` when the
 * task is not in a state that may start.
 */
export const startTask = async (
    ctx: MutationCtx,
    task: Doc<"tasks">,
    origin: TaskRunOrigin,
    statusById: ReadonlyMap<string, TaskStatus>,
    now: number,
): Promise<"blocked" | "queued" | undefined> => {
    const target = initialRunStatus(task.dependsOn, statusById);

    if (!canTransition(task.status, target)) {
        return undefined;
    }

    if (target === "blocked") {
        await patchById(ctx.db, "tasks", task._id, {
            activeCycle: undefined,
            status: "blocked",
            stuckCheckAt: firstStuckCheckAt(now),
            updatedAt: now,
        });
        await noteShardDue(ctx, firstStuckCheckAt(now), task.userId);

        return "blocked";
    }

    await queueCycle(ctx, task, origin, now);

    return "queued";
};

/**
 * What a task waited for is out of the way, by somebody who may not start this one (`worker.ts`): it waits for the person now, who is told, and no pause that ends and no
 * other task starts it.
 */
export const holdForPerson = async (ctx: MutationCtx, task: Doc<"tasks">, now: number): Promise<void> => {
    await patchById(ctx.db, "tasks", task._id, { activeCycle: undefined, status: "todo", updatedAt: now });
    await notifyQuietly(ctx, {
        body: "Nothing holds this task back any more. Start it yourself: it works on your computer, and what it waited for was approved or deleted from another sign-in than your own.",
        dedupeKey: `task-held:${task._id}:${String(now)}`,
        link: "/tasks",
        outcome: "failure",
        title: task.title,
        type: "task",
        userId: task.userId,
        waitsForPerson: true,
    });
};

/** After `completed` is done: queue every blocked dependent it was the last thing holding back. `mayStart`: whether what made it so may start that one. */
export const promoteDependents = async (
    ctx: MutationCtx,
    completed: Doc<"tasks">,
    now: number,
    mayStart: (task: Doc<"tasks">) => Promise<boolean> = async () => true,
): Promise<void> => {
    const tasks = await loadUserTasks(ctx, completed.userId);
    const statusById = statusMap(tasks);

    statusById.set(completed._id as string, "done");

    const unblocked = new Set(findUnblockedDependents(completed._id as string, tasks, statusById));

    for (const task of tasks) {
        // A paused owner's dependents stay blocked and start when the pause ends (`releaseHeldTasks`).
        if (unblocked.has(task._id as string) && !(await mayStart(task))) {
            await holdForPerson(ctx, task, now);
        } else if (unblocked.has(task._id as string) && !(await isTaskPaused(ctx, task))) {
            await queueCycle(ctx, task, "dependency", now);
        } else if (task.status === "blocked" && task.dependsOn.includes(completed._id)) {
            // Still waiting on another dependency, but this one moved: progress, so the stuck clock restarts.
            await patchById(ctx.db, "tasks", task._id, { stuckCheckAt: firstStuckCheckAt(now), updatedAt: now });
            await noteShardDue(ctx, firstStuckCheckAt(now), task.userId);
        }
    }
};
