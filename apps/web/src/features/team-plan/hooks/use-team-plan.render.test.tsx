import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useTeamPlan } from "./use-team-plan";

const SETTLED = /^(?:success|error)$/u;

const state = vi.hoisted(() => {
    return { organization: { current: { id: "org-1" } as undefined | { id: string; name?: string } }, rules: { current: undefined as unknown } };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return { authClient: {} };
        },
    };
});
vi.mock("@/features/auth/hooks/organization-management", () => {
    return {
        useActiveOrganization: () => {
            return { data: state.organization.current };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                organization_security: {
                    functions: {
                        getOrganizationSecurity: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        if (state.rules.current === "fail") {
                                            throw new Error("down");
                                        }

                                        return state.rules.current;
                                    },
                                    queryKey: ["security"],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

/** One client for a whole test, as the app has: the cache outlives a component. `settled`: the read for the organization has ended, with an answer or without. */
const setup = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return {
        settled: async (organizationId = "org-1") => await waitFor(() => expect(client.getQueryState(["security", organizationId])?.status).toMatch(SETTLED)),
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    };
};

describe("useTeamPlan", () => {
    beforeEach(() => {
        state.organization.current = { id: "org-1" };
    });

    it("counts as Team until the answer is known, so nothing is hidden on a guess", () => {
        state.rules.current = { canEdit: true, isTeamPlan: false, organizationId: "org-1" };
        const { wrapper } = setup();
        const { result } = renderHook(() => useTeamPlan(), { wrapper });

        expect(result.current.isTeamPlan).toBe(true);
    });

    it("counts as Team after a failed read", async () => {
        state.rules.current = "fail";
        const { settled, wrapper } = setup();
        const { result } = renderHook(() => useTeamPlan(), { wrapper });

        await settled();

        expect(result.current).toMatchObject({ hadTeam: false, isKnown: false, isOwner: false, isTeamPlan: true });
    });

    it("reads an ended organization for its owner", async () => {
        state.rules.current = { canEdit: true, hadTeam: true, isTeamPlan: false, organizationId: "org-1", teamEndedAt: 1000 };
        const { wrapper } = setup();
        const { result } = renderHook(() => useTeamPlan(), { wrapper });

        await waitFor(() => expect(result.current.isTeamPlan).toBe(false));
        expect(result.current).toMatchObject({ hadTeam: true, isKnown: true, isOwner: true, teamEndedAt: 1000 });
    });

    it("ignores an answer about another organization", async () => {
        state.rules.current = { canEdit: true, isTeamPlan: false, organizationId: "org-2" };
        const { settled, wrapper } = setup();
        const { result } = renderHook(() => useTeamPlan(), { wrapper });

        await settled();

        expect(result.current.isTeamPlan).toBe(true);
    });

    it("treats an answer without the field as Team: a read from before the field, or a limit that is off", async () => {
        state.rules.current = { canEdit: false, organizationId: "org-1" };
        const { settled, wrapper } = setup();
        const { result } = renderHook(() => useTeamPlan(), { wrapper });

        await settled();

        expect(result.current.isTeamPlan).toBe(true);
    });

    it("reads again after a switch of organization, and never shows the earlier one's answer for the new one", async () => {
        state.rules.current = { canEdit: true, isTeamPlan: true, organizationId: "org-1" };
        const { rerender, result } = renderHook(() => useTeamPlan(), { wrapper: setup().wrapper });

        await waitFor(() => expect(result.current.isKnown).toBe(true));

        state.organization.current = { id: "org-2", name: "Beta" };
        state.rules.current = { canEdit: true, isTeamPlan: false, organizationId: "org-2" };
        rerender();

        await waitFor(() => expect(result.current).toMatchObject({ isTeamPlan: false, organizationId: "org-2", organizationName: "Beta" }));
    });

    it("asks again on every mount, so a return from the checkout shows the new plan", async () => {
        const { wrapper } = setup();

        state.rules.current = { canEdit: true, isTeamPlan: false, organizationId: "org-1" };
        const { result, unmount } = renderHook(() => useTeamPlan(), { wrapper });

        await waitFor(() => expect(result.current.isTeamPlan).toBe(false));
        unmount();
        state.rules.current = { canEdit: true, isTeamPlan: true, organizationId: "org-1" };

        const { result: back } = renderHook(() => useTeamPlan(), { wrapper });

        await waitFor(() => expect(back.current.isTeamPlan).toBe(true));
    });
});
