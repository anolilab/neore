/**
 * The rounds of tasks that a coding agent on the person's own computer works on, as runs nobody is there for (`acp/lib/run-origin.ts`): where one goes, and how it ends. Nothing
 * checks the result: the agent's answer stays in its chat and on the round, and the person looks at what changed. Rules and reasoning: `docs/agents/unattended-runs.md`.
 */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { livePlaceOfRun, RunEnd } from "../acp/lib/run-origin";
import type { AgentPlace } from "../devices/lib/state";
import { patchById, patchRow, withoutUndefined } from "../lib/patch";
import { RELEASED_CHECK } from "./check-state";
import { finishedText } from "./computer-agent";
import { skipComputerRound } from "./computer-rounds";
import { FINAL_ANSWER_MAX } from "./logic";
import { failTask, finishTask, nextWait } from "./round-end";

type Round = Doc<"taskRuns">;
type Stream = Doc<"persistentStreams">;

const placeOf = async (ctx: Parameters<typeof livePlaceOfRun>[0], userId: string, runId: string): Promise<AgentPlace | null> => {
    const id = ctx.db.normalizeId("taskRuns", runId);
    const round = id === null ? null : await ctx.db.get("taskRuns", id);
    const task = round?.status === "running" && round.userId === userId ? await ctx.db.get("tasks", round.taskId) : null;

    return (task?.activeCycle === round?.cycle ? task?.computerAgent : undefined) ?? null;
};

/** The round whose first message this turn answers. A later message in the same chat is the person's own and belongs to none. */
const roundOfTurn = async (ctx: MutationCtx, stream: Stream): Promise<Round | null> => {
    const id = stream.hostOrigin === undefined ? null : ctx.db.normalizeId("taskRuns", stream.hostOrigin.id);
    const round = id === null ? null : await ctx.db.get("taskRuns", id);

    return round?.computer?.streamId === stream._id ? round : null;
};

/** The turn of a round ended, whoever ended it: so does the round, and what waits for the task goes on. */
const settle = async (ctx: MutationCtx, stream: Stream, end: RunEnd): Promise<void> => {
    const run = await roundOfTurn(ctx, stream);

    if (run?.status !== "running" || run.computer === undefined) {
        return;
    }

    const { now } = ctx;
    const answer = end.text.trim().slice(0, FINAL_ANSWER_MAX) || undefined;
    const result = withoutUndefined({ completedAt: now, computer: { ...run.computer, ...(end.counts && { counts: end.counts }) }, finalAnswer: answer });
    const task = await ctx.db.get("tasks", run.taskId);

    if (task?.activeCycle !== run.cycle) {
        await ctx.db.patch("taskRuns", run._id, { ...result, status: "cancelled" });

        return;
    }

    // A turn taken up again after its computer slept was told as failed before: what it ends with now is news, each time.
    const news = stream.hostRevivedAt === undefined ? undefined : `resumed-${String(stream.hostRevivedAt)}`;
    const ended = { news, opensChat: true, run, task, threadId: run.threadId };

    switch (end.kind) {
        case "done": {
            await ctx.db.patch("taskRuns", run._id, { ...result, status: "finished" });
            await finishTask(ctx, ended, { answer, detail: finishedText(end.counts) });
            break;
        }
        case "failed": {
            // One that ran out of time waiting for the person was stopped, and nothing about the task is broken: it is told, and free for its next run.
            const isStopped = end.code === "unattended_unanswered";
            const taskPatch = isStopped ? { status: "todo" as const, stuckCheckAt: undefined } : undefined;

            await ctx.db.patch("taskRuns", run._id, { ...result, error: end.message, status: isStopped ? "cancelled" : "error" });
            await failTask(ctx, { ...ended, taskPatch }, { error: end.message, outcome: end.outcome });
            break;
        }
        case "left_out": {
            await skipComputerRound(ctx, task, { cycle: run.cycle, origin: run.origin, refusal: end.reason, round: run });
            break;
        }
        default: {
            // Stopped: the person ended it, so nobody is told.
            await ctx.db.patch("taskRuns", run._id, { ...result, status: "cancelled" });
            await patchById(ctx.db, "tasks", task._id, {
                ...RELEASED_CHECK,
                ...(await nextWait(ctx, task, now)),
                activeCycle: undefined,
                status: "todo",
                updatedAt: now,
            });
            break;
        }
    }
};

/** The round of a turn that was given up because its computer was silent, with its task, while the task has done nothing else since. */
const roundToReopen = async (ctx: MutationCtx, stream: Stream): Promise<{ round: Round; task: Doc<"tasks"> } | undefined> => {
    const round = await roundOfTurn(ctx, stream);
    const task = round?.status === "error" ? await ctx.db.get("tasks", round.taskId) : null;

    return round !== null &&
        task?.status === "failed" &&
        task.activeCycle === undefined &&
        task.lastRunThreadId === round.threadId &&
        task.updatedAt === round.completedAt
        ? { round, task }
        : undefined;
};

const mayReopen = async (ctx: MutationCtx, stream: Stream): Promise<boolean> => (await roundToReopen(ctx, stream)) !== undefined;

const reopen = async (ctx: MutationCtx, stream: Stream): Promise<void> => {
    const found = await roundToReopen(ctx, stream);

    if (found === undefined) {
        return;
    }

    const { round, task } = found;

    await patchRow(ctx.db, "taskRuns", round, { completedAt: undefined, error: undefined, finalAnswer: undefined, status: "running" });
    await patchById(ctx.db, "tasks", task._id, {
        activeCycle: round.cycle,
        lastError: undefined,
        status: "running",
        stuckCheckAt: undefined,
        updatedAt: ctx.now,
    });
};

/** What the run layer asks of a round (`acp/lib/run-origin.ts`). */
export const roundOwner = { mayReopen, placeOf, reopen, settle };
