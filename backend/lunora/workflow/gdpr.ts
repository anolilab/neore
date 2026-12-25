/**
 * The workflow module's erasure for account deletion (called by
 * `gdpr/steps/residual-deletion-steps.ts`). Plain functions over the caller's
 * `ctx`; batching follows `gdpr/batch.ts`.
 */
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { BATCH, type BatchResult, full } from "../gdpr/batch";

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
