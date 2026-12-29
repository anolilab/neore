/**
 * The organizations that have no member (`docs/agents/orphan-sweeps.md`): what accounts erased before `gdpr/steps/organization-of-erased-member.ts`
 * left behind, with a name, a logo, a billing address and settings and nobody to read them. The owner decides on these, so this sweep has a
 * switch of its own, `ORPHAN_ORGANIZATIONS_SWEEP_DELETE`, never the one of the other sweeps, and counts until it is `true` or `1`.
 *
 * Daily on the root shard (`crons.ts`), a page of the `organization` table a run. A candidate is an organization with no member, read from the
 * primary, more than seven days old (an organization is created before its owner's member row). Each is put to the same question the look of an
 * erased account asks (`organizationVerdict`, one function for both, so the dry run cannot drift from what the look does): kept, with a code
 * (`open_invitation`, `pending_joiner`, `live_subscription`, `unreadable_row`), or erased. The count says how many of each.
 *
 * With the switch on it queues that look, for an organization the verdict says goes and that still has no member when asked again; the look asks
 * the switch itself at both its steps, so turning it off stops a queued one before it deletes (`origin: "sweep"`). A read that fails keeps the
 * organization and counts as skipped: "could not look" is never "no member".
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { orphanOrganizationsSweepDeletes } from "../env";
import { organizationVerdict, sweepLookOf } from "../gdpr/steps/organization-of-erased-member";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { emptyCounts, logCounts, ORPHAN_MIN_AGE_MS, vOrphanCounts, withOrphan } from "../lib/orphan-sweep";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";

const sweepLogger = logger.scope("organizations-without-member-sweep");

/** An organization is created before its owner's member row, and a sign-up flow may take a while: younger than this is never looked at. */
const MIN_AGE_MS = Math.max(7 * 24 * 3_600_000, ORPHAN_MIN_AGE_MS);

/**
 * Organizations a run reads. Each one with no member costs about ten statements on `.global()` tables (its member, then the look's own reads:
 * the row, members, invitations, directory token and people, security, domains, plans), and a run keeps to the 50 a Worker may spend, so four.
 * An organization with a member costs one.
 */
const PAGE = 4;

const readFailed = (what: string) => (error: unknown) => {
    sweepLogger.error(`Reading ${what} during the sweep of organizations without a member failed; the organization is kept`, { error });
};

/** Whether anybody is a member, from the primary: `undefined` when it could not be read. */
const memberOf = async (ctx: MutationCtx, organizationId: string): Promise<boolean | undefined> => {
    try {
        return (await ctx.db.member.findFirst({ consistency: "primary", where: { organizationId } })) !== null;
    } catch (error) {
        readFailed("the members")(error);

        return undefined;
    }
};

export const sweepOrganizationsWithoutMember = internalMutation
    .input({
        counts: v.optional(vOrphanCounts),
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        keeps: v.optional(v.record(v.string(), v.number())),
        withoutMember: v.optional(v.number()),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const deleting = orphanOrganizationsSweepDeletes();
        const page = await ctx.db.organization.findMany({
            ...(args.cursor !== undefined && { cursor: args.cursor }),
            consistency: "primary",
            limit: PAGE,
        });
        let counts = { ...(args.counts ?? emptyCounts()) };
        const keeps = { ...args.keeps };
        let withoutMember = args.withoutMember ?? 0;

        counts = { ...counts, examined: counts.examined + page.page.length };

        for (const row of page.page) {
            if (ctx.now - row._creationTime < MIN_AGE_MS) {
                continue;
            }

            const organizationId = row._id as string;
            const hasMember = await memberOf(ctx, organizationId);

            if (hasMember === undefined) {
                counts = { ...counts, skipped: counts.skipped + 1 };

                continue;
            }

            if (hasMember) {
                continue;
            }

            withoutMember += 1;

            let verdict;

            try {
                verdict = await organizationVerdict(ctx, sweepLookOf(organizationId));
            } catch (error) {
                readFailed("an organization")(error);
                counts = { ...counts, skipped: counts.skipped + 1 };

                continue;
            }

            if (verdict.kind === "kept" || verdict.kind === "unreadable_row") {
                const code = verdict.kind === "kept" ? verdict.blocked.code : "unreadable_row";

                keeps[code] = (keeps[code] ?? 0) + 1;

                continue;
            }

            if (verdict.kind === "gone") {
                continue;
            }

            counts = withOrphan(counts, row._creationTime);

            if (!deleting) {
                continue;
            }

            // Asked again by itself, right before: somebody who joined since keeps the organization. The look asks every check once more, and the switch.
            const stillEmpty = (await memberOf(ctx, organizationId)) === false;

            if (!stillEmpty) {
                counts = { ...counts, skipped: counts.skipped + 1 };

                continue;
            }

            await enqueueJob(
                internal.gdpr.steps.organization_of_erased_member.eraseOrganizationOfErasedMember,
                { organizationId, origin: "sweep" },
                { shardKey: ROOT_SHARD_KEY },
            );
        }

        if (!page.isDone && page.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.auth.organizations_without_member_sweep.sweepOrganizationsWithoutMember, {
                counts,
                cursor: page.continueCursor,
                keeps,
                withoutMember,
            });

            return null;
        }

        logCounts(sweepLogger, "organizationsWithoutMember", counts, ctx.now);
        sweepLogger.info("Organizations without a member, by what the look would do", { keeps, switchOn: deleting, withoutMember, wouldGo: counts.orphans });

        return null;
    });
