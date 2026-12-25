/**
 * Removing an organization's security settings with the organization, queued from better-auth's delete route (`auth.ts`).
 * Safe to run twice. The queue is only the prompt path: the daily sweep removes what it never delivered.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";

const securityLogger = logger.scope("organization-security");

const SWEEP_PAGE = 100;

export const deleteOrganizationSecurity = internalMutation
    .input({ organizationId: v.string() })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const row = await ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId } });

        if (row) {
            await ctx.db.delete("organizationSecurity", row._id);
        }

        return null;
    });

/** Queue the removal of a deleted organization's security settings. Never throws. */
export const queueOrganizationSecurityErase = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.organization_security.erase.deleteOrganizationSecurity, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        securityLogger.error("Queueing the removal of an organization's security settings failed", { error, organizationId });
    }
};

/** Gone only when the organization table was read and has no such row; a read that failed keeps the settings. */
const isOrganizationGone = async (db: MutationCtx["db"], organizationId: string): Promise<boolean> => {
    try {
        return (await db.organization.findFirst({ consistency: "primary", where: { _id: db.asId("organization", organizationId) } })) === null;
    } catch (error) {
        securityLogger.error("Reading an organization during the security sweep failed; its settings are kept", { error, organizationId });

        return false;
    }
};

/** Daily cron job (`crons.ts` PERIODIC_JOBS), a page at a time. */
export const sweepOrphanedOrganizationSecurity = internalMutation
    .input({ cursor: v.optional(v.string()) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const page = await ctx.db.organizationSecurity.findMany({ cursor: args.cursor, limit: SWEEP_PAGE });

        for (const row of page.page) {
            if (await isOrganizationGone(ctx.db, row.organizationId)) {
                await ctx.db.delete("organizationSecurity", row._id);
            }
        }

        if (!page.isDone && page.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.organization_security.erase.sweepOrphanedOrganizationSecurity, { cursor: page.continueCursor });
        }

        return null;
    });
