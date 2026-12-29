/**
 * Removing a deleted organization's invitations, whatever their status: each holds the address of the person it asked. Queued by
 * `queueOrganizationErasure`; better-auth's own delete route removes them as well, so a second run finds nothing.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";

const invitationsLogger = logger.scope("organization-invitations");

/** Invitations one run deletes: the table is audited, so each delete is two `.global()` statements. */
const INVITATIONS_PER_RUN = 10;

export const deleteOrganizationInvitations = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const { page } = await ctx.db.invitation.findMany({ consistency: "primary", limit: INVITATIONS_PER_RUN, where: { organizationId } });

        for (const row of page) {
            await ctx.db.delete("invitation", row._id);
        }

        if (page.length >= INVITATIONS_PER_RUN) {
            await ctx.scheduler.runAfter(0, internal.auth.organization_invitations_erase.deleteOrganizationInvitations, { organizationId });
        }

        return null;
    });

/** Queue the removal of a deleted organization's invitations. Never throws. */
export const queueOrganizationInvitationsErase = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.auth.organization_invitations_erase.deleteOrganizationInvitations, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        invitationsLogger.error("Queueing an organization's invitation removal failed", { error, organizationId });
    }
};
