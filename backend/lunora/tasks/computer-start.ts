/**
 * Starts a claimed round on the person's computer (`computer.ts` says how it ends). A file of its own: it needs all that sends a message to a computer, and what settles a
 * round is loaded wherever a turn can end, the clients' types among them.
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { startRun } from "../acp/run-start";
import type { RunSource } from "../acp/validators";
import { buildComputerPrompt } from "./computer-agent";
import type { TaskRunOrigin } from "./validators";

/** What the computer and the chat are told of who started it. A retry is the person's own click. */
const SOURCE_OF: Readonly<Record<TaskRunOrigin, RunSource>> = {
    dependency: "dependency",
    manual: "manual",
    repair: "schedule",
    retry: "manual",
    schedule: "schedule",
};

/**
 * Sends a claimed round to its computer: the chat, its session and the first message, in one transaction. Whatever refuses it is thrown, which takes all of it back, and
 * the caller ends the round with the words (`execute.ts#runTaskRound`).
 */
export const startComputerRound = internalMutation
    .input({ runId: v.id("taskRuns") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const round = await ctx.db.get("taskRuns", args.runId);
        const task = round && (await ctx.db.get("tasks", round.taskId));

        // A second delivery finds it sent, and a task that was cancelled since the claim ended its round.
        if (!task?.computerAgent || round?.status !== "running" || round.computer?.streamId !== undefined) {
            return null;
        }

        const { streamId, threadId } = await startRun(ctx, {
            at: task.computerAgent,
            id: round._id,
            organizationId: task.organizationId,
            source: SOURCE_OF[round.origin],
            text: buildComputerPrompt(task),
            title: task.title,
            userId: task.userId,
        });

        await ctx.db.patch("taskRuns", round._id, { threadId, ...(round.computer && { computer: { ...round.computer, streamId } }) });
        await ctx.db.patch("tasks", task._id, { lastRunThreadId: threadId });
        ctx.log.event("tasks.start_computer_round", { runId: round._id });

        return null;
    });
