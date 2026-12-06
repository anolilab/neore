/**
 * The "deliver to my messenger" setting of a routine: one of the owner's own paired connections that is told, in
 * generic text and a link, when a run finishes with a result (`notifications/messenger-delivery.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { requireDeliveryTarget } from "../messenger/delivery-target";

/** Routines one connection's removal looks through; a person has far fewer. */
const CLEAR_LIMIT = 500;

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
            await requireDeliveryTarget(ctx, ctx.user.userId, args.connectionId);
        }

        await patchRow(ctx.db, "triggers", trigger, { deliverTo: args.connectionId ?? undefined });

        ctx.log.event("triggers.set_delivery", { enabled: args.connectionId !== null });

        return null;
    });

/** Write surface for the messenger module: stops every routine of `userId` that delivers to a connection that is going away. */
export const clearTriggerDelivery = async (ctx: Pick<MutationCtx, "db">, userId: string, connectionId: Id<"messengerConnections">): Promise<void> => {
    const rows = await ctx.db
        .query("triggers")
        .withIndex("by_userId_organizationId", (q) => q.eq("userId", userId))
        .take(CLEAR_LIMIT);

    for (const row of rows) {
        if (row.deliverTo === connectionId) {
            await patchRow(ctx.db, "triggers", row, { deliverTo: undefined });
        }
    }
};
