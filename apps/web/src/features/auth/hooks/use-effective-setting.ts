"use client";

import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC } from "@/lib/lunora/crpc";

type OrganizationPolicy = ReturnOf<typeof api.auth.organization_policy.getOrganizationPolicy>;

/** The policy is a `.global()` row written from other shards: it is read again each minute and on focus, never subscribed to. */
const POLICY_REFRESH_MS = 60_000;

const entryOf = (policy: OrganizationPolicy | null | undefined, key: string) => policy?.policy?.settings?.[key];

/** The refresh each organization lookup is running now, so every mounted switch that finds its answer stale joins one read. */
const refreshes = new WeakMap<object, Promise<void>>();

/**
 * Asks the organization lookup to refresh, once at a time per lookup: better-auth's `refetch` starts a request on every call and
 * takes no option to join one that is running, so the join is made here.
 */
const refreshOnce = async (refetch: () => Promise<void>): Promise<void> => {
    const running = refreshes.get(refetch);

    if (running) {
        return await running;
    }

    const started = Promise.resolve(refetch())
        .catch(() => undefined)
        .finally(() => {
            refreshes.delete(refetch);
        });

    refreshes.set(refetch, started);

    return await started;
};

/**
 * The value a run of the active organization reads for a setting the organization manages (`effectiveSetting` in the
 * backend): the locked value when the policy locks it, else the person's own, else the policy's default. `stored` is
 * the person's own value (`undefined`: never chosen). Callers keep their own meaning for an `undefined` result.
 */
export const effectiveSettingOf = (policy: OrganizationPolicy | null | undefined, key: string, stored: boolean | undefined): boolean | undefined => {
    const entry = entryOf(policy, key);

    if (entry === undefined) {
        return stored;
    }

    return entry.locked ? entry.value : (stored ?? entry.value);
};

/** Whether the policy locks `key`: the person cannot change it. */
export const isSettingLocked = (policy: OrganizationPolicy | null | undefined, key: string): boolean => entryOf(policy, key)?.locked === true;

/**
 * What a settings switch shows for a managed setting: the value a run reads (`value`), whether the organization locks it
 * (`locked`) and a sentence for a switch that cannot be changed or whose value is unknown (`note`). The policy is the active
 * organization's, keyed by it, so a switch of organizations never shows the other's. With no organization, the stored value
 * stands. A policy that cannot be read is not guessed at: the switch is `unavailable` and says so.
 */
export const useEffectiveSetting = () => {
    const crpc = useCRPC();
    const { t } = useLingui();
    const { data: session } = useAuthSession();
    const { data: organization, error: organizationError, isPending: organizationPending, refetch: refetchOrganization } = useAuthActiveOrganization();
    const userId = session?.user?.id ?? null;
    const organizationId = organization?.id ?? null;
    // Only a signed-in member has a workspace to look up: a signed-out or anonymous visitor is in personal space at once.
    const memberLookup = userId !== null && session?.user?.isAnonymous !== true;
    // No workspace answer yet, or none that could be read: the personal fallback is for a lookup that confirmed no active workspace.
    const organizationUnknown = memberLookup && organizationId === null && (organizationPending === true || organizationError != null);
    const options = crpc.auth.organization_policy.getOrganizationPolicy.queryOptions({});
    const {
        data: answer,
        dataUpdatedAt,
        isError,
        isPending,
    } = useQuery({
        ...options,
        enabled: organizationId !== null,
        queryKey: [...options.queryKey, userId, organizationId],
        refetchInterval: POLICY_REFRESH_MS,
        refetchOnWindowFocus: "always",
        staleTime: 0,
    });
    // The server answers for the session's active organization, which another tab may have switched since this one asked: an answer
    // that names another space than the one asked for (another organization, or the personal space) is not this one's, whether it
    // holds a policy or none, so it is no answer yet and is never applied.
    const answeredForAnother = answer != null && answer.organizationId !== organizationId;
    const policy = answeredForAnother ? undefined : answer;

    // The lookup this page keyed the answer by is stale: it is asked to refresh, again with each answer that still disagrees with it,
    // so a switch does not stay read-only until something else happens to refresh the lookup.
    useEffect(() => {
        if (answeredForAnother && refetchOrganization) {
            void refreshOnce(refetchOrganization);
        }
    }, [answeredForAnother, dataUpdatedAt, refetchOrganization]);

    // A stored policy that no longer parses is answered as `unreadable`: not "no policy", so the switches stay as a failed read leaves them.
    const unavailable = (organizationId !== null && (isError || policy?.unreadable === true)) || (organizationUnknown && organizationPending !== true);
    // The first answer has not arrived: a lock may be there, so nothing is offered for edit yet.
    const pending = (organizationId !== null && (isPending || answeredForAnother) && !isError) || (organizationUnknown && organizationPending === true);

    return {
        locked: (key: string): boolean => isSettingLocked(policy, key),
        /** Whether the switch for `key` cannot be changed: locked, its policy unknown, or not yet read. */
        readOnly: (key: string): boolean => unavailable || pending || isSettingLocked(policy, key),
        note: (key: string): string | undefined => {
            if (unavailable) {
                return t`Your organization's policy could not be read, so this setting may not apply.`;
            }

            return isSettingLocked(policy, key) ? t`Managed by your organization.` : undefined;
        },
        pending,
        unavailable,
        value: (key: string, stored: boolean | undefined): boolean | undefined => effectiveSettingOf(policy, key, stored),
    };
};
