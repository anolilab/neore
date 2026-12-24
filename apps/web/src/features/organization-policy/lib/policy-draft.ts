/** Pure edits of an organization's policy document, for the owner's form. The document's text is the one source: a form edit rewrites it. */
import type { ManagedSettingKey, OrganizationPolicy, PolicyParseResult, SettingPolicy } from "@neore/backend/auth/organization-policy";
import { parseOrganizationPolicyForSave, POLICY_SCHEMA_VERSION } from "@neore/backend/auth/organization-policy";

export const EMPTY_POLICY: OrganizationPolicy = { schemaVersion: POLICY_SCHEMA_VERSION };

/** What an owner decides about one setting; `unset` leaves it to each member. */
export type SettingRule = "default-off" | "default-on" | "locked-off" | "locked-on" | "unset";

const RULES: Record<Exclude<SettingRule, "unset">, SettingPolicy> = {
    "default-off": { locked: false, value: false },
    "default-on": { locked: false, value: true },
    "locked-off": { locked: true, value: false },
    "locked-on": { locked: true, value: true },
};

export const settingRuleOf = (policy: OrganizationPolicy, key: ManagedSettingKey): SettingRule => {
    const entry = policy.settings?.[key];

    if (!entry) {
        return "unset";
    }

    return `${entry.locked ? "locked" : "default"}-${entry.value ? "on" : "off"}`;
};

/** The policy with one key set, or left out when `value` is `undefined`: a key that decides nothing is not written. */
export const withKey = <K extends Exclude<keyof OrganizationPolicy, "schemaVersion">>(
    policy: OrganizationPolicy,
    key: K,
    value: OrganizationPolicy[K] | undefined,
): OrganizationPolicy => {
    const next: OrganizationPolicy = { ...policy };

    if (value === undefined) {
        Reflect.deleteProperty(next, key);
    } else {
        next[key] = value as OrganizationPolicy[K];
    }

    return next;
};

export const withSettingRule = (policy: OrganizationPolicy, key: ManagedSettingKey, rule: SettingRule): OrganizationPolicy => {
    const settings = { ...policy.settings };

    if (rule === "unset") {
        Reflect.deleteProperty(settings, key);
    } else {
        settings[key] = RULES[rule];
    }

    return withKey(policy, "settings", Object.keys(settings).length === 0 ? undefined : settings);
};

const ID_SEPARATOR = /[\n,]/u;

/** The ids a person typed, one per line or separated by commas, each once. */
export const idsFromText = (text: string): string[] => [
    ...new Set(
        text
            .split(ID_SEPARATOR)
            .map((id) => id.trim())
            .filter((id) => id !== ""),
    ),
];

/** An empty list lifts the lock: the parser refuses one, as it would allow nothing. */
export const withAllowed = (policy: OrganizationPolicy, key: "models" | "providers", ids: string[]): OrganizationPolicy =>
    withKey(policy, key, ids.length === 0 ? undefined : { allowed: ids });

export const documentText = (policy: OrganizationPolicy): string => JSON.stringify(policy, null, 2);

/** The check the server makes before it stores a document. */
export const checkDocument = (text: string): PolicyParseResult => parseOrganizationPolicyForSave(text);
