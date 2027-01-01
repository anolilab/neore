/**
 * Starts a round on the person's computer (`computer.ts` says how it ends). A file of its own: it needs all that sends a message to a computer, and what settles a round is
 * loaded wherever a turn can end, the clients' types among them.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import type { RunWait } from "../acp/lib/run-place";
import { judgePlace, RUN_LOOK_MS, RUN_WAIT_MS } from "../acp/lib/run-place";
import { HOST_START_CODES } from "../acp/lib/start";
import { startRun } from "../acp/run-start";
import type { RunSource } from "../acp/validators";
import { enqueueJob } from "../lib/job-queue";
import { patchById } from "../lib/patch";
import { admitRound, claimableTask } from "./claim";
import { buildComputerPrompt } from "./computer-agent";
import { skipComputerRound } from "./computer-rounds";
import { failTask } from "./round-end";
import { afterStart } from "./schedule-pause";
import type { TaskComputerAgent, TaskRunOrigin } from "./validators";
import { vTaskRunOrigin } from "./validators";

type Task = Doc<"tasks">;

interface Asked {
    cycle: string;
    origin: TaskRunOrigin;
}

const ROUND = { cycle: v.string(), origin: vTaskRunOrigin, taskId: v.id("tasks") };

/** What the computer and the chat are told of who started it. A retry is the person's own click. */
const SOURCE_OF: Readonly<Record<TaskRunOrigin, RunSource>> = {
    dependency: "dependency",
    manual: "manual",
    repair: "schedule",
    retry: "manual",
    schedule: "schedule",
};

/** The refusals of a start that say no more than "not now", as {@link judgePlace} calls them. */
const PASSING: Readonly<Partial<Record<string, RunWait>>> = {
    [HOST_START_CODES.busy]: "busy",
    [HOST_START_CODES.offline]: "offline",
    [HOST_START_CODES.rate_limited]: "busy",
};

/** A look at a computer comes this much behind its time. */
const LOOK_SLACK_MS = 2000;

/** The round stays queued and looks again, until {@link RUN_WAIT_MS} after its first look: then the slot is skipped, and not made up for. */
const waitForComputer = async (ctx: MutationCtx, task: Task, { cycle, origin }: Asked, reason: RunWait): Promise<void> => {
    const { now } = ctx;
    const until = task.computerWait?.cycle === cycle ? task.computerWait.until : now + RUN_WAIT_MS;

    if (now >= until) {
        await skipComputerRound(ctx, task, { cycle, origin, refusal: reason });

        return;
    }

    // Each look is a sign of life for the sweep of rounds that never started.
    await patchById(ctx.db, "tasks", task._id, {
        computerWait: { cycle, lookAt: now + RUN_LOOK_MS, reason: `computer_${reason}`, until },
        updatedAt: now,
    });
    await enqueueJob(
        internal.tasks.execute.runTaskRound,
        { cycle, origin, round: 0, taskId: task._id },
        // Just behind the time from which a look counts, whichever clock is ahead.
        { delayMs: RUN_LOOK_MS + LOOK_SLACK_MS },
    );
};

/** Whether the round can go to its computer now. Where what stands in the way may pass (the computer is off, or has its runs at work) it waits, else the slot is skipped. */
const reachesComputer = async (ctx: MutationCtx, task: Task, at: TaskComputerAgent, asked: Asked): Promise<boolean> => {
    // The next look is on its way: this is a second delivery of the one before.
    if (task.computerWait?.cycle === asked.cycle && ctx.now < task.computerWait.lookAt) {
        return false;
    }

    const standing = await judgePlace(ctx, task.userId, at);

    if (standing === "free") {
        return true;
    }

    await ("skip" in standing ? skipComputerRound(ctx, task, { ...asked, refusal: standing.skip }) : waitForComputer(ctx, task, asked, standing.wait));

    return false;
};

const computerOf = ({ agentLabel, deviceId, deviceName, folderLabel }: TaskComputerAgent) => {
    return { agentLabel, deviceId, deviceName, folderLabel };
};

/**
 * Claims the round of a task for its computer and sends it there: the checks of every claim, the room on the computer, the charge, the chat, its session and the first
 * message, all in one transaction. So what is free when it is judged is still free when it is used, and a second delivery finds the round sent or starts it from the
 * beginning. Whatever refuses the start is thrown, which takes all of it back, the charge too; the caller says so with {@link refuseComputerRound}.
 */
export const startComputerRound = internalMutation
    .input(ROUND)
    .output(v.null())
    .mutation(async ({ args: { cycle, origin, taskId }, ctx }) => {
        const task = await claimableTask(ctx, { cycle, round: 0, taskId });
        const at = task?.computerAgent;

        if (!task || !at || !(await admitRound(ctx, task, { cycle, origin, round: 0 }, async () => await reachesComputer(ctx, task, at, { cycle, origin })))) {
            return null;
        }

        const { now } = ctx;
        const runId = await ctx.db.insert("taskRuns", {
            computer: computerOf(at),
            cycle,
            origin,
            round: 0,
            startedAt: now,
            status: "running",
            taskId,
            userId: task.userId,
        });
        const { streamId, threadId } = await startRun(ctx, {
            at,
            id: runId,
            organizationId: task.organizationId,
            source: SOURCE_OF[origin],
            text: buildComputerPrompt(task),
            title: task.title,
            userId: task.userId,
        });

        await ctx.db.patch("taskRuns", runId, { computer: { ...computerOf(at), streamId }, threadId });
        await patchById(ctx.db, "tasks", taskId, {
            attemptCount: task.attemptCount + 1,
            computerWait: undefined,
            // Said of a run of the chat agent's that did not go where the task sent it. This one has no such choice.
            lastRunNotice: undefined,
            lastRunThreadId: threadId,
            runStreak: afterStart(task.runStreak),
            status: "running",
            updatedAt: now,
        });
        ctx.log.event("tasks.start_computer_round", { runId });

        return null;
    });

/**
 * A start was refused, and all of it was taken back: the round waits when that may pass, and has failed with the words otherwise. Does nothing for one that did start,
 * whose answer alone was lost.
 */
export const refuseComputerRound = internalMutation
    .input({ ...ROUND, code: v.optional(v.string()), error: v.string() })
    .output(v.null())
    .mutation(async ({ args: { code, cycle, error, origin, taskId }, ctx }) => {
        const task = await claimableTask(ctx, { cycle, round: 0, taskId });

        if (!task?.computerAgent) {
            return null;
        }

        const passing = code === undefined ? undefined : PASSING[code];

        if (passing !== undefined) {
            await waitForComputer(ctx, task, { cycle, origin }, passing);

            return null;
        }

        const { now } = ctx;
        const runId = await ctx.db.insert("taskRuns", {
            completedAt: now,
            computer: computerOf(task.computerAgent),
            cycle,
            error,
            origin,
            round: 0,
            startedAt: now,
            status: "error",
            taskId,
            userId: task.userId,
        });
        const run = await ctx.db.get("taskRuns", runId);

        if (run !== null) {
            await failTask(ctx, { run, task, taskPatch: { computerWait: undefined }, threadId: undefined }, { error, leaves: "failed", outcome: "transient" });
        }

        return null;
    });
