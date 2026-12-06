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
import { requireDeliveryTarget } from "../messenger/delivery-target";
import { MAX_TASKS_PER_USER } from "./logic";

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
            await requireDeliveryTarget(ctx, ctx.user.userId, args.connectionId);
        }

        // Not `updatedAt`: the stale-round check reads it as the run's last sign of life (`tasks/AGENTS.md`).
        await patchRow(ctx.db, "tasks", task, { deliverTo: args.connectionId ?? undefined });

        ctx.log.event("tasks.set_delivery", { enabled: args.connectionId !== null });

        return null;
    });

/** Write surface for the messenger module: stops every task of `userId` that delivers to a connection that is going away. */
export const clearTaskDelivery = async (ctx: Pick<MutationCtx, "db">, userId: string, connectionId: Id<"messengerConnections">): Promise<void> => {
    const rows = await ctx.db
        .query("tasks")
        .withIndex("by_user_and_status", (q) => q.eq("userId", userId))
        .take(MAX_TASKS_PER_USER);

    for (const row of rows) {
        if (row.deliverTo === connectionId) {
            await patchRow(ctx.db, "tasks", row, { deliverTo: undefined });
        }
    }
};
