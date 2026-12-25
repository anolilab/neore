/** Everything checked before a run's first step, so a run that cannot finish never bills an earlier one; then the run is written (`engine.ts`). */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { throwPaused } from "../chat/lib/pause-scope";
import { MAX_LENGTH } from "../lib/validators";
import { agentStepErrors } from "./agent-step";
import { STEP_TYPES, workflowModelRefusals } from "./executor";
import { graphErrors, inputSchemaOf, runGraphOf, type RunGraph } from "./graph";
import { signWorkflowImages } from "./images";
import { placeholderErrors } from "./placeholder-values";
import { type RunAccount, workflowRunErrors } from "./run-setup";
import { checkValue, textOf } from "./value-schema";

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

type LaunchContext = Pick<ActionCtx, "runMutation" | "runQuery">;

const assertRunsAllowed = async (ctx: LaunchContext, userId: string): Promise<void> => {
    const pause = await ctx.runQuery(internal.chat.pause_scope.pauseScopeForSend, { userId });

    if (pause?.scope !== undefined) {
        throwPaused(pause.scope);
    }
};

const assertGraphRuns = async (ctx: LaunchContext, graph: RunGraph, account: RunAccount, userId: string): Promise<void> => {
    const shape = graphErrors(graph, STEP_TYPES);
    const errors =
        shape.length > 0
            ? shape
            : [
                  ...placeholderErrors(graph),
                  ...agentStepErrors(graph),
                  ...workflowRunErrors(account, graph),
                  ...(await workflowModelRefusals(ctx, userId, account.orgId, graph.nodes)),
              ];

    if (errors.length > 0) {
        throw new LunoraError("BAD_REQUEST", errors.join("; "));
    }
};

/** `given` as the workflow's input step types it, or a refusal that names the field. */
const checkedInputs = (graph: RunGraph, given: Readonly<Record<string, unknown>> | undefined, coerce: boolean): Record<string, unknown> => {
    const schema = inputSchemaOf(graph);
    const checked = checkValue(schema?.ok ? schema.value : { properties: {}, type: "object" }, given ?? {}, { coerce, extraFields: "refuse" });

    if (!checked.ok) {
        throw new LunoraError("BAD_REQUEST", `The workflow's inputs do not fit: ${checked.error}`);
    }

    return checked.value as Record<string, unknown>;
};

/** What a repeated run is made of: the graph and the inputs of an earlier run of the person's. */
export const getRunToRepeat = internalQuery
    .input({ executionId: v.id("workflowExecutions"), nodeId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .query(async ({ args: { executionId, nodeId, userId }, ctx }) => {
        const execution = await ctx.db.get("workflowExecutions", executionId);

        if (execution?.userId !== userId) {
            return null;
        }

        const { inputs, projectId, status, variables, workflowSnapshot } = execution;
        const graph = workflowSnapshot as RunGraph;

        return { ended: ENDED_STATUSES.has(status), graph, inputs, projectId, stepType: graph.nodes.find((node) => node.id === nodeId)?.type, variables };
    });

const ENDED_STATUSES = new Set(["cancelled", "completed", "failed"]);

/**
 * Starts a new run from an earlier one: its graph and inputs, its results up to `nodeId`, and that step and the ones after it done again.
 * With `output`, the step is not run: the person's own version of its result takes its place. The earlier run is never changed.
 */
export const repeatRun = async (
    ctx: LaunchContext,
    repeat: { account: RunAccount; executionId: Id<"workflowExecutions">; nodeId: string; output?: unknown; userId: string },
): Promise<Id<"workflowExecutions">> => {
    const { account, executionId, nodeId, output, userId } = repeat;

    await assertRunsAllowed(ctx, userId);

    const run = await ctx.runQuery(internal.workflow.launch.getRunToRepeat, { executionId, nodeId, userId });

    if (!run?.stepType) {
        throw new LunoraError("NOT_FOUND", "Workflow run not found");
    }

    if (run.stepType === "branch" && output !== undefined) {
        throw new LunoraError("BAD_REQUEST", "A branch chooses its side by its rule. Edit the result of a step before it instead.");
    }

    if (!run.ended) {
        throw new LunoraError("CONFLICT", "The run has not ended yet. Stop it first, or wait for it.");
    }

    await assertGraphRuns(ctx, run.graph, account, userId);

    return await ctx.runMutation(internal.workflow.engine.startRun, {
        graph: run.graph,
        inputs: run.inputs,
        organizationId: account.orgId,
        origin: "manual",
        projectId: run.projectId,
        repeat: { executionId, nodeId, output },
        userId,
        variables: run.variables,
    });
};

export const launchRun = async (
    ctx: LaunchContext,
    run: {
        account: RunAccount;
        /** Whether the inputs may be texts to be read as their types: a command line, a webhook and a schedule hold texts. */
        coerceInputs?: boolean;
        inputs?: Readonly<Record<string, unknown>>;
        origin: RunOrigin;
        projectId: Id<"projects">;
        userId: string;
        variables?: Record<string, string>;
    },
): Promise<Id<"workflowExecutions">> => {
    const { account, origin, projectId, userId } = run;

    await assertRunsAllowed(ctx, userId);

    const content = await ctx.runQuery(internal.workflow.launch.getGraphForRun, { projectId, userId });

    if (!content) {
        throw new LunoraError("NOT_FOUND", "Workflow not found");
    }

    const graph = runGraphOf(content);

    await assertGraphRuns(ctx, graph, account, userId);

    const inputs = checkedInputs(graph, run.inputs, run.coerceInputs === true);

    return await ctx.runMutation(internal.workflow.engine.startRun, {
        graph,
        inputs,
        organizationId: account.orgId,
        origin,
        projectId,
        userId,
        // A text template names an input like any other variable.
        variables: { ...Object.fromEntries(Object.entries(inputs).map(([name, value]) => [name, textOf(value)])), ...run.variables },
    });
};
