/**
 * A round of a task that a coding agent on the person's own computer works on: a new chat in a worktree of its own there, started while nobody is there
 * (`acp/lib/origin.ts`, the kind `unattended`). The state machine (`internal.ts`) claims the round and `computer-start.ts` sends it there; here it ends, as its turn does. Nothing
 * checks the result: the agent's answer stays in its chat and on the round, and the person looks at what changed. Rules and reasoning: `docs/agents/unattended-runs.md`.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { stopHostTurn } from "../acp/lib/finish";
import { NOT_SENT } from "../acp/lib/host-stop";
import { sessionOfThread } from "../acp/lib/sessions";
import type { RunCounts } from "../acp/validators";
import { patchById, patchRow, withoutUndefined } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { committedCheck, RELEASED_CHECK } from "./check-state";
import type { ComputerSkipReason } from "./computer-place";
import { finishedText } from "./computer-place";
import { skipComputerRound } from "./computer-rounds";
import { promoteDependents } from "./internal";
import { FINAL_ANSWER_MAX, firstStuckCheckAt } from "./logic";
import { failedTaskPatch, nextWait, notifyTaskRound, summarise } from "./round-end";

type Round = Doc<"taskRuns">;
type Stream = Doc<"persistentStreams">;

/** How a turn on a computer ended, as the one who ended it knows it (`acp/lib/finish.ts#endHostTurn`). */
interface ComputerTurnEnd {
    /** What the computer counted in its own record of the run. */
    counts?: RunCounts;
    /** Why there is no whole answer, as a code and in words for the person; undefined when there is one, or somebody stopped it. */
    failure?: { code: string; message: string };
    /** It is known that the agent never got the instructions. */
    neverSent: boolean;
    /** Somebody pressed Stop, in the chat or at the computer. */
    stopped: boolean;
    text: string;
}

/** The refusals of the computer that say the slot was left out, not that something failed: only of a run whose agent never heard of it. */
const LEFT_OUT: Readonly<Record<string, ComputerSkipReason>> = {
    unattended_day_full: "computer_day_full",
    unattended_late: "computer_late",
    unattended_off: "computer_switch_off",
    unattended_turns_full: "computer_busy",
};

type Session = Doc<"acpSessions"> | null | undefined;

/** What the computer says of a folder that takes no more worktrees (`acp_worktree.rs`, `apps/desktop/src/acp/worktree.ts`). */
const NO_ROOM: ReadonlySet<string> = new Set(["this folder already has as many worktrees as this app keeps", "too many worktrees; remove one first"]);

const hasNoRoom = (session: Session): boolean =>
    session?.worktreeState === "failed" && session.worktreeReason !== undefined && NO_ROOM.has(session.worktreeReason);

/** Why the agent never opened, in words for a task; undefined where the failure's own say it. */
const whyNotStarted = ({ code, session }: { code: string; session: Session }): string | undefined => {
    if (session?.startFailure === "agent_signed_out") {
        return "The agent is signed out on the computer. Sign it in there, then run the task again.";
    }

    if (session?.worktreeState === "failed" && session.worktreeReason !== undefined) {
        return `The run got no worktree of its own, so the agent was not started: ${session.worktreeReason}.`;
    }

    return code === NOT_SENT ? "The computer did not take the run, or could not start the agent. The chat says what is known of it." : undefined;
};

/** The round whose first message this turn answers. A later message in the same chat is the person's own and belongs to none. */
const roundOfTurn = async (ctx: MutationCtx, stream: Stream): Promise<Round | null> => {
    const id = stream.hostOrigin?.kind === "unattended" ? ctx.db.normalizeId("taskRuns", stream.hostOrigin.id) : null;
    const round = id === null ? null : await ctx.db.get("taskRuns", id);

    return round?.computer?.streamId === stream._id ? round : null;
};

/** The turn of a run ended, whoever ended it: so does the round, and what waits for the task goes on. */
export const settleComputerRound = async (ctx: MutationCtx, stream: Stream, end: ComputerTurnEnd): Promise<void> => {
    const round = await roundOfTurn(ctx, stream);

    if (round?.status !== "running" || round.computer === undefined) {
        return;
    }

    const { now } = ctx;
    const { counts, failure, neverSent, stopped } = end;
    const finalAnswer = end.text.trim().slice(0, FINAL_ANSWER_MAX);
    const result = withoutUndefined({
        completedAt: now,
        computer: { ...round.computer, ...(counts && { counts }) },
        finalAnswer: finalAnswer === "" ? undefined : finalAnswer,
    });
    const task = await ctx.db.get("tasks", round.taskId);

    if (task?.activeCycle !== round.cycle) {
        await ctx.db.patch("taskRuns", round._id, { ...result, status: "cancelled" });

        return;
    }

    if (stopped) {
        await ctx.db.patch("taskRuns", round._id, { ...result, status: "cancelled" });
        await patchById(ctx.db, "tasks", task._id, {
            ...RELEASED_CHECK,
            ...(await nextWait(ctx, task, now)),
            activeCycle: undefined,
            status: "todo",
            updatedAt: now,
        });

        return;
    }

    // Why the agent never heard of it, as far as the computer said.
    const refused =
        neverSent && failure !== undefined ? { code: failure.code, session: await sessionOfThread(ctx, stream.threadId as Id<"threads">) } : undefined;
    const leftOut = refused && (hasNoRoom(refused.session) ? "computer_no_room" : LEFT_OUT[refused.code]);

    if (leftOut !== undefined) {
        await skipComputerRound(ctx, task, { cycle: round.cycle, origin: round.origin, reason: leftOut, round });

        return;
    }

    // A turn taken up again after its computer slept was told as failed before: what it ends with now is news.
    const news = stream.hostRevivedAt === undefined ? undefined : "resumed";

    if (failure !== undefined) {
        // One that ran out of time waiting for the person was stopped, and nothing about the task is broken.
        const isUnanswered = failure.code === "unattended_unanswered";
        const message = (refused && whyNotStarted(refused)) ?? failure.message;

        await ctx.db.patch("taskRuns", round._id, { ...result, error: message, status: isUnanswered ? "cancelled" : "error" });
        await patchById(ctx.db, "tasks", task._id, { ...failedTaskPatch(message, now), ...(await nextWait(ctx, task, now)) });
        await noteShardDue(ctx, firstStuckCheckAt(now), task.userId);
        await notifyTaskRound(ctx, task, round, "failure", message, round.threadId, { news, opensChat: true });

        return;
    }

    await ctx.db.patch("taskRuns", round._id, { ...result, status: "finished" });
    await patchById(ctx.db, "tasks", task._id, {
        ...committedCheck(task, now),
        ...(await nextWait(ctx, task, now)),
        activeCycle: undefined,
        lastError: undefined,
        resultSummary: summarise(finalAnswer),
        reviewNote: undefined,
        runStreak: undefined,
        status: "done",
        updatedAt: now,
    });
    await promoteDependents(ctx, { ...task, status: "done" }, now);
    await notifyTaskRound(ctx, task, round, "success", finishedText(counts), round.threadId, { news });
};

/**
 * A turn that was given up because its computer was silent goes on (`acp/lib/revive.ts`), and its round with it, unless the task has done something else since. The
 * row of a round that stays ended keeps what was told.
 */
export const reopenComputerRound = async (ctx: MutationCtx, stream: Stream): Promise<void> => {
    const round = await roundOfTurn(ctx, stream);
    const task = round?.status === "error" ? await ctx.db.get("tasks", round.taskId) : null;

    if (
        round === null ||
        task?.status !== "failed" ||
        task.activeCycle !== undefined ||
        task.lastRunThreadId !== round.threadId ||
        task.updatedAt !== round.completedAt
    ) {
        return;
    }

    await patchRow(ctx.db, "taskRuns", round, { completedAt: undefined, error: undefined, finalAnswer: undefined, status: "running" });
    await patchById(ctx.db, "tasks", task._id, {
        activeCycle: round.cycle,
        lastError: undefined,
        status: "running",
        stuckCheckAt: undefined,
        updatedAt: ctx.now,
    });
};

/** Stops the agent of a task that is cancelled or deleted. Best effort, as every Stop: a computer that is off hears of it when it is back. */
export const stopComputerRound = async (ctx: MutationCtx, stream: Stream | undefined): Promise<void> => {
    if (stream !== undefined) {
        await stopHostTurn(ctx, stream, ctx.now);
    }
};
