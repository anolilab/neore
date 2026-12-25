"use client";

/**
 * Publishes the Better Auth session's identity for PostHog (`setAnalyticsIdentity`): who is signed in and their
 * active organization. `posthog-client.ts` applies it, `identify`, `group("organization", …)` and `reset()` on
 * sign-out, both when PostHog starts (before anything queued is sent) and on every later change.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { setAnalyticsIdentity, setIdentityExpected } from "@/lib/analytics/posthog-client";
import type { OrganizationTelemetry } from "@/lib/analytics/telemetry-policy";
import { useCRPC } from "@/lib/lunora/crpc";

/** The policy is a `.global()` row written from other shards, so it is read again now and then and on focus, never subscribed to. */
const TELEMETRY_REFRESH_MS = 5 * 60_000;

/**
 * What the member's active organization says about telemetry; `undefined` with no organization. It is `pending`, which sends nothing,
 * until the first answer and while none could be read. An answer for another organization (another tab switched) is none.
 */
const useOrganizationTelemetry = (userId: string | undefined, organizationId: string | undefined): OrganizationTelemetry | undefined => {
    const crpc = useCRPC();
    const options = crpc.auth.organization_policy.getTelemetryPolicy.queryOptions({});
    const { data, isError } = useQuery({
        ...options,
        enabled: organizationId !== undefined,
        queryKey: [...options.queryKey, userId, organizationId],
        refetchInterval: TELEMETRY_REFRESH_MS,
        refetchOnWindowFocus: "always",
        staleTime: 0,
    });

    if (organizationId === undefined) {
        return undefined;
    }

    // `isError` also after an earlier answer: the policy may have changed since.
    if (isError || data === undefined || data.organizationId !== organizationId) {
        return "pending";
    }

    return data.off ? "off" : "on";
};

const usePostHogIdentity = (): void => {
    // The identity is expected while this publisher is mounted. A crash that unmounts it (the router's error component in
    // place of the root) lets PostHog start without one, instead of holding every capture for the rest of the page.
    useEffect(() => {
        setIdentityExpected(true);

        return () => {
            setIdentityExpected(false);
        };
    }, []);

    const { data: sessionData, isPending: isSessionPending } = useAuthSession();
    const user = sessionData?.user;
    const isSignedIn = Boolean(user && !user.isAnonymous);

    // Without a session this read is skipped and stays pending; only a signed-in user's organization is read at all, so
    // a cached one never follows a sign-out onto the anonymous client.
    const { data: orgData, error: orgError, isPending: isOrgPending } = useAuthActiveOrganization();

    const userId = isSignedIn ? user?.id : undefined;
    const email = user?.email;
    const name = user?.name;
    // The user is published as soon as the session knows them; the organization follows when it answers.
    const isOrganizationPending = userId !== undefined && isOrgPending;
    const orgId = userId === undefined || isOrganizationPending ? undefined : orgData?.id;
    const orgName = orgData?.name;
    const policyTelemetry = useOrganizationTelemetry(userId, orgId);
    // An organization that could not be read may be one that turned telemetry off.
    const telemetry = userId !== undefined && orgId === undefined && orgError ? "pending" : policyTelemetry;

    useEffect(() => {
        if (isSessionPending) {
            return;
        }

        setAnalyticsIdentity({
            isOrganizationPending,
            organization: orgId ? { id: orgId, name: orgName } : undefined,
            telemetry,
            user: userId ? { email, id: userId, name } : undefined,
        });
    }, [isSessionPending, isOrganizationPending, userId, email, name, orgId, orgName, telemetry]);
};

export default usePostHogIdentity;
