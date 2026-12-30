/**
 * What a round has to pass before it runs, whoever works it: whether it is still the task's, who may run now, and what it costs. Shared by the claim of our own runs
 * (`internal.ts`) and by the start on a person's computer (`computer-start.ts`), each in the one transaction that also writes the round.
 */
import { MODEL_LOOKUP } from "@neore/ai/models";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { organizationAllowsUnattendedRuns } from "../auth/lib/permission-cap-read";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { patchById } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { notifyQuietly } from "../notifications/notify";
import { isClosedByDirectory } from "../organization-security/access-rows";
import { ACCOUNT_GONE_MESSAGE, chargeRound, DAILY_LIMIT_MESSAGE, DAILY_LIMIT_SCHEDULE_MESSAGE, loadTaskAccount, taskAccessProblem } from "./account";
import { RELEASED_CHECK } from "./check-state";
import { isTaskPaused } from "./cycle";
import type { TaskStatus } from "./logic";
import { taskLink } from "./link";
import { firstStuckCheckAt, isTaskModelAllowed } from "./logic";
import { failedTaskPatch, nextWait } from "./round-end";
import { isByPerson, judgeRefusal } from "./schedule-pause";
import type { TaskRunOrigin, TaskStartRefusal } from "./validators";
import { WORKERS, workerOf } from "./worker";

interface ClaimedRound {
    cycle: string;
    origin: TaskRunOrigin;
    round: number;
}

/**
 * Ends a cycle before its round runs: the task fails with the reason, and the first refusal of its kind leaves a row in the run history. A
 * round the person did not start themselves also tells them, and counts toward the pause of the schedule (`schedule-pause.ts`).
 */
const refuseRound = async (
    ctx: MutationCtx,
    task: Doc<"tasks">,
    { cycle, origin, round }: ClaimedRound,
    cause: TaskStartRefusal,
    lastError: string,
): Promise<void> => {
    const { now } = ctx;
    const { isNew, notice, pause, refusals } = judgeRefusal({
        before: task.runStreak,
        byPerson: isByPerson(task.cycleOrigin ?? origin),
        cause,
        message: lastError,
        now,
        repeats: task.nextRunAt !== undefined,
    });

    // One row each, or a slot refused day after day would push the runs that did happen out of the history.
    if (isNew) {
        await ctx.db.insert("taskRuns", {
            completedAt: now,
            cycle,
            error: lastError,
            origin,
            round,
            startedAt: now,
            status: "error",
            taskId: task._id,
            userId: task.userId,
        });
    }

    await patchById(ctx.db, "tasks", task._id, {
        ...failedTaskPatch(lastError, now),
        ...(pause?.patch ?? (await nextWait(ctx, task, now))),
        runStreak: refusals,
    });
    await noteShardDue(ctx, firstStuckCheckAt(now), task.userId);

    if (notice !== undefined) {
        await notifyQuietly(ctx, {
            body: notice,
            dedupeKey: `task-refused:${task._id}:${cycle}`,
            emailOutcome: true,
            link: taskLink(task._id),
            outcome: "failure",
            title: task.title,
            type: "task",
            userId: task.userId,
        });
    }
};

/** For a task that came due while its owner's account was closed, read once it is open again. */
export const CLOSED_WHEN_DUE_MESSAGE = "This task was not started because your account was closed at the time. Run it again if you still need it.";

/** Why a coding-agent task cannot start under its organization's cap, which an agent on its own would get past. */
export const CODING_AGENT_CAPPED_MESSAGE = "Your organization's tool policy does not allow a coding agent to run on its own, so this task cannot start one.";

/** The task whose round this is to claim, or null: another cycle, another status, or claimed already. */
export const claimableTask = async (
    ctx: Pick<MutationCtx, "db">,
    { cycle, round, taskId }: { cycle: string; round: number; taskId: Id<"tasks"> },
): Promise<Doc<"tasks"> | null> => {
    const task = await ctx.db.get("tasks", taskId);
    const expected: TaskStatus = round === 0 ? "queued" : "running";

    if (task?.activeCycle !== cycle || task.status !== expected) {
        return null;
    }

    const existing = await ctx.db
        .query("taskRuns")
        .withIndex("by_cycle_and_round", (q) => q.eq("cycle", cycle).eq("round", round))
        .first();

    return existing ? null : task;
};

/**
 * Whether this round may run now, charged to the daily limits. When not, what becomes of it is written: held for the end of a pause, given back, or refused with its
 * reason. `reaches`: what the round's worker needs beside that, judged before the charge, so that a slot it cannot use costs nothing.
 */
export const admitRound = async (
    ctx: MutationCtx,
    task: Doc<"tasks">,
    { cycle, origin, round }: ClaimedRound,
    reaches: () => Promise<boolean> = async () => true,
): Promise<boolean> => {
    if (await isAccountDeletionUnderway(ctx, task.userId)) {
        await patchById(ctx.db, "tasks", task._id, { ...RELEASED_CHECK, activeCycle: undefined, status: "todo", updatedAt: ctx.now });

        return false;
    }

    // Paused: the round is not claimed or charged, and `releaseHeldTasks` queues it again.
    if (await isTaskPaused(ctx, task)) {
        return false;
    }

    const account = await loadTaskAccount(ctx, task.userId);
    const problem = taskAccessProblem(account);

    // Closed by an organization's directory: the pause of everything is on its way (`chat/pause-scope.ts`), and holds this round like the others.
    if (account?.isClosed && (await isClosedByDirectory(ctx, task.userId))) {
        return false;
    }

    if (account?.isClosed) {
        await patchById(ctx.db, "tasks", task._id, {
            ...RELEASED_CHECK,
            ...(await nextWait(ctx, task, ctx.now)),
            activeCycle: undefined,
            lastError: problem,
            status: "todo",
            updatedAt: ctx.now,
        });

        // One that repeats has its next slot. This one would be left undone in silence: the row waits in the inbox for the person's return.
        if (!task.recurring) {
            await notifyQuietly(ctx, {
                body: CLOSED_WHEN_DUE_MESSAGE,
                dedupeKey: `task-refused:${task._id}:${cycle}`,
                link: taskLink(task._id),
                outcome: "failure",
                title: task.title,
                type: "task",
                userId: task.userId,
            });
        }

        return false;
    }

    const refuse = async (cause: TaskStartRefusal, message: string): Promise<false> => {
        await refuseRound(ctx, task, { cycle, origin, round }, cause, message);

        return false;
    };

    if (problem || !account) {
        return await refuse("account", problem ?? ACCOUNT_GONE_MESSAGE);
    }

    // The organization's checks come before the model's and the charge, so a refused round costs nothing. An owner who
    // left the organization stops the task at once (it fails the same way every time); a cap below `auto` counts toward the
    // pause, since the organization may raise it. A coding agent approves its own tools, so only the `auto` cap, with no `supervised` thread mode ceiling, lets one start.
    if (task.organizationId) {
        if (!(await getMemberByOrganizationAndUser(ctx, task.organizationId, task.userId, "primary"))) {
            return await refuse("left_organization", LEFT_ORGANIZATION_MESSAGE);
        }

        if (WORKERS[workerOf(task)].isUnattended && !(await organizationAllowsUnattendedRuns(ctx, task.organizationId))) {
            return await refuse("coding_agent_cap", CODING_AGENT_CAPPED_MESSAGE);
        }
    }

    // After the organization's checks: an owner who left pauses the schedule at once, which an unavailable model (refused
    // for this round only) must not hide, or the next slots would try it again.
    if (task.model && !isTaskModelAllowed(task.model, (id) => MODEL_LOOKUP.get(id))) {
        return await refuse("model", `The model '${task.model}' is no longer available for tasks. Pick another model and run the task again.`);
    }

    if (!(await reaches())) {
        return false;
    }

    if (!(await chargeRound(ctx, task.userId, account))) {
        return await refuse(
            "daily_limit",
            task.nextRunAt === undefined || isByPerson(task.cycleOrigin ?? origin) ? DAILY_LIMIT_MESSAGE : DAILY_LIMIT_SCHEDULE_MESSAGE,
        );
    }

    return true;
};
