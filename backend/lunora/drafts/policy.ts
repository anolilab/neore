/**
 * An organization's switch for unsent text (`unsentText` in the policy document): `off` keeps what its members type in its space on their
 * devices and removes what is on the server. It never turns anything on: without it, each person's own choice decides.
 *
 * Reads fail closed: a policy that cannot be read counts as `off`. Nothing is deleted on such a guess, only on a policy that says so.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { setDraftNotice } from "../auth/lib/draft-notice";
import { readPolicyState } from "../auth/lib/organization-policy";
import { readRunPolicy } from "../auth/lib/run-settings";
import { DRAFT_SYNC } from "../env";
import { enqueueJob } from "../lib/job-queue";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";

/** Members one page of the fan-out queues a removal for. */
const MEMBERS_PAGE = 50;

/** Drafts one call deletes: a row can hold about 400 KB, and a transaction reads at most 32 MiB. */
export const DELETE_BATCH = 40;

/** Whether unsent text may leave the device in this space, for this member. */
export const unsentTextPolicy = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    organizationId: string | null | undefined,
): Promise<"allowed" | "off" | "unreadable"> => {
    const policy = await readRunPolicy(ctx, userId, organizationId);

    if (policy.kind === "none") {
        return "allowed";
    }

    if (policy.kind === "unreadable") {
        return "unreadable";
    }

    return policy.policy.unsentText === "off" ? "off" : "allowed";
};

/**
 * Deletes a batch of the person's drafts of one organization's space and notes it, so that they are told once
 * (`acknowledgeDraftsRemoved`). Whether more are left. Ended ones stay until their day: they hold no text, and without them a save that
 * comes late would bring back what was sent.
 */
export const removeDraftsOfOrganization = async (ctx: MutationCtx, userId: string, organizationId: string): Promise<boolean> => {
    const { page } = await ctx.db.composerDrafts.findMany({ limit: DELETE_BATCH, where: { organizationId, state: "open", userId } });

    for (const row of page) {
        await ctx.db.delete("composerDrafts", row._id);
    }

    if (page.length > 0) {
        await setDraftNotice(ctx, userId, ctx.now);
    }

    return page.length === DELETE_BATCH;
};

/** On the member's own shard. The policy is asked again: it may have been taken back before the job came. */
export const removeOrganizationDrafts = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId, userId }, ctx }) => {
        const row = await ctx.db.organizationPolicies.findFirst({ consistency: "primary", where: { organizationId } });
        const state = readPolicyState(row?.document);

        if (state.kind === "policy" && state.policy.unsentText === "off" && (await removeDraftsOfOrganization(ctx, userId, organizationId))) {
            await runAfterOnShard(ctx.scheduler, 0, internal.drafts.policy.removeOrganizationDrafts, { organizationId, userId }, userId);
        }

        return null;
    });

/** On the root shard: queues the removal for every member, a page at a time. */
export const fanOutDraftRemoval = internalMutation
    .input({ cursor: v.optional(v.string()), organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { cursor, organizationId }, ctx }) => {
        const { continueCursor, isDone, page } = await ctx.db.member.findMany({ cursor, limit: MEMBERS_PAGE, where: { organizationId } });

        for (const { userId } of page) {
            await enqueueJob(internal.drafts.policy.removeOrganizationDrafts, { organizationId, userId }, { shardKey: userId });
        }

        if (!isDone && continueCursor) {
            await enqueueJob(internal.drafts.policy.fanOutDraftRemoval, { cursor: continueCursor, organizationId }, { shardKey: ROOT_SHARD_KEY });
        }

        return null;
    });

/**
 * Scheduled in the mutation that saves the policy. The policy's row is in D1, outside that transaction: should the mutation fail after it,
 * the policy stands without this job. Nothing is read or saved under it all the same, and each member's next refused save removes theirs.
 */
export const scheduleDraftRemoval = async (ctx: Pick<MutationCtx, "scheduler">, organizationId: string): Promise<void> => {
    if (DRAFT_SYNC) {
        await runAfterOnShard(ctx.scheduler, 0, internal.drafts.policy.fanOutDraftRemoval, { organizationId }, ROOT_SHARD_KEY);
    }
};
