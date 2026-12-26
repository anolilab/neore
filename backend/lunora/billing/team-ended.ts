/**
 * The mail to an organization's owners when its Team plan ends, sent once per ending.
 *
 * {@link queueTeamEndedMail} is called where a tier goes from Team to free (`auth/billing.ts`: the Creem webhook, and a platform administrator's change). It decides
 * on the transition, so a webhook that repeats finds the tier already free and sends nothing, and `past_due` never changes the tier at all. It sends only while the
 * limit holds (`billing/team-plan.ts`): with it off, nothing is frozen and there is nothing to tell. The job is claimed once per ending, because the queue delivers at least
 * once, and it reads the owners and the member count when it runs, so what the mail says is what is true then.
 *
 * The same transition writes `organization.teamEndedAt` ({@link teamEndingPatch}), whatever the limit says: it is a fact about the plan, and what the notice shows once the
 * limit is on.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalQuery } from "../_generated/server";
import { sendTeamEnded } from "../email/functions";
import { DEFAULT_EMAIL_LOCALE } from "../email/locale";
import { storedLanguageOf } from "../email/stored-language";
import { SITE_URL } from "../env";
import { isOwnerRole } from "../auth/lib/owner-role";
import { enqueueJobAfterCommit } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MEMBERSHIP_LIMIT } from "../lib/constants";
import { isTeamLimitInForce } from "./team-plan";

const teamEndedLogger = logger.scope("team-ended");

const TRAILING_SLASH = /\/$/u;

const TEAM_TIERS: ReadonlySet<string> = new Set(["enterprise", "pro"]);

interface TierChange {
    after: null | string | undefined;
    before: null | string | undefined;
}

/** Whether a change of tier ends Team: from a Team tier to anything else. */
export const endsTeam = (before: null | string | undefined, after: null | string | undefined): boolean =>
    before != null && TEAM_TIERS.has(before) && (after == null || !TEAM_TIERS.has(after));

/** What a change of tier writes beside the tier: when Team ended, and nothing any more once it is back. */
export const teamEndingPatch = (change: TierChange, now: number): { teamEndedAt?: null | number } => {
    if (endsTeam(change.before, change.after)) {
        return { teamEndedAt: now };
    }

    return change.after != null && TEAM_TIERS.has(change.after) ? { teamEndedAt: null } : {};
};

/** Queues the mail for an organization whose tier has just changed, when that ended Team and the limit holds. `now`: the moment of the change, which names the ending. */
export const queueTeamEndedMail = async (
    ctx: Pick<MutationCtx, "scheduler">,
    organization: { _id: string },
    change: TierChange,
    now: number,
): Promise<void> => {
    if (!endsTeam(change.before, change.after) || !isTeamLimitInForce()) {
        return;
    }

    const organizationId = String(organization._id);

    await enqueueJobAfterCommit(
        ctx,
        internal.billing.team_ended.notifyOwners,
        { organizationId },
        { once: { jobId: `team-ended:${organizationId}:${String(now)}` }, shardKey: ROOT_SHARD_KEY },
    );
};

/** The addresses of the owners who can sign in, the organization's name and its member count, read now. */
export const readTeamEndedFacts = internalQuery
    .input({ organizationId: v.string() })
    .output(
        v.union(
            v.object({ members: v.number(), name: v.string(), owners: v.array(v.object({ email: v.string(), userId: v.string() })), tier: v.string() }),
            v.null(),
        ),
    )
    .query(async ({ args: { organizationId }, ctx }) => {
        const organization = await ctx.db.organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", organizationId) } });

        if (!organization) {
            return null;
        }

        const [members, { page: people }] = await Promise.all([
            ctx.db.member.count({ organizationId }),
            ctx.db.member.findMany({ limit: MEMBERSHIP_LIMIT, where: { organizationId } }),
        ]);
        const owners = people.filter((member) => isOwnerRole(member.role));
        const { page: accounts } =
            owners.length === 0
                ? { page: [] }
                : await ctx.db.user.findMany({ limit: MEMBERSHIP_LIMIT, where: { _id: { in: owners.map((owner) => ctx.db.asId("user", owner.userId)) } } });

        return {
            members,
            name: organization.name,
            owners: accounts
                .filter((account) => account.banned !== true)
                .map((account) => {
                    return { email: account.email, userId: String(account._id) };
                }),
            tier: organization.baseTier ?? "free",
        };
    });

/** Mails each owner at their account address, in the language they use the app in. Sends nothing when Team is back by the time it runs: nobody is told about an ending that is over. */
export const notifyOwners = internalAction
    .input({ jobId: v.optional(v.string()), organizationId: v.string() })
    .output(v.null())
    .action(async ({ args: { organizationId }, ctx }) => {
        const facts = await ctx.runQuery(internal.billing.team_ended.readTeamEndedFacts, { organizationId });

        if (facts === null || TEAM_TIERS.has(facts.tier)) {
            return null;
        }

        const teamUrl = `${SITE_URL.replace(TRAILING_SLASH, "")}/chat?settings=true&settingsTab=auth-members`;

        for (const { email, userId } of facts.owners) {
            try {
                const locale = (await storedLanguageOf(userId)) ?? DEFAULT_EMAIL_LOCALE;

                await sendTeamEnded({ locale, members: facts.members, organizationName: facts.name, teamUrl, to: email });
            } catch (error) {
                teamEndedLogger.error("The mail that Team has ended could not be queued", { error, organizationId });
            }
        }

        return null;
    });
