import { useQuery } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

import type { OwnedOrganizationSecurity } from "./use-organization-security";
import { useOrganizationSso } from "./use-organization-sso";

/** The six features a Security card lists, in the order the cards stand in. */
export type SecurityFeatureLine = "accessLimits" | "auditLog" | "domains" | "scim" | "signInRule" | "sso";

export const SECURITY_FEATURE_ORDER: ReadonlyArray<SecurityFeatureLine> = ["sso", "domains", "scim", "signInRule", "accessLimits", "auditLog"];

/**
 * The features of an organization without Team that its owner could set up and has not: open to it (`security.features`) and no rule, connection or domain
 * stored. Each of those keeps its own card (`sso-card.tsx` and its neighbours) and is not listed here, so a feature is shown once, in one place.
 *
 * Reads only while the organization is not on Team. `undefined` until every read has answered, and after a failed one, so nothing is listed on a guess. The
 * reads share their keys with the cards', so they cost no extra request.
 */
export const useUnsetFeatures = (security: OwnedOrganizationSecurity): SecurityFeatureLine[] | undefined => {
    const crpc = useCRPC();
    const { features, organizationId, rules } = security;
    const isFrozen = rules.isTeamPlan === false;
    const sso = useOrganizationSso(organizationId);
    const scimOptions = crpc.scim.functions.getScim.queryOptions({}, { live: false });
    const scim = useQuery({ ...scimOptions, enabled: isFrozen, queryKey: [...scimOptions.queryKey, organizationId] });
    const domainOptions = crpc.organization_security.domains.listDomains.queryOptions({}, { live: false });
    const domains = useQuery({ ...domainOptions, enabled: isFrozen, queryKey: [...domainOptions.queryKey, organizationId] });

    if (!isFrozen || features === undefined || !sso.data || !scim.data || !domains.data) {
        return undefined;
    }

    const isUnset: Record<SecurityFeatureLine, boolean> = {
        accessLimits: features.accessLimits && rules.sessionMaxHours === null && !rules.isAddressLimited,
        auditLog: features.auditLog && rules.auditLogSince === null,
        domains: (features.sso || features.domainJoin || features.scim) && domains.data.length === 0,
        scim: features.scim && scim.data.connection === null && !scim.data.isEnding,
        signInRule: features.signInRule && rules.signInRule === null,
        sso: features.sso && sso.data.connection === null,
    };

    return SECURITY_FEATURE_ORDER.filter((feature) => isUnset[feature]);
};
