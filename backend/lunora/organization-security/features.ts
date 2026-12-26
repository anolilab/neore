/**
 * Which of the organization security features an organization may turn on. Off by default: a feature opens with its PostHog flag
 * (for the person, or for the organization as a group), or for a whole installation with `ORGANIZATION_SECURITY_FEATURES`.
 *
 * A flag decides who may SET a rule, never whether one that is set holds: the checks read the stored rule alone, so an
 * unreachable PostHog cannot open an organization that closed itself, and turning a flag off leaves its owner free to
 * take a rule back.
 */
import { ORGANIZATION_SECURITY_FEATURES } from "../env";
import { readFeatureFlag } from "../lib/feature-flag";

export const SECURITY_FEATURE_FLAGS = {
    accessLimits: "organization-access-limits",
    auditLog: "organization-audit-log",
    domainJoin: "organization-domain-join",
    scim: "organization-scim",
    signInRule: "organization-sign-in-rule",
    sso: "organization-sso",
} as const;

export type SecurityFeature = keyof typeof SECURITY_FEATURE_FLAGS;

/** The features the operator opened for every organization of this installation: `all`, or a comma-separated list of names. */
export const installationFeatures = (configured: string): ReadonlySet<SecurityFeature> => {
    const names = new Set(configured.split(",").map((name) => name.trim()));
    const known = Object.keys(SECURITY_FEATURE_FLAGS) as SecurityFeature[];

    return new Set(known.filter((feature) => names.has("all") || names.has(feature)));
};

/** Whether the person may set the feature up for the organization. An action's question: it asks PostHog. */
export const isSecurityFeatureOn = async (feature: SecurityFeature, caller: { organizationId: string; userId: string }): Promise<boolean> =>
    installationFeatures(ORGANIZATION_SECURITY_FEATURES).has(feature) ||
    (await readFeatureFlag(SECURITY_FEATURE_FLAGS[feature], caller.userId, { groups: { organization: caller.organizationId } })) === true;
