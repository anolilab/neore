/**
 * The "deliver to my messenger" setting of a routine: one of the owner's own paired connections that is told, in
 * generic text and a link, when a run finishes with a result (`notifications/messenger-delivery.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import type { ClearBudget } from "../messenger/delivery-target";
import { clearWithinBudget, requireDeliveryTarget } from "../messenger/delivery-target";

export const setTriggerDelivery = authMutation
    .use(rateLimit("triggers/update"))
    .input({ connectionId: v.union(v.id("messengerConnections"), v.null()), triggerId: v.id("triggers") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const trigger = await ctx.db.get("triggers", args.triggerId);

        if (trigger?.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Trigger not found");
        }

        if (args.connectionId !== null) {
            if (trigger.computerAgent) {
                throw new LunoraError("BAD_REQUEST", "Runs on your computer cannot be sent to a messenger. You are told by a notification when one ends.");
            }

            await requireDeliveryTarget(ctx, ctx.user.userId, args.connectionId);
        }

        await patchRow(ctx.db, "triggers", trigger, { deliverTo: args.connectionId ?? undefined });

        ctx.log.event("triggers.set_delivery", { enabled: args.connectionId !== null });

        return null;
    });

/**
 * Write surface for the messenger module: stops the routines that deliver to a connection that is going away or being
 * re-paired, as many as one mutation's budget allows. `true` when none is left; otherwise the caller asks again
 * (`messenger/delivery-clearing.ts`). Found by index, so none is missed however many an owner has.
 */
export const clearTriggerDelivery = async (ctx: Pick<MutationCtx, "db">, connectionId: Id<"messengerConnections">, budget?: ClearBudget): Promise<boolean> =>
    await clearWithinBudget(
        async () =>
            await ctx.db
                .query("triggers")
                .withIndex("by_deliverTo", (q) => q.eq("deliverTo", connectionId))
                .first(),
        async (row) => {
            await patchRow(ctx.db, "triggers", row, { deliverTo: undefined });
        },
        budget,
    );
