/**
 * Team features through better-auth's own organization routes: an invitation made, resent or accepted, a member added, a team made, someone put in
 * a team. Each refuses with `TEAM_PLAN_REQUIRED` unless the organization is on Team (`billing/team-plan.ts`), and does nothing at all while the limit
 * is off or no reader is wired.
 *
 * Never asked, so never refused: removing, leaving, a role lowered, an invitation revoked or rejected, and the first member of an organization
 * (`/organization/create` adds its owner through `beforeAddMember`, and an organization must always be creatable: buying Team needs one). The
 * default team that creation makes does not pass through `/organization/create-team`, so it is not asked either.
 *
 * `beforeAcceptInvitation` runs before the invitation's status changes: a refused acceptance leaves it pending, and it works after paying.
 */
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";

import type { TeamPlanReader } from "../billing/team-plan";
import { isTeamLimitInForce, isTeamPlan, TEAM_PLAN_REQUIRED } from "../billing/team-plan";
import { ERROR_CODES, getErrorMessage } from "../lib/error-codes";

export const teamPlanApiError = (organizationId: string): APIError =>
    new APIError("FORBIDDEN", { code: TEAM_PLAN_REQUIRED, message: getErrorMessage(ERROR_CODES.TEAM_PLAN_REQUIRED), organizationId });

/** The `organizationHooks` of the organization plugin. The first member of an organization is never refused. */
export const teamPlanOrganizationHooks = (read: TeamPlanReader | undefined) => {
    const refuseUnlessTeam = async (organizationId: string, { firstMemberFree = false }: { firstMemberFree?: boolean } = {}): Promise<void> => {
        if (!read || !isTeamLimitInForce()) {
            return;
        }

        const facts = await read(organizationId);

        if (facts === null || (firstMemberFree && facts.members === 0)) {
            return;
        }

        if (!isTeamPlan(facts)) {
            throw teamPlanApiError(organizationId);
        }
    };

    return {
        beforeAcceptInvitation: async ({ invitation }: { invitation: { organizationId: string } }): Promise<void> => {
            await refuseUnlessTeam(invitation.organizationId);
        },
        beforeAddMember: async ({ member }: { member: { organizationId: string } }): Promise<void> => {
            await refuseUnlessTeam(member.organizationId, { firstMemberFree: true });
        },
        beforeAddTeamMember: async ({ team }: { team: { organizationId: string } }): Promise<void> => {
            await refuseUnlessTeam(team.organizationId);
        },
        beforeCreateInvitation: async ({ invitation }: { invitation: { organizationId: string } }): Promise<void> => {
            await refuseUnlessTeam(invitation.organizationId);
        },
    };
};

/**
 * What a hook cannot see. Resending an invitation returns before `beforeCreateInvitation` runs, and `beforeCreateTeam` cannot tell the default
 * team of a new organization from a team somebody made. Both are asked here, by path, for an owner or admin of the organization only: anyone else gets the
 * route's own answer and learns nothing of an organization's plan.
 */
export const teamPlanGuard = (read: TeamPlanReader | undefined) =>
    ({
        hooks: {
            before: [
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const body = (ctx.body ?? {}) as { organizationId?: unknown; resend?: unknown };

                        if (!read || !isTeamLimitInForce() || (ctx.path === "/organization/invite-member" && body.resend !== true)) {
                            return;
                        }

                        const session = await getSessionFromCtx(ctx);
                        const organizationId = body.organizationId || session?.session.activeOrganizationId;

                        if (!session || typeof organizationId !== "string") {
                            return;
                        }

                        const facts = await read(organizationId, session.user.id);

                        if (facts?.role?.split(",").some((role) => role.trim() === "owner" || role.trim() === "admin") === true && !isTeamPlan(facts)) {
                            throw teamPlanApiError(organizationId);
                        }
                    }),
                    matcher: (ctx: { path?: string }) => ctx.path === "/organization/create-team" || ctx.path === "/organization/invite-member",
                },
            ],
        },
        id: "neore-team-plan-guard",
    }) satisfies BetterAuthPlugin;
