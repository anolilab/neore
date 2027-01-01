import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { getOrganization } from "./better-auth-queries";
import { resolveActiveMembership } from "./organization-helpers";
import { resolveUserPlan, type UserPlan } from "./plan";

export interface UserAuthFlags {
    isAnonymous: boolean;
    plan: UserPlan;
    role: string | null;
}

/**
 * The flags an HTTP route reads off the `user` row for a sign-in, from the rows already read. The plan is the user's own Pro, or the
 * session's ACTIVE organization once `resolveActiveMembership` proved the membership; the organization is read only after that.
 */
export const userAuthFlagsOf = async (
    context: QueryCtx,
    user: Pick<Doc<"user">, "baseTier" | "isAnonymous" | "role"> | null,
    session: Pick<Doc<"session">, "activeOrganizationId" | "expiresAt" | "userId"> | null,
    userId: string,
): Promise<UserAuthFlags> => {
    const membership = await resolveActiveMembership(context, session, userId);
    const organization = membership ? await getOrganization(context, membership.organizationId) : null;

    return { isAnonymous: user?.isAnonymous === true, plan: resolveUserPlan(user, [organization]), role: user?.role ?? null };
};
