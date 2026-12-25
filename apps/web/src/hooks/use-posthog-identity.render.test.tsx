/**
 * `usePostHogIdentity` publishes a signed-in user as soon as the session knows them, with their organization once it
 * answers, and never an organization without a signed-in user (a cached one after sign-out, a guest's).
 */
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import usePostHogIdentity from "./use-posthog-identity";

const auth = vi.hoisted(() => {
    return {
        organization: { data: undefined as unknown, error: undefined as unknown, isPending: true },
        session: { data: undefined as unknown, isPending: true },
    };
});

/** The policy query's answer, and whether it was asked. */
const policy = vi.hoisted(() => {
    return { answer: undefined as { off: boolean; organizationId: string | null } | undefined, isError: false };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useQuery: ({ enabled }: { enabled: boolean }) => {
            return { data: enabled ? policy.answer : undefined, isError: enabled && policy.isError };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    organization_policy: {
                        getTelemetryPolicy: {
                            queryOptions: () => {
                                return { queryKey: ["getTelemetryPolicy"] };
                            },
                        },
                    },
                },
            };
        },
    };
});

const setAnalyticsIdentity = vi.hoisted(() => vi.fn());
const setIdentityExpected = vi.hoisted(() => vi.fn());

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return { hooks: { useActiveOrganization: () => auth.organization, useSession: () => auth.session } };
        },
    };
});

vi.mock("@/lib/analytics/posthog-client", () => {
    return { setAnalyticsIdentity, setIdentityExpected };
});

const ACME = { id: "org-1", name: "Acme" };

describe("usePostHogIdentity", () => {
    beforeEach(() => {
        setAnalyticsIdentity.mockClear();
        policy.answer = undefined;
        policy.isError = false;
    });

    it("expects an identity while mounted, and lets PostHog start without one once unmounted (a crash in the root)", () => {
        auth.session = { data: undefined, isPending: true };
        auth.organization = { data: undefined, error: undefined, isPending: true };
        setIdentityExpected.mockClear();

        const view = renderHook(() => usePostHogIdentity());

        expect(setIdentityExpected).toHaveBeenLastCalledWith(true);

        view.unmount();

        expect(setIdentityExpected).toHaveBeenLastCalledWith(false);
    });

    it("publishes nothing while the session is pending", () => {
        auth.session = { data: undefined, isPending: true };
        auth.organization = { data: undefined, error: undefined, isPending: true };
        renderHook(() => usePostHogIdentity());

        expect(setAnalyticsIdentity).not.toHaveBeenCalled();
    });

    it("publishes the signed-in user at once, marked organization pending, then the organization when it answers", () => {
        auth.session = { data: { user: { email: "b@example.com", id: "user-2", isAnonymous: false, name: "B" } }, isPending: false };
        auth.organization = { data: undefined, error: undefined, isPending: true };

        const view = renderHook(() => usePostHogIdentity());

        expect(setAnalyticsIdentity).toHaveBeenLastCalledWith({
            isOrganizationPending: true,
            organization: undefined,
            user: { email: "b@example.com", id: "user-2", name: "B" },
        });

        auth.organization = { data: ACME, error: undefined, isPending: false };
        view.rerender();

        expect(setAnalyticsIdentity).toHaveBeenLastCalledWith({
            isOrganizationPending: false,
            organization: ACME,
            telemetry: "pending",
            user: { email: "b@example.com", id: "user-2", name: "B" },
        });
    });

    it.each([
        ["off, as its policy says", { off: true, organizationId: ACME.id }, "off"],
        ["on, when its policy does not turn it off", { off: false, organizationId: ACME.id }, "on"],
        ["pending, when the answer is another organization's", { off: false, organizationId: "org-2" }, "pending"],
        ["pending, when no answer came", undefined, "pending"],
    ])("publishes the organization's telemetry as %s", (_name, answer, telemetry) => {
        auth.session = { data: { user: { id: "user-2", isAnonymous: false } }, isPending: false };
        auth.organization = { data: ACME, error: undefined, isPending: false };
        policy.answer = answer;
        renderHook(() => usePostHogIdentity());

        expect(setAnalyticsIdentity).toHaveBeenLastCalledWith(expect.objectContaining({ telemetry }));
    });

    it("publishes telemetry as pending when a later read of the policy fails", () => {
        auth.session = { data: { user: { id: "user-2", isAnonymous: false } }, isPending: false };
        auth.organization = { data: ACME, error: undefined, isPending: false };
        policy.answer = { off: false, organizationId: ACME.id };
        policy.isError = true;
        renderHook(() => usePostHogIdentity());

        expect(setAnalyticsIdentity).toHaveBeenLastCalledWith(expect.objectContaining({ telemetry: "pending" }));
    });

    it("publishes telemetry as pending when the organization could not be read", () => {
        auth.session = { data: { user: { id: "user-2", isAnonymous: false } }, isPending: false };
        auth.organization = { data: undefined, error: new Error("offline"), isPending: false };
        renderHook(() => usePostHogIdentity());

        expect(setAnalyticsIdentity).toHaveBeenLastCalledWith(expect.objectContaining({ telemetry: "pending" }));
    });

    it.each([
        ["signed out", null],
        ["a guest", { user: { id: "guest-1", isAnonymous: true } }],
    ])("publishes no organization when %s, even one still cached", (_name, data) => {
        auth.session = { data, isPending: false };
        auth.organization = { data: ACME, error: undefined, isPending: false };
        renderHook(() => usePostHogIdentity());

        expect(setAnalyticsIdentity).toHaveBeenLastCalledWith({ isOrganizationPending: false, organization: undefined, user: undefined });
    });
});
