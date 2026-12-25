/** The job of one step of a run (`engine.ts`): claim it, run it, record what it came to. */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";
import { chatLogger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { type AgentStepResult, runAgentStep } from "./agent-step";
import type { ExecutionContext } from "./core";
import { runNode } from "./executor";

const FINISH_ATTEMPTS = 3;

export const runWorkflowStep = internalAction
    .input({ executionId: v.id("workflowExecutions"), nodeId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args: { executionId, nodeId }, ctx }) => {
        const claimId = await ctx.runMutation(internal.workflow.engine.claimStep, { executionId, nodeId });

        if (claimId === null) {
            return null;
        }

        let result: AgentStepResult;
        const frames: Record<string, string> = {};

        try {
            const run = await ctx.runQuery(internal.workflow.engine.readStepRun, { executionId, nodeId });
            const node = run?.graph.nodes.find((candidate) => candidate.id === nodeId);

            if (!run || !node) {
                return null;
            }

            const context: ExecutionContext = {
                data: {},
                frames: new Map(Object.entries(run.frames).map(([key, fileId]) => [key, Promise.resolve(fileId)])),
                graph: run.graph,
                nodeOutputs: Object.fromEntries(run.outputs),
                orgId: run.orgId,
                runId: executionId,
                variables: run.variables,
            };

            result =
                node.type === "agent"
                    ? await runAgentStep(ctx, node, context, {
                          claimId,
                          executionId,
                          inputs: run.inputs,
                          untrustedInputs: run.untrustedInputs,
                          userId: run.userId,
                      })
                    : await runNode(ctx, node, context, run.userId);

            // A frame that could not be cut has already failed the step; the others are kept for the steps that read them too.
            const known = context.frames ?? new Map<string, Promise<string>>();

            for (const [key, pending] of known) {
                const fileId = await pending.catch(() => undefined);

                if (fileId !== undefined && run.frames[key] === undefined) {
                    frames[key] = fileId;
                }
            }
        } catch (error) {
            // An agent step answers its own failures, so one that ends up here never got to its agent.
            result = { error: error instanceof Error ? error.message : "The step could not be run", refund: true, success: false };
        }

        // The step may have paid for its result, and a redelivery will not run it again: a failed write is tried again here.
        for (let attempt = 1; ; attempt += 1) {
            try {
                await ctx.runMutation(internal.workflow.engine.finishStep, { claimId, executionId, frames, nodeId, result });

                return null;
            } catch (error) {
                chatLogger.error("[workflow] a step's result could not be saved", { attempt, error, executionId, nodeId });

                if (attempt >= FINISH_ATTEMPTS) {
                    throw error;
                }
            }
        }
    });
