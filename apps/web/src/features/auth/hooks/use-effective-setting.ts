"use client";

import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { useQuery } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

type OrganizationPolicy = ReturnOf<typeof api.auth.organization_policy.getOrganizationPolicy>;

/**
 * The value a run of the active organization reads for a setting the organization manages (`effectiveSetting` in the
 * backend): the locked value when the policy locks it, else the person's own, else the policy's default. `stored` is
 * the person's own value (`undefined`: never chosen). Callers keep their own meaning for an `undefined` result.
 */
export const effectiveSettingOf = (policy: OrganizationPolicy | null | undefined, key: string, stored: boolean | undefined): boolean | undefined => {
    const entry = policy?.policy.settings?.[key];

    if (entry === undefined) {
        return stored;
    }

    return entry.locked ? entry.value : (stored ?? entry.value);
};

/**
 * `effective(key, stored)`: what a run reads for the setting, so a switch shows what will happen and not only what the
 * person stored. The policy is the active organization's; with none, or while it loads, the stored value stands.
 */
export const useEffectiveSetting = () => {
    const crpc = useCRPC();
    const { data: policy } = useQuery(crpc.auth.organization_policy.getOrganizationPolicy.queryOptions({}));

    return (key: string, stored: boolean | undefined): boolean | undefined => effectiveSettingOf(policy, key, stored);
};
