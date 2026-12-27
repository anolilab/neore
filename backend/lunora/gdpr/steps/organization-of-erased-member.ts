/**
 * The organization of an erased account: when the person was its last member and nothing else is its future, the organization goes too
 * (its name, logo, billing address and settings are data about the people who made it).
 *
 * `deleteUserIdentity` queues one look per organization the person was a member of, before their member rows go (the look leaves their own
 * row out of its count). The look KEEPS the organization, and records only its id and a code, for the first of these that holds:
 *
 * - `has_member`: somebody else is a member. Looked at once more after 12 hours, since two members erased together each see the other's row.
 * - `open_invitation`: an invitation that is pending or accepted and has not run out (looked at again just after the last one does).
 * - `pending_joiner`: a directory is connected, or its domain is proved and open for joining, so somebody may still become a member. No retry.
 * - `live_subscription`: a Team plan still bills. The cancel `deleteUserIdentity` queued runs first, so the look tries again, five times
 *   over about two days, and then stops with a warning that names the organization and the code.
 * - `unreadable_row`: the row holds a date that does not read as a time, so it could not be put back.
 *
 * Data a former member filed under the organization is NOT a reason to keep it: it stays theirs, as after any organization's deletion
 * (`queueOrganizationErasure` removes what belongs to the organization, never what a person owns).
 *
 * Two steps, each a mutation of its own. The first runs the checks, saves the row in a claim record (a table of the root shard, which
 * only keeps what a mutation writes when the mutation ends) and queues the second, and ends. The second runs every check again, deletes the
 * row (a `.global()` table, which takes it at once), reads members and plans again from the primary, and puts the row back, unchanged and
 * under its id, if somebody appeared; only an empty second read queues the removal of everything else. If the second step stops after its
 * delete, what it wrote on the shard is undone and the saved row is still there: its retry finds the row gone and continues at the second
 * read. A look that finds neither the row nor a saved one means the delete route removed it, and queues the removal again.
 *
 * The queue delivers a message three times, seconds apart, so a second step can fail all three. The first step therefore also queues two
 * late looks (after 1 and 12 hours) before it ends: they run the same checks, finish what a stopped second step left (row gone, saved row
 * there), and do nothing when all went well. A late look queues no look of its own, so there are never more than these two, whichever way
 * the second step ended. Two runs at once are safe too: a row put back twice fails the second insert and is looked at again, and the
 * removal of everything else is safe to run twice.
 */
import { v } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { internalMutation } from "../../_generated/server";
import { queueOrganizationErasure } from "../../auth/organization-erasure";
import { LIVE_STATES } from "../../billing/gdpr";
import { datesAsNumbers } from "../../lib/better-auth-dates";
import { claimRow, putClaimResult, releaseClaim } from "../../lib/claim-once";
import { enqueueJob } from "../../lib/job-queue";
import { logger } from "../../lib/logger";
import { ROOT_SHARD_KEY } from "../../lib/shard-context";
import { MAX_LENGTH } from "../../lib/validators";

const erasureLogger = logger.scope("organization-of-erased-member");

type KeepCode = "has_member" | "joined_meanwhile" | "live_subscription" | "open_invitation" | "pending_joiner" | "unreadable_row";

/** The row as it was, kept from the first step until the second has finished. */
const SAVED_SCOPE = "organization-erase-row";

const SAVED_TTL_MS = 7 * 24 * 3_600_000;

/** The queue holds a delayed message for 12 hours at most. */
const LONGEST_DELAY_MS = 12 * 3_600_000;

/** Just after the last open invitation has run out. */
const AFTER_INVITATION_MS = 60_000;

/** Waits between the looks at a Team plan that still bills: five tries, about two days (the queue holds a message 12 hours at most). */
export const SUBSCRIPTION_LOOKS_MS = [3_600_000, 6 * 3_600_000, 12 * 3_600_000, 12 * 3_600_000, 12 * 3_600_000];

/**
 * The first step queues a look after each of these, before anything is deleted: the queue delivers a message three times, seconds apart,
 * and a second step that fails all three leaves the row deleted and the saved row there. A late look finds that and finishes it, and
 * finds nothing to do when all went well.
 */
const LATE_LOOKS_MS = [3_600_000, 12 * 3_600_000];

/** What a look is about: the organization, which try it is, the erased account (its own member row may still be there), and which step. */
interface Look {
    attempt: number;
    erasedUserId: string | undefined;
    organizationId: string;
    /** A look queued by the first step as a safety net: it finishes what a stopped second step left, and starts no look of its own. */
    late: boolean;
    /** Another member was seen on the first look: it is made once more, since two members erased together each see the other's row. */
    recheck: boolean;
    step: "check" | "delete";
}

interface Blocked {
    code: KeepCode;
    /** When to look again, in milliseconds from now; none for no later look. */
    laterMs?: number;
}

const lookAgain = async (look: Look, delayMs: number, change: Partial<Look> = {}): Promise<void> => {
    const { attempt, erasedUserId, late, organizationId, recheck, step } = { ...look, ...change };

    await enqueueJob(
        internal.gdpr.steps.organization_of_erased_member.eraseOrganizationOfErasedMember,
        {
            attempt,
            organizationId,
            ...(erasedUserId !== undefined && { erasedUserId }),
            ...(late && { late }),
            ...(recheck && { recheck }),
            ...(step === "delete" && { step }),
        },
        { delayMs: Math.min(delayMs, LONGEST_DELAY_MS), shardKey: ROOT_SHARD_KEY },
    );
};

/** Somebody other than the erased account is a member: its own row is queued for deletion and does not count, however many it has. */
const hasMember = async (ctx: Pick<MutationCtx, "db">, { erasedUserId, organizationId }: Look): Promise<boolean> =>
    Boolean(
        await ctx.db.member.findFirst({
            consistency: "primary",
            where: erasedUserId === undefined ? { organizationId } : { organizationId, userId: { ne: erasedUserId } },
        }),
    );

const hasLiveSubscription = async (ctx: Pick<MutationCtx, "db">, organizationId: string): Promise<boolean> => {
    const { page } = await ctx.db.payment_subscriptions.findMany({ consistency: "primary", limit: 50, where: { referenceId: organizationId } });

    // Whether something may still bill, whoever the provider is: not whether it can be cancelled here.
    return page.some((subscription) => LIVE_STATES.has(subscription.state));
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

/** A connected directory may add its first person at any moment, an active person of it may join, and so may anybody of an open domain. */
const mayStillJoin = async (ctx: Pick<MutationCtx, "db">, organizationId: string): Promise<boolean> => {
    if (await ctx.db.scimTokens.findFirst({ consistency: "primary", where: { organizationId } })) {
        return true;
    }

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

/** The first reason to keep the organization, or `undefined` when none holds. */
const blockerOf = async (ctx: MutationCtx, look: Look): Promise<Blocked | undefined> => {
    const { organizationId } = look;

    if (await hasMember(ctx, look)) {
        return { code: "has_member" };
    }

    const invitationLeft = await openInvitationFor(ctx, organizationId, ctx.now);

    if (invitationLeft !== undefined) {
        return { code: "open_invitation", laterMs: invitationLeft + AFTER_INVITATION_MS };
    }

    if (await mayStillJoin(ctx, organizationId)) {
        return { code: "pending_joiner" };
    }

    if (await hasLiveSubscription(ctx, organizationId)) {
        return { code: "live_subscription" };
    }

    return undefined;
};

const keep = (organizationId: string, code: KeepCode): void => {
    erasureLogger.info("Kept the organization of an erased account", { code, organizationId });
};

/** Logs why the organization stays and queues the later look its reason calls for. */
const keepFor = async (look: Look, { code, laterMs }: Blocked): Promise<void> => {
    keep(look.organizationId, code);

    if (look.late) {
        return;
    }

    if (code === "has_member" && !look.recheck) {
        await lookAgain(look, LONGEST_DELAY_MS, { recheck: true, step: "check" });
    } else if (code === "open_invitation" && laterMs !== undefined) {
        await lookAgain(look, laterMs, { step: "check" });
    } else if (code === "live_subscription") {
        const delayMs = SUBSCRIPTION_LOOKS_MS[look.attempt];

        if (delayMs === undefined) {
            erasureLogger.warn("An organization of an erased account still has a Team plan that bills; it was not deleted", {
                code,
                organizationId: look.organizationId,
            });
        } else {
            await lookAgain(look, delayMs, { attempt: look.attempt + 1, step: "check" });
        }
    }
};

/** The row goes back under the id it had: the typed `insert` takes no explicit id (see `run-webhooks/table-writes.ts`). Its JSON was written by this job from a row it read. */
const putBack = async (ctx: Pick<MutationCtx, "db">, row: Record<string, unknown>): Promise<void> => {
    const db = ctx.db as unknown as { insert: (table: string, document: Record<string, unknown>, options: { allowExplicitId: boolean }) => Promise<string> };

    await db.insert("organization", row, { allowExplicitId: true });
};

/** The row is gone: back if somebody has joined or a plan bills, else everything that belonged to it goes (again), and the saved row with it. */
const afterDelete = async (ctx: MutationCtx, look: Look): Promise<void> => {
    const { organizationId } = look;
    const saved = await claimRow(ctx, SAVED_SCOPE, organizationId);

    if (saved?.result && ((await hasMember(ctx, look)) || (await hasLiveSubscription(ctx, organizationId)))) {
        await putBack(ctx, JSON.parse(saved.result));
        await releaseClaim(ctx, SAVED_SCOPE, organizationId);
        keep(organizationId, "joined_meanwhile");

        return;
    }

    await queueOrganizationErasure(organizationId);

    // Gone by the delete route, nothing was saved. Gone by this job, the saved row has done its work.
    if (saved) {
        await releaseClaim(ctx, SAVED_SCOPE, organizationId);
    }
};

/** The first step: the checks, and the row saved before the second step is queued. */
const check = async (ctx: MutationCtx, look: Look): Promise<void> => {
    const { organizationId } = look;
    const row = await ctx.db.organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", organizationId) } });

    if (!row) {
        await afterDelete(ctx, look);

        return;
    }

    const blocked = await blockerOf(ctx, look);

    if (blocked) {
        await keepFor(look, blocked);

        return;
    }

    let restorable: typeof row;

    try {
        restorable = { ...row, ...datesAsNumbers("organization", row).patch };
    } catch {
        keep(organizationId, "unreadable_row");

        return;
    }

    await putClaimResult(ctx, SAVED_SCOPE, organizationId, { claimedAt: ctx.now, result: JSON.stringify(restorable), ttlMs: SAVED_TTL_MS });

    if (!look.late) {
        for (const delayMs of LATE_LOOKS_MS) {
            await lookAgain(look, delayMs, { attempt: 0, late: true, recheck: false, step: "check" });
        }
    }

    await lookAgain(look, 0, { step: "delete" });
};

/** The second step: every check again, the delete, and the second read. A row saved by the first step is what a retry continues from. */
const remove = async (ctx: MutationCtx, look: Look): Promise<void> => {
    const { organizationId } = look;
    const row = await ctx.db.organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", organizationId) } });

    if (row) {
        // The first step's write did not end up here (it was undone): it starts again.
        if (!(await claimRow(ctx, SAVED_SCOPE, organizationId))) {
            await check(ctx, look);

            return;
        }

        const blocked = await blockerOf(ctx, look);

        if (blocked) {
            await releaseClaim(ctx, SAVED_SCOPE, organizationId);
            await keepFor(look, blocked);

            return;
        }

        await ctx.db.delete("organization", row._id);
    }

    await afterDelete(ctx, look);
};

/** One organization of an erased account: see the file's comment. Safe to run twice. */
export const eraseOrganizationOfErasedMember = internalMutation
    .input({
        attempt: v.optional(v.number()),
        erasedUserId: v.optional(v.string().max(MAX_LENGTH.id)),
        late: v.optional(v.boolean()),
        organizationId: v.string().max(MAX_LENGTH.id),
        recheck: v.optional(v.boolean()),
        step: v.optional(v.literal("delete")),
    })
    .output(v.null())
    .mutation(async ({ args: { attempt = 0, erasedUserId, late = false, organizationId, recheck = false, step }, ctx }) => {
        const look: Look = { attempt, erasedUserId, late, organizationId, recheck, step: step ?? "check" };

        await (look.step === "delete" ? remove(ctx, look) : check(ctx, look));

        return null;
    });

/**
 * Queues {@link eraseOrganizationOfErasedMember} for one organization the erased account was a member of, before its member rows go. It
 * throws when the queue refuses, so the step fails and is tried again while the rows (and so the organizations to look at) are still
 * there. The look leaves the erased account's own member row out of its count, so it may run before that row is gone.
 */
export const queueOrganizationOfErasedMember = async (organizationId: string, erasedUserId: string): Promise<void> => {
    await enqueueJob(
        internal.gdpr.steps.organization_of_erased_member.eraseOrganizationOfErasedMember,
        { erasedUserId, organizationId },
        { shardKey: ROOT_SHARD_KEY },
    );
};
