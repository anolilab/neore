/** Everything checked before a run's first step, so a run that cannot finish never bills an earlier one; then the run is written (`engine.ts`). */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { throwPaused } from "../chat/lib/pause-scope";
import { MAX_LENGTH } from "../lib/validators";
import { STEP_TYPES, workflowModelRefusals } from "./executor";
import { graphErrors, runGraphOf, type RunGraph } from "./graph";
import { signWorkflowImages } from "./images";
import { type RunAccount, workflowRunErrors } from "./run-setup";

export type RunOrigin = "api" | "event" | "manual" | "schedule" | "webhook";

/** The graph a run is made of, or `null` when the person has no such workflow. */
export const getGraphForRun = internalQuery
    .input({ projectId: v.id("projects"), userId: v.string().max(MAX_LENGTH.id) })
    .query(async ({ args: { projectId, userId }, ctx }) => {
        const project = await ctx.db.projects.findFirst({ where: { _id: projectId } });

        if (project?.userId !== userId || project.projectType !== "workflow") {
            return null;
        }

        const content = (project.workflowContent ?? { edges: [], nodes: [] }) as RunGraph;

        // A picture kept by file id gets its URL here, which the run then stores as a reference (`startRun`).
        return await signWorkflowImages(ctx, userId, content);
    });

export const launchRun = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    run: { account: RunAccount; origin: RunOrigin; projectId: Id<"projects">; userId: string; variables?: Record<string, string> },
): Promise<Id<"workflowExecutions">> => {
    const { account, origin, projectId, userId, variables } = run;
    const pause = await ctx.runQuery(internal.chat.pause_scope.pauseScopeForSend, { userId });

    if (pause?.scope !== undefined) {
        throwPaused(pause.scope);
    }

    const content = await ctx.runQuery(internal.workflow.launch.getGraphForRun, { projectId, userId });

    if (!content) {
        throw new LunoraError("NOT_FOUND", "Workflow not found");
    }

    const graph = runGraphOf(content);
    const shape = graphErrors(graph, STEP_TYPES);
    const errors = shape.length > 0 ? shape : [...workflowRunErrors(account, graph), ...(await workflowModelRefusals(ctx, userId, account.orgId, graph.nodes))];

    if (errors.length > 0) {
        throw new LunoraError("BAD_REQUEST", errors.join("; "));
    }

    return await ctx.runMutation(internal.workflow.engine.startRun, { graph, organizationId: account.orgId, origin, projectId, userId, variables });
};
