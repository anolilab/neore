/**
 * The "deliver to my messenger" setting of a routine: one of the owner's own paired connections that is told, in
 * generic text and a link, when a run finishes with a result (`notifications/messenger-delivery.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { requireDeliveryTarget } from "../messenger/delivery-target";

/** Routines cleared per read; the loop runs until none names the connection, so no row is left behind. */
export const CLEAR_BATCH = 200;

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

/**
 * Write surface for the messenger module: stops every routine that delivers to a connection that is going away or being
 * re-paired. Found by index, all of them, so none can follow a later contact of the same connection.
 */
export const clearTriggerDelivery = async (ctx: Pick<MutationCtx, "db">, connectionId: Id<"messengerConnections">): Promise<void> => {
    let rows: Doc<"triggers">[];

    do {
        rows = await ctx.db
            .query("triggers")
            .withIndex("by_deliverTo", (q) => q.eq("deliverTo", connectionId))
            .take(CLEAR_BATCH);

        for (const row of rows) {
            await patchRow(ctx.db, "triggers", row, { deliverTo: undefined });
        }
    } while (rows.length === CLEAR_BATCH);
};
