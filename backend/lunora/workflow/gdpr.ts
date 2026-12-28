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

/**
 * What one page of a deleted workflow's rows may read. A step holds a result of up to 200 KB beside its prompt, and the engine reads a whole
 * run of up to 100 steps in one transaction, so a page takes 5 runs (each row holds a graph and a result) and 60 steps in all: about half of
 * what a transaction may read.
 */
const RUNS_PER_PAGE = 5;
const STEPS_PER_PAGE = 60;

/** How long the job waits when only runs with a step still running are left: the sweep fails such a step at its deadline (`engine.ts#sweepRuns`). */
const WAIT_FOR_RUNNING_STEP_MS = 60_000;

/** What a page left: `more` when it made progress and rows remain, `waiting` when only runs with a step still running remain. */
export type WorkflowErasePage = "done" | "more" | "waiting";

/**
 * Deletes one page of what a deleted workflow (a project) left: its runs with their steps (the input and the output of each), its versions
 * and its presence rows.
 *
 * A run that is still going is stopped first, one a page (`engine.ts#stopRunOfDeletedWorkflow` reads the whole run), and its rows are taken
 * from the next page on. A run with a step a worker still runs keeps every row and its place until that step ends: it finishes, or the sweep
 * fails it at its deadline. Every run of the project is on this shard: only the owner can start one (`launch.ts#getGraphForRun` refuses everybody else, and `engine.ts#startRun` is reached only through it). A collaborator's versions and presence rows are on theirs (`lib/orphan-backfill.ts` takes those).
 */
export const eraseWorkflowRowsOfProject = async (ctx: MutationCtx, projectId: Id<"projects">): Promise<WorkflowErasePage> => {
    const executions = await ctx.db
        .query("workflowExecutions")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .take(RUNS_PER_PAGE);
    let left = executions.length >= RUNS_PER_PAGE;
    let progress = false;
    let room = STEPS_PER_PAGE;

    for (const execution of executions) {
        if (execution.status === "pending" || execution.status === "running") {
            await stopRunOfDeletedWorkflow(ctx, execution);

            return "more";
        }

        if (room <= 0) {
            left = true;

            continue;
        }

        const steps = await ctx.db
            .query("nodeExecutions")
            .withIndex("by_execution_and_node", (q) => q.eq("executionId", execution._id))
            .take(room);

        if (steps.some((step) => step.status === "running")) {
            left = true;

            continue;
        }

        for (const step of steps) {
            await ctx.db.delete("nodeExecutions", step._id);
        }

        if (steps.length > 0) {
            progress = true;
        }

        const cut = steps.length >= room;

        room -= steps.length;

        if (cut) {
            left = true;

            continue;
        }

        await ctx.db.delete("workflowExecutions", execution._id);
        progress = true;
    }

    const rest = await eraseWorkflowVersionsAndPresenceForProject(ctx, projectId);

    if (rest.hasMore) {
        left = true;
        progress = true;
    }

    if (!left) {
        return "done";
    }

    return progress ? "more" : "waiting";
};

/** The pages of {@link eraseWorkflowRowsOfProject}, queued by the project's deletion; schedules itself while rows are left. */
export const eraseDeletedProjectWorkflowRows = internalMutation
    .input({ projectId: v.id("projects") })
    .output(v.null())
    .mutation(async ({ args: { projectId }, ctx }) => {
        const page = await eraseWorkflowRowsOfProject(ctx, projectId);

        if (page !== "done") {
            await ctx.scheduler.runAfter(page === "waiting" ? WAIT_FOR_RUNNING_STEP_MS : 0, internal.workflow.gdpr.eraseDeletedProjectWorkflowRows, {
                projectId,
            });
        }

        return null;
    });
