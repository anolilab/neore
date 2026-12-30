/**
 * Starts a claimed round on the person's computer (`computer.ts` says how it ends). A file of its own: it needs all that sends a message to a computer, and what settles a
 * round is loaded wherever a turn can end, the clients' types among them.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import { firstMessageRefusal, promptRefusal, readPrompt } from "../acp/lib/first-message";
import type { TurnOrigin } from "../acp/lib/origin";
import { runNameOf } from "../acp/lib/run-origin";
import { hostStartError } from "../acp/lib/start";
import { startHostSessionFor } from "../acp/remote";
import { sendToHostFor } from "../acp/send";
import { readUserRunPlan } from "../auth/lib/plan";
import { getUserTier } from "../lib/rate-limiter";
import { buildComputerPrompt, COMPUTER_WAIT_MS } from "./computer-place";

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
        const agent = task?.computerAgent;

        // A second delivery finds the chat made.
        if (!round || !agent || round.status !== "running" || task.activeCycle !== round.cycle || round.threadId !== undefined) {
            return null;
        }

        const { userId } = task;
        const read = readPrompt(buildComputerPrompt(task));

        if ("refused" in read) {
            throw promptRefusal(read.refused);
        }

        const origin: TurnOrigin = {
            id: round._id,
            kind: "unattended",
            name: runNameOf(task.title),
            run: { at: { agentKey: agent.agentKey, folderId: agent.folderId }, leaveBy: ctx.now + COMPUTER_WAIT_MS, source: "schedule" },
        };
        const started = await startHostSessionFor(ctx, userId, {
            agentKey: agent.agentKey,
            clientId: `task:${round._id}`,
            deviceId: agent.deviceId,
            folderId: agent.folderId,
            onlyInWorktree: true,
            organizationId: task.organizationId,
            origin: { ...origin, startsChat: true },
            title: task.title,
        });

        if (!started.started || started.threadId === undefined) {
            throw hostStartError("busy", "That start is already being made.");
        }

        const { plan } = await readUserRunPlan(ctx, userId);
        const sent = await sendToHostFor(ctx, {
            organizationId: task.organizationId,
            origin,
            plan: getUserTier({ plan }) === "premium" ? "premium" : "free",
            requestId: ctx.newId(),
            text: read.text,
            threadId: started.threadId,
            userId,
        });

        if (sent.outcome !== "sent") {
            throw firstMessageRefusal(sent.outcome);
        }

        await ctx.db.patch("taskRuns", round._id, {
            threadId: started.threadId,
            ...(round.computer && { computer: { ...round.computer, streamId: sent.streamId as Doc<"persistentStreams">["_id"] } }),
        });
        await ctx.db.patch("tasks", task._id, { lastRunThreadId: started.threadId });
        ctx.log.event("tasks.start_computer_round", { runId: round._id });

        return null;
    });
