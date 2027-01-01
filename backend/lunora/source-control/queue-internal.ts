/** Housekeeping for `reviewQueueSkips`: a skip is dropped once its time has passed. */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";

const SWEEP_BATCH = 100;

export const sweepQueueSkips = internalMutation
    .input({})
    .output(v.object({ deleted: v.number() }))
    .mutation(async ({ ctx }) => {
        const rows = await ctx.db
            .query("reviewQueueSkips")
            .withIndex("by_until", (q) => q.lte("until", ctx.now))
            .take(SWEEP_BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("reviewQueueSkips", row._id)));

        return { deleted: rows.length };
    });
