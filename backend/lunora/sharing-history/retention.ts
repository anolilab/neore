/**
 * The history keeps a row for 24 months (`SHARING_EVENT_RETENTION_MS`), then this daily sweep deletes it, a page at a time and one row
 * at a time, like the other history tables. Safe to run twice: a deleted row is not read again.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { SHARING_EVENT_RETENTION_MS } from "./events";

/** Rows one call deletes (a read, then 2 statements a delete) before it schedules itself again. */
export const RETENTION_PAGE = 10;

export const sweepExpiredSharingEvents = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const { page } = await ctx.db.sharingEvents.findMany({
            consistency: "primary",
            limit: RETENTION_PAGE,
            orderBy: [{ at: "asc" }],
            where: { at: { lt: ctx.now - SHARING_EVENT_RETENTION_MS } },
        });

        for (const row of page) {
            await ctx.db.delete("sharingEvents", row._id);
        }

        if (page.length >= RETENTION_PAGE) {
            await ctx.scheduler.runAfter(0, internal.sharing_history.retention.sweepExpiredSharingEvents, {});
        }

        return null;
    });
