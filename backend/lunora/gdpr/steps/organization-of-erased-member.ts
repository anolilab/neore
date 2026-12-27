/**
 * The organization of an erased account: when the person was its last member and nothing else is its future, the organization goes too
 * (its name, logo, billing address and settings are data about the people who made it).
 *
 * `deleteUserIdentity` queues one job per organization the person was a member of, before their member rows go (the job leaves their own row out). The job KEEPS the
 * organization, and records only its id and a code, for the first of these that holds:
 *
 * - `has_member`: somebody else is a member.
 * - `open_invitation`: an invitation that is pending or accepted and has not run out (it is looked at again just after the last one does).
 * - `pending_joiner`: an active person of its SCIM directory, or its domain open for joining, so somebody may still become a member. No retry.
 * - `live_subscription`: a Team plan still bills. The cancel `deleteUserIdentity` queued runs first, so the job tries again, a few times
 *   over about two days, and then stops with a warning that names the organization and the code.
 * - `unreadable_row`: the row holds a date that does not read as a time, so it could not be put back.
 *
 * Data a former member filed under the organization is NOT a reason to keep it: it stays theirs, as after any organization's deletion
 * (`queueOrganizationErasure` removes what belongs to the organization, never what a person owns).
 *
 * The row is deleted, then members and subscriptions are read again from the primary. Somebody who joined in between puts the row back,
 * unchanged and with its id, and nothing is queued. Only an empty second read queues the removal of everything else, once.
 * One claim per organization keeps two runs from meeting in the middle; a run that stopped after the delete is picked up by the next one,
 * which finds the row gone and queues the removal (every job in it is safe to run twice).
 */
import { v } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { internalMutation } from "../../_generated/server";
import { queueOrganizationErasure } from "../../auth/organization-erasure";
import { isCancellable } from "../../billing/gdpr";
import { datesAsNumbers } from "../../lib/better-auth-dates";
import { claimFence, claimRow, putClaimResult, releaseClaim } from "../../lib/claim-once";
import { enqueueJob } from "../../lib/job-queue";
import { logger } from "../../lib/logger";
import { ROOT_SHARD_KEY } from "../../lib/shard-context";
import { MAX_LENGTH } from "../../lib/validators";

const erasureLogger = logger.scope("organization-of-erased-member");

type KeepCode = "has_member" | "joined_meanwhile" | "live_subscription" | "open_invitation" | "pending_joiner" | "unreadable_row";

const CLAIM_SCOPE = "organization-erase";

/** Longer than a run takes, short enough that a run that stopped holds nothing up for long. */
const CLAIM_TTL_MS = 5 * 60_000;

/** The queue holds a delayed message for 12 hours at most. */
const LONGEST_DELAY_MS = 12 * 3_600_000;

/** Just after the last open invitation has run out. */
const AFTER_INVITATION_MS = 60_000;

/** Waits between the looks at a Team plan that still bills: five tries, about two days (the queue holds a message 12 hours at most). */
export const SUBSCRIPTION_LOOKS_MS = [3_600_000, 6 * 3_600_000, 12 * 3_600_000, 12 * 3_600_000, 12 * 3_600_000];

/** The removal is queued a second time after this, in case the queue refused the first. */
const CONFIRM_AFTER_MS = 3_600_000;

/** What a look is about: the organization, which try it is, and the erased account, whose own member row may still be there. */
interface Look {
    attempt: number;
    erasedUserId: string | undefined;
    organizationId: string;
}

const lookAgain = async ({ attempt, erasedUserId, organizationId }: Look, delayMs: number): Promise<void> => {
    await enqueueJob(
        internal.gdpr.steps.organization_of_erased_member.eraseOrganizationOfErasedMember,
        { attempt, organizationId, ...(erasedUserId !== undefined && { erasedUserId }) },
        { delayMs: Math.min(delayMs, LONGEST_DELAY_MS), shardKey: ROOT_SHARD_KEY },
    );
};

/** Somebody other than the erased account is a member: its own row is queued for deletion and does not count. */
const hasMember = async (ctx: Pick<MutationCtx, "db">, { erasedUserId, organizationId }: Look): Promise<boolean> => {
    const { page } = await ctx.db.member.findMany({ consistency: "primary", limit: 2, where: { organizationId } });

    return page.some((member) => member.userId !== erasedUserId);
};

const hasLiveSubscription = async (ctx: Pick<MutationCtx, "db">, organizationId: string): Promise<boolean> => {
    const { page } = await ctx.db.payment_subscriptions.findMany({ consistency: "primary", limit: 50, where: { referenceId: organizationId } });

    return page.some((subscription) => isCancellable(subscription));
};

/** The invitation that holds the organization longest, as how many milliseconds from `now` it runs out; `undefined` when none is open. */
const openInvitationFor = async (ctx: Pick<MutationCtx, "db">, organizationId: string, now: number): Promise<number | undefined> => {
    const latest = await ctx.db.invitation.findFirst({
        consistency: "primary",
        orderBy: [{ expiresAt: "desc" }],
        where: { expiresAt: { gt: now }, organizationId, status: { in: ["accepted", "pending"] } },
    });

    return latest ? latest.expiresAt - now : undefined;
};

const mayStillJoin = async (ctx: Pick<MutationCtx, "db">, organizationId: string): Promise<boolean> => {
    const listed = await ctx.db.scimUsers.findFirst({ consistency: "primary", where: { active: true, deletedAt: { isNull: true }, organizationId } });

    if (listed) {
        return true;
    }

    const [rules, domain] = await Promise.all([
        ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId } }),
        ctx.db.organizationDomains.findFirst({ consistency: "primary", where: { organizationId, verifiedDomain: { isNull: false } } }),
    ]);

    return rules?.domainJoin === true && domain !== null;
};

const keep = (organizationId: string, code: KeepCode): void => {
    erasureLogger.info("Kept the organization of an erased account", { code, organizationId });
};

/** The row as it was, kept while the organization is deleted: a run that stops after its delete still has it to put back. */
const SAVED_SCOPE = "organization-erase-row";

const SAVED_TTL_MS = 7 * 24 * 3_600_000;

/** The row goes back under the id it had: the typed `insert` takes no explicit id (see `run-webhooks/table-writes.ts`). Its JSON was written by this job from a row it read. */
const putBack = async (ctx: Pick<MutationCtx, "db">, row: Record<string, unknown>): Promise<void> => {
    const db = ctx.db as unknown as { insert: (table: string, document: Record<string, unknown>, options: { allowExplicitId: boolean }) => Promise<string> };

    await db.insert("organization", row, { allowExplicitId: true });
};

const decide = async (ctx: MutationCtx, look: Look): Promise<void> => {
    const { attempt, organizationId } = look;
    const row = await ctx.db.organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", organizationId) } });

    // Gone already. A run that stopped after its delete left the row in `SAVED_SCOPE`: somebody who joined since gets it back, else the
    // removal is queued (again), which is safe. Gone by the delete route, nothing was saved and the removal is queued again.
    if (!row) {
        const saved = await claimRow(ctx, SAVED_SCOPE, organizationId);

        if (saved?.result && ((await hasMember(ctx, look)) || (await hasLiveSubscription(ctx, organizationId)))) {
            await putBack(ctx, JSON.parse(saved.result));
            await releaseClaim(ctx, SAVED_SCOPE, organizationId);
            keep(organizationId, "joined_meanwhile");

            return;
        }

        await queueOrganizationErasure(organizationId);
        await releaseClaim(ctx, SAVED_SCOPE, organizationId);

        return;
    }

    if (await hasMember(ctx, look)) {
        keep(organizationId, "has_member");

        return;
    }

    const { now } = ctx;
    const invitationLeft = await openInvitationFor(ctx, organizationId, now);

    if (invitationLeft !== undefined) {
        keep(organizationId, "open_invitation");
        await lookAgain(look, invitationLeft + AFTER_INVITATION_MS);

        return;
    }

    if (await mayStillJoin(ctx, organizationId)) {
        keep(organizationId, "pending_joiner");

        return;
    }

    if (await hasLiveSubscription(ctx, organizationId)) {
        keep(organizationId, "live_subscription");

        const delayMs = SUBSCRIPTION_LOOKS_MS[attempt];

        if (delayMs === undefined) {
            erasureLogger.warn("An organization of an erased account still has a Team plan that bills; it was not deleted", {
                code: "live_subscription",
                organizationId,
            });
        } else {
            await lookAgain({ ...look, attempt: attempt + 1 }, delayMs);
        }

        return;
    }

    let restorable: typeof row;

    try {
        restorable = { ...row, ...datesAsNumbers("organization", row).patch };
    } catch {
        keep(organizationId, "unreadable_row");

        return;
    }

    await putClaimResult(ctx, SAVED_SCOPE, organizationId, { claimedAt: now, result: JSON.stringify(restorable), ttlMs: SAVED_TTL_MS });
    await ctx.db.delete("organization", row._id);

    if ((await hasMember(ctx, look)) || (await hasLiveSubscription(ctx, organizationId))) {
        await putBack(ctx, { ...restorable });
        await releaseClaim(ctx, SAVED_SCOPE, organizationId);
        keep(organizationId, "joined_meanwhile");

        return;
    }

    await queueOrganizationErasure(organizationId);
    await releaseClaim(ctx, SAVED_SCOPE, organizationId);
    await lookAgain({ ...look, attempt: 0 }, CONFIRM_AFTER_MS);
};

/** One organization of an erased account: see the file's comment. Safe to run twice and to run at the same time. */
export const eraseOrganizationOfErasedMember = internalMutation
    .input({
        attempt: v.optional(v.number()),
        erasedUserId: v.optional(v.string().max(MAX_LENGTH.id)),
        organizationId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args: { attempt = 0, erasedUserId, organizationId }, ctx }) => {
        const look: Look = { attempt, erasedUserId, organizationId };
        const claimedAt = await claimFence(ctx, CLAIM_SCOPE, organizationId, { ttlMs: CLAIM_TTL_MS });

        // Another run is in the middle of it: look again once its claim has run out.
        if (claimedAt === null) {
            await lookAgain(look, CLAIM_TTL_MS + 1000);

            return null;
        }

        try {
            await decide(ctx, look);
        } finally {
            await releaseClaim(ctx, CLAIM_SCOPE, organizationId, claimedAt);
        }

        return null;
    });

/**
 * Queues {@link eraseOrganizationOfErasedMember} for one organization the erased account was a member of, before its member rows go. It
 * throws when the queue refuses, so the step fails and is tried again while the rows (and so the organizations to look at) are still
 * there. The job leaves the erased account's own member row out of its count, so it may run before that row is gone.
 */
export const queueOrganizationOfErasedMember = async (organizationId: string, erasedUserId: string): Promise<void> => {
    await enqueueJob(
        internal.gdpr.steps.organization_of_erased_member.eraseOrganizationOfErasedMember,
        { erasedUserId, organizationId },
        { shardKey: ROOT_SHARD_KEY },
    );
};
