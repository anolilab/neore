/**
 * A user's PLAN, as the rate limiter and the daily limits read it
 * (`getUserTier`, `dailyLimitTierOf`).
 *
 * Two things make a user premium: their OWN Pro subscription (`user.baseTier`,
 * bought per user through `billing/`), or an organization of theirs on a paid
 * tier (`organization.baseTier` — Team through `billing/`, or set by a platform
 * admin via `auth_billing.setOrganizationBillingTier`). Which organizations
 * count is the caller's decision: the session's ACTIVE one for a request, every
 * membership for a run with no session.
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { getMembersByUserId, getOrganization, getUser } from "./better-auth-queries";

export type UserPlan = "premium" | null;

const isPaidOrganization = (organization: Pick<Doc<"organization">, "baseTier"> | null | undefined): boolean =>
    organization?.baseTier === "pro" || organization?.baseTier === "enterprise";

export const resolveUserPlan = (
    user: Pick<Doc<"user">, "baseTier"> | null | undefined,
    organizations: ReadonlyArray<Pick<Doc<"organization">, "baseTier"> | null | undefined>,
): UserPlan => (user?.baseTier === "pro" || organizations.some((organization) => isPaidOrganization(organization)) ? "premium" : null);

/**
 * The plan of a run with no session, for a user row already read: every membership counts. The memberships are read only
 * when the user's own plan does not settle it.
 */
export const readRunPlanOf = async (context: QueryCtx, user: Pick<Doc<"user">, "_id" | "baseTier"> | null): Promise<UserPlan> => {
    if (user === null) {
        return null;
    }

    const own = resolveUserPlan(user, []);

    if (own !== null) {
        return own;
    }

    const memberships = await getMembersByUserId(context, user._id);
    const organizations = await Promise.all(memberships.map(async (membership) => await getOrganization(context, membership.organizationId)));

    return resolveUserPlan(user, organizations);
};

/** The plan behind `getUserRunPlanQuery`, readable from a mutation's db too. */
export const readUserRunPlan = async (context: QueryCtx, userId: string): Promise<{ isAdmin: boolean; plan: UserPlan }> => {
    const user = await getUser(context, userId);

    return { isAdmin: user?.role === "admin", plan: await readRunPlanOf(context, user) };
};
