/**
 * Retention for `verification`, better-auth's one-time tokens (sign-in codes, magic links, reset tokens): one `.global()` row per token,
 * with the address it was sent to in its identifier or value. better-auth refuses an expired token but never deletes it, and no column
 * names a person, so an account's erasure cannot find them; they leave when they expire instead.
 * Runs on `__root__` only: the table is in D1, the same from every shard.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";

/**
 * Rows deleted per run; a full page schedules the next one. Small, and one row at a time: every delete of this table fires the audit
 * triggers (`lib/audit-triggers.ts`), which doubles its `.global()` statements.
 */
export const VERIFICATION_SWEEP_PAGE = 20;

export const sweepExpiredVerifications = internalMutation
    .input({})
    .output(v.number())
    .mutation(async ({ ctx }) => {
        const { page: expired } = await ctx.db.verification.findMany({
            limit: VERIFICATION_SWEEP_PAGE,
            orderBy: [{ expiresAt: "asc" }],
            where: { expiresAt: { lt: ctx.now } },
        });

        for (const row of expired) {
            await ctx.db.delete("verification", row._id);
        }

        if (expired.length === VERIFICATION_SWEEP_PAGE) {
            await ctx.scheduler.runAfter(0, internal.auth.verification_sweep.sweepExpiredVerifications, {});
        }

        return expired.length;
    });
