/**
 * The organization policy document: what an organization's owner may lock or
 * cap for every member.
 *
 * The parser and its types are pure and live in `@neore/ai/organization-policy`, so the web editor and the `neore`
 * CLI read the same one. This file re-exports them (every backend import stays here) and holds what only a run needs:
 * the policy state of a caller and what it says about a setting, a cap or a lock.
 */
import { isManagedSetting, parseOrganizationPolicy } from "@neore/ai/organization-policy";
import type { ManagedSettingKey, OrganizationPolicy, PermissionCap } from "@neore/ai/organization-policy";

import { compareStrings } from "../../lib/collections";

export type {
    ArchivedRetentionDays,
    ManagedSettingKey,
    MaxThreadMode,
    OrganizationPolicy,
    PermissionCap,
    PolicyParseResult,
    SettingPolicy,
} from "@neore/ai/organization-policy";
export {
    isManagedSetting,
    MANAGED_SETTINGS,
    MAX_ALLOWED_MODELS,
    MAX_ALLOWED_PROVIDERS,
    MAX_POLICY_CHARS,
    MAX_THREAD_MODES,
    parseOrganizationPolicy,
    parseOrganizationPolicyForSave,
    PERMISSION_CAPS,
    POLICY_SCHEMA_VERSION,
    policyProviderIds,
    serializeOrganizationPolicy,
} from "@neore/ai/organization-policy";

/**
 * What the organization policy says for one caller: no policy row, a parsed
 * policy, or a stored document that no longer parses. The three are decided
 * apart because they fail in different directions: a write fails closed, and a
 * run's read (`auth/lib/run-settings.ts`) fails closed only for the locks it can still read (plans/org-policy.md, decision 2).
 */
export type PolicyState = { kind: "none" } | { kind: "policy"; policy: OrganizationPolicy } | { kind: "unreadable" };

export const NO_POLICY: PolicyState = { kind: "none" };

/** The state for a stored document, or for no row at all (`null` / `undefined`). */
export const readPolicyState = (document: string | null | undefined): PolicyState => {
    if (document === null || document === undefined) {
        return NO_POLICY;
    }

    const parsed = parseOrganizationPolicy(document);

    return parsed.ok ? { kind: "policy", policy: parsed.policy } : { kind: "unreadable" };
};

/**
 * The managed settings a patch would write that the policy locks. `undefined`
 * means "leave unchanged" (`withoutUndefined`), so it writes nothing; a key that
 * is not managed is never refused, so a corrupt policy cannot block a timezone
 * save. When the policy cannot be read, every managed key in the patch is
 * refused: the write fails closed.
 */
export const lockedKeysInPatch = (fields: Readonly<Record<string, unknown>>, state: PolicyState): ManagedSettingKey[] => {
    if (state.kind === "none") {
        return [];
    }

    return Object.keys(fields)
        .filter((key): key is ManagedSettingKey => fields[key] !== undefined && isManagedSetting(key))
        .filter((key) => state.kind === "unreadable" || state.policy.settings?.[key]?.locked === true)
        .toSorted(compareStrings);
};

/**
 * The value a read should see: the locked value when the policy locks the key;
 * otherwise the user's own value, falling back to the policy's default when the
 * user never chose one. A policy that cannot be read keeps the user's value here: a run's read goes through `runSetting`,
 * which fails a lock it can still read closed. Callers keep their own meaning for `undefined` (`?? false`, `!== false`).
 */
export const effectiveSetting = (key: ManagedSettingKey, userValue: boolean | undefined, state: PolicyState): boolean | undefined => {
    if (state.kind !== "policy") {
        return userValue;
    }

    const entry = state.policy.settings?.[key];

    if (entry === undefined) {
        return userValue;
    }

    return entry.locked ? entry.value : (userValue ?? entry.value);
};

/**
 * The broadest tool mode an organization's runs may use (`org-policy.md` §6a). No row, or a policy that sets no
 * `permissionCap`, allows `auto`. A stored document that no longer parses allows only `ask`: a policy that cannot be
 * read must not lift the cap, and `ask` keeps the run usable with a person approving each tool.
 */
export const permissionCapOf = (state: PolicyState): PermissionCap => {
    if (state.kind === "unreadable") {
        return "ask";
    }

    return state.kind === "policy" ? (state.policy.permissionCap ?? "auto") : "auto";
};

/** The owner-facing reason a run of an organization's trigger, task or worker is refused after its owner left that organization. */
export const LEFT_ORGANIZATION_MESSAGE =
    "You are no longer a member of the organization this was created in, so it has been stopped. Create it again in your personal space to keep it running.";
