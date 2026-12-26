import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import { http, HttpResponse } from "msw";

import type { LunoraFixture } from "../lunora";
import { lunora } from "../lunora";
import { ORGANIZATION } from "../session";

const { functions } = api.organization_security;

type Rules = ReturnOf<typeof functions.getOrganizationSecurity>;

export interface TeamPlanOptions {
    /** The organization had Team and does not now (the owner's answer). */
    hadTeam?: boolean;
    /** Whether the person owns the organization, the server's own `canEdit`. */
    isOwner?: boolean;
    /** The organization is on Team, or the limit is off, or Team is not for sale: the same answer for all three. */
    isTeamPlan?: boolean;
    /** What is already set up, over a rules answer with nothing set. */
    rules?: Partial<Rules>;
    teamEndedAt?: number | null;
}

/** What `getOrganizationSecurity` answers for the plan, over the rules a story sets. Owners only get the ended state. */
export const teamPlanFixtures = ({
    hadTeam = false,
    isOwner = true,
    isTeamPlan = false,
    rules = {},
    teamEndedAt = null,
}: TeamPlanOptions = {}): LunoraFixture[] => [
    lunora(functions.getOrganizationSecurity, {
        auditLogSince: null,
        canEdit: isOwner,
        domainJoin: false,
        hadTeam: isOwner && !isTeamPlan && hadTeam,
        ipRanges: [],
        isAddressLimited: false,
        isTeamPlan,
        organizationId: ORGANIZATION.id,
        revision: 1,
        sessionMaxHours: null,
        signInRule: null,
        teamEndedAt: isOwner && !isTeamPlan && hadTeam ? teamEndedAt : null,
        ...rules,
    }),
];

/** better-auth's `has-permission`: which of the questions the members and usage pages ask are answered yes. */
export const permissionHandlers = ({ canInvite = true }: { canInvite?: boolean } = {}) => [
    http.post("*/api/auth/organization/has-permission", async ({ request }) => {
        const { permissions } = (await request.json()) as { permissions?: Record<string, string[]> };

        return HttpResponse.json({ error: null, success: permissions?.["invitation"] === undefined || canInvite });
    }),
];
