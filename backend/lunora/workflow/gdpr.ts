/**
 * The workflow module's erasure for account deletion (called by
 * `gdpr/steps/residual-deletion-steps.ts`). Plain functions over the caller's
 * `ctx`; batching follows `gdpr/batch.ts`.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { BATCH, type BatchResult, full } from "../gdpr/batch";
import { stopRunOfDeletedWorkflow } from "./engine";

/** Workflow versions and presence rows the user wrote, anywhere. */
export const eraseWorkflowVersionsAndPresenceForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const [versions, presence] = await Promise.all([
        ctx.db
            .query("workflowVersions")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("workflowPresence")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(BATCH),
    ]);

    await Promise.all([
        ...versions.map((row) => ctx.db.delete("workflowVersions", row._id)),
        ...presence.map((row) => ctx.db.delete("workflowPresence", row._id)),
    ]);

    return { hasMore: full(versions) || full(presence) };
};

/** The shared limits the user named. */
export const eraseWorkflowPoolsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const pools = await ctx.db
        .query("workflowPools")
        .withIndex("by_user_and_name", (q) => q.eq("userId", userId))
        .take(BATCH);

    await Promise.all(pools.map((row) => ctx.db.delete("workflowPools", row._id)));

    return { hasMore: full(pools) };
};

/** Versions and presence (including other people's) attached to one project. */
export const eraseWorkflowVersionsAndPresenceForProject = async (ctx: MutationCtx, projectId: Id<"projects">): Promise<BatchResult> => {
    const [versions, presence] = await Promise.all([
        ctx.db
            .query("workflowVersions")
            .withIndex("by_project", (q) => q.eq("projectId", projectId))
            .take(BATCH),
        ctx.db
            .query("workflowPresence")
            .withIndex("by_project_and_user", (q) => q.eq("projectId", projectId))
            .take(BATCH),
    ]);

    await Promise.all([
        ...versions.map((row) => ctx.db.delete("workflowVersions", row._id)),
        ...presence.map((row) => ctx.db.delete("workflowPresence", row._id)),
    ]);

    return { hasMore: full(versions) || full(presence) };
};

/** Deletes a batch of executions, each after its node rows; `true` when one was left for the next round. */
const eraseExecutionBatch = async (ctx: MutationCtx, executions: { _id: Id<"workflowExecutions"> }[]): Promise<boolean> => {
    let hasMore = false;

    for (const execution of executions) {
        const nodes = await ctx.db
            .query("nodeExecutions")
            .withIndex("by_execution_and_node", (q) => q.eq("executionId", execution._id))
            .take(BATCH);

        await Promise.all(nodes.map((node) => ctx.db.delete("nodeExecutions", node._id)));

        if (full(nodes)) {
            hasMore = true;
            continue;
        }

        await ctx.db.delete("workflowExecutions", execution._id);
    }

    return hasMore;
};

/** Workflow executions the user started, anywhere. */
export const eraseWorkflowExecutionsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const executions = await ctx.db
        .query("workflowExecutions")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH);

    const hasMore = await eraseExecutionBatch(ctx, executions);

    return { hasMore: hasMore || full(executions) };
};

/** Workflow executions of one project (including other people's runs in it). */
export const eraseWorkflowExecutionsForProject = async (ctx: MutationCtx, projectId: Id<"projects">): Promise<BatchResult> => {
    const executions = await ctx.db
        .query("workflowExecutions")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .take(BATCH);

    const hasMore = await eraseExecutionBatch(ctx, executions);

    return { hasMore: hasMore || full(executions) };
};

/** What one page of a deleted workflow's rows takes: a step holds a result of up to megabytes, and a transaction reads at most 32 MiB. */
const RUNS_PER_PAGE = 5;
const STEPS_PER_RUN_PAGE = 20;

/**
 * Deletes one page of what a deleted workflow (a project) left: its runs with their steps (the input and the output of each), its versions
 * and its presence rows. A run that is still going is stopped first (`engine.ts#stopRunOfDeletedWorkflow`). `true` when none are left.
 * Only the runs on this shard: a run another member started in a shared project lives on that member's shard, which this does not reach.
 */
export const eraseWorkflowRowsOfProject = async (ctx: MutationCtx, projectId: Id<"projects">): Promise<boolean> => {
    const executions = await ctx.db
        .query("workflowExecutions")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .take(RUNS_PER_PAGE);
    let stepsLeft = false;

    for (const execution of executions) {
        await stopRunOfDeletedWorkflow(ctx, execution);

        const steps = await ctx.db
            .query("nodeExecutions")
            .withIndex("by_execution_and_node", (q) => q.eq("executionId", execution._id))
            .take(STEPS_PER_RUN_PAGE);

        for (const step of steps) {
            await ctx.db.delete("nodeExecutions", step._id);
        }

        if (steps.length >= STEPS_PER_RUN_PAGE) {
            stepsLeft = true;
        } else {
            await ctx.db.delete("workflowExecutions", execution._id);
        }
    }

    const rest = await eraseWorkflowVersionsAndPresenceForProject(ctx, projectId);

    return !stepsLeft && executions.length < RUNS_PER_PAGE && !rest.hasMore;
};

/** The pages of {@link eraseWorkflowRowsOfProject}, queued by the project's deletion; schedules itself while rows are left. */
export const eraseDeletedProjectWorkflowRows = internalMutation
    .input({ projectId: v.id("projects") })
    .output(v.null())
    .mutation(async ({ args: { projectId }, ctx }) => {
        if (!(await eraseWorkflowRowsOfProject(ctx, projectId))) {
            await ctx.scheduler.runAfter(0, internal.workflow.gdpr.eraseDeletedProjectWorkflowRows, { projectId });
        }

        return null;
    });
