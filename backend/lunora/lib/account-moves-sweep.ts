/**
 * The orphan sweep for the admin cleanup's erasing markers. A cleanup run deletes a guest's record, then releases its marker in a call of its
 * own (the `user` and `accountMoves` tables share no transaction). A release that fails every retry leaves a non-expiring marker for a user
 * that is gone, which nothing else selects again (`admin/cleanup.ts`). This finds those and deletes only them.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { MAX_LENGTH } from "./validators";

/**
 * A marker younger than this is kept: an active cleanup run deletes its user, then releases its marker in a call of its own, and the sweep
 * must not take the marker out from under it.
 */
export const ORPHAN_MARKER_GRACE_MS = 60 * 60 * 1000;

/**
 * Erasing markers one sweep run reads, so at most this many user lookups and, for the orphans, their deletes: a run sends about three D1
 * statements a marker, and a Worker invocation may send 50 on the Free plan.
 */
export const ORPHAN_MARKER_SWEEP_PAGE = 15;

/**
 * Deletes the cleanup's erasing markers (those that name a run, `leaseId`) whose user record is gone. A marker whose user still exists, a
 * marker of the account deletion (no `leaseId`: its workflow ends it, and the user row goes before it does) and every other kind stay.
 * A marker younger than {@link ORPHAN_MARKER_GRACE_MS} stays. One page of the `by_kind` index per run, then the next page by cursor.
 */
export const sweepOrphanedEraseMarkers = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), deleted: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const page = await ctx.db.accountMoves.findMany({
            consistency: "primary",
            cursor: args.cursor ?? null,
            limit: ORPHAN_MARKER_SWEEP_PAGE,
            where: { kind: "erasing" },
        });
        let deleted = 0;

        for (const marker of page.page) {
            if (marker.kind !== "erasing" || marker.leaseId === undefined || marker.leaseId === null || marker.createdAt > ctx.now - ORPHAN_MARKER_GRACE_MS) {
                continue;
            }

            const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", marker.userId) } });

            if (user === null || user === undefined) {
                await ctx.db.delete("accountMoves", marker._id);
                deleted += 1;
            }
        }

        const next = page.isDone ? null : (page.continueCursor ?? null);

        // The next page is its own run, carrying the cursor in its arguments: a chain that breaks is started again from the first page by
        // the next daily run, and what it already cleared is gone, so nothing is repeated or skipped.
        if (next !== null) {
            await ctx.scheduler.runAfter(0, internal.lib.account_moves_sweep.sweepOrphanedEraseMarkers, { cursor: next });
        }

        return { cursor: next, deleted };
    });
