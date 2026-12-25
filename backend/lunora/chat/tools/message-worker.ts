/**
 * Message Worker tool.
 *
 * Sends more work to a worker this conversation started (`delegateToSubAgent` with
 * `persistent: true`): another run in the worker's own thread, which still holds what
 * it did before. The tool returns a receipt at once; the answer is posted to this
 * conversation when the run finishes. The tool call id dedupes a redelivered call
 * (`sub-agents/functions.ts:messageWorker`). A worker that runs on a computer is reached only with a person's approval
 * of each message, and never from a headless run.
 */
import z from "zod/v4";

import { internal } from "../../_generated/internal";
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { SUB_AGENT_TASK_MAX } from "../../sub-agents/logic";

export interface MessageWorkerInput {
    message: string;
    worker: string;
}

export type MessageWorkerOutput = { error: string; status: "failed" } | { message: string; runId: string; state: string; status: "sent" };

const messageWorkerTool = createTool<MessageWorkerInput, MessageWorkerOutput, ToolContext>({
    description: `Send a message to a worker you started with delegateToSubAgent (persistent: true). The worker keeps its thread, so it remembers earlier messages; say what is new, not what it already knows.
- worker: the workerId delegateToSubAgent returned.
- message: what the worker should do next; it cannot ask questions.
A worker handles one message at a time, in the order sent: a message sent while it is working waits its turn, and counts toward the limit of three sub-agents running at once. This tool returns as soon as the message is sent. The worker's result is posted to this conversation as a separate message; do not wait for it or guess it.`,
    execute: async (context, input, options) => {
        if (!context.userId || !context.threadId) {
            return { error: "Sign in to use workers.", status: "failed" };
        }

        if (!context.dispatchOrigin) {
            return { error: "Workers are unavailable in this run.", status: "failed" };
        }

        const sent = await context.runMutation(internal.sub_agents.functions.messageWorker, {
            ...(context.chainSource !== undefined && { chainSource: context.chainSource }),
            ...(context.chainTaskRunId !== undefined && { chainTaskRunId: context.chainTaskRunId }),
            dispatchedBy: context.dispatchOrigin,
            // A headless run cannot be asked to approve: a worker on a computer is out of its reach (checked at admission).
            ...(context.headless && { headless: true }),
            ...(context.runTurn?.impersonated && { impersonated: true }),
            message: input.message,
            // The run's organization caps the follow-up when neither the worker nor the lead thread has a stored one.
            ...(context.organizationId && { organizationId: context.organizationId }),
            parentThreadId: context.threadId,
            toolCallId: options.toolCallId,
            userId: context.userId,
            workerId: input.worker,
        });

        if ("error" in sent) {
            return { error: sent.error, status: "failed" };
        }

        return {
            message:
                "The message was sent. The worker's result will be posted to this conversation as a separate message when it finishes. Do not guess its result: wait for it with waitForSubAgents only if your answer depends on it.",
            runId: sent.runId,
            state: sent.state,
            status: "sent",
        };
    },
    inputSchema: z
        .object({
            message: z.string().min(1).max(SUB_AGENT_TASK_MAX).meta({ description: "What the worker should do next" }),
            worker: z.string().min(1).max(128).meta({ description: "The workerId returned when the worker was started" }),
        })
        .strict(),
    // A message to a worker on a computer needs a click whatever the tool's mode, a timed allow included. A headless run
    // has nobody to click: it is not asked (an approval nobody answers would end its loop), and the mutation refuses instead.
    needsApproval: async (context, input) =>
        context.headless !== true &&
        context.userId !== undefined &&
        (await context.runQuery(internal.sub_agents.functions.isHostWorker, { userId: context.userId, workerId: input.worker })),
    title: "Message Worker",
});

export default messageWorkerTool;
