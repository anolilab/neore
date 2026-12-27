import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { useOrganizationSecurityQuery } from "@/features/organization-security/hooks/use-organization-security";

export interface TeamPlanState {
    /** The organization had Team once and does not now: the freeze. Known to its owners only. */
    hadTeam: boolean;
    /** The answer for the organization shown has arrived. Until then a screen does not tell anybody to ask an owner. */
    isKnown: boolean;
    /** Only an owner may buy Team (checkout asks for the owner role). */
    isOwner: boolean;

    /**
     * Whether the active organization may add people and set up security. `true` until the answer is known, after a failed read, and while the limit is off or Team
     * is not for sale: nothing is hidden or closed on a guess.
     */
    isTeamPlan: boolean;
    organizationId: string | undefined;
    organizationName: string | undefined;
    /** When Team ended; `null` when it is not known. */
    teamEndedAt: number | null;
}

/**
 * What the active organization's plan allows, from the same read the security cards use (`getOrganizationSecurity`: every member may read it, and one for another
 * organization says nothing about this one).
 */
export const useTeamPlan = (): TeamPlanState => {
    const { authClient } = useAuth();
    const { data: organization } = useActiveOrganization(authClient);
    const { data: rules } = useOrganizationSecurityQuery(organization?.id);
    const isKnown = organization?.id !== undefined && rules?.organizationId === organization.id;

    if (!isKnown) {
        return {
            hadTeam: false,
            isKnown: false,
            isOwner: false,
            isTeamPlan: true,
            organizationId: organization?.id,
            organizationName: organization?.name,
            teamEndedAt: null,
        };
    }

    return {
        hadTeam: rules.hadTeam === true,
        isKnown: true,
        isOwner: rules.canEdit,
        isTeamPlan: rules.isTeamPlan !== false,
        organizationId: organization.id,
        organizationName: organization.name,
        teamEndedAt: rules.teamEndedAt ?? null,
    };
};
