/**
 * The "deliver to my messenger" setting of a task: one of the owner's own paired connections that is told, in generic
 * text and a link, when a round finishes with a result (`notifications/messenger-delivery.ts`). Its own mutation, not a
 * field of `updateTask`, which replaces the whole definition and would clear it for every caller that omits it.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import type { ClearBudget } from "../messenger/delivery-target";
import { clearWithinBudget, requireDeliveryTarget } from "../messenger/delivery-target";
import { workerOf } from "./worker";

/** Whether a task can announce its finished runs: a recurring one that no coding agent works, in the cloud or on a computer. */
export const isAnnouncedTask = (task: { codingAgent?: unknown; computerAgent?: unknown; recurring?: boolean }): boolean =>
    task.recurring === true && workerOf(task) === "chat";

export const setTaskDelivery = authMutation
    .use(rateLimit("tasks/update"))
    .input({ connectionId: v.union(v.id("messengerConnections"), v.null()), taskId: v.id("tasks") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const task = await ctx.db.get("tasks", args.taskId);

        if (task?.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Task not found");
        }

        if (args.connectionId !== null) {
            // Only what the form offers: a recurring task that no coding agent works (`updateTask` drops the setting from one that stops being).
            if (!isAnnouncedTask(task)) {
                throw new LunoraError("BAD_REQUEST", "Only a recurring task can announce its runs");
            }

            await requireDeliveryTarget(ctx, ctx.user.userId, args.connectionId);
        }

        // Not `updatedAt`: the stale-round check reads it as the run's last sign of life (`tasks/AGENTS.md`).
        await patchRow(ctx.db, "tasks", task, { deliverTo: args.connectionId ?? undefined });

        ctx.log.event("tasks.set_delivery", { enabled: args.connectionId !== null });

        return null;
    });

/**
 * Write surface for the messenger module: stops the tasks that deliver to a connection that is going away or being
 * re-paired, as many as one mutation's budget allows. `true` when none is left; otherwise the caller asks again.
 */
export const clearTaskDelivery = async (ctx: Pick<MutationCtx, "db">, connectionId: Id<"messengerConnections">, budget?: ClearBudget): Promise<boolean> =>
    await clearWithinBudget(
        async () =>
            await ctx.db
                .query("tasks")
                .withIndex("by_deliverTo", (q) => q.eq("deliverTo", connectionId))
                .first(),
        async (row) => {
            await patchRow(ctx.db, "tasks", row, { deliverTo: undefined });
        },
        budget,
    );
