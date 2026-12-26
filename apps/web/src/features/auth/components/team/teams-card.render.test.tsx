import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import TeamsCard from "./teams-card";

const state = vi.hoisted(() => {
    return { plan: { current: {} as Record<string, unknown> } };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/ui/hooks/use-hydrated", () => {
    return { default: () => true };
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
            return { data: { id: "org-1" } };
        },
    };
});
vi.mock("./create-team-dialog", () => {
    return { default: () => null };
});
vi.mock("./team-cell", () => {
    return { default: ({ team }: { team: { name: string } }) => <p>{team.name}</p> };
});
vi.mock("@/features/billing/hooks/use-checkout", () => {
    return {
        default: () => {
            return { isPending: false, startCheckout: vi.fn() };
        },
    };
});
vi.mock("@/features/team-plan/hooks/use-team-plan", () => {
    return { useTeamPlan: () => state.plan.current };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    team: {
                        listTeams: {
                            queryOptions: () => {
                                return { queryFn: async () => [{ id: "t1", name: "Design" }], queryKey: ["teams"] };
                            },
                        },
                    },
                },
            };
        },
    };
});

const renderCard = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <TeamsCard />
        </QueryClientProvider>,
    );

describe("TeamsCard", () => {
    beforeEach(() => {
        state.plan.current = { hadTeam: false, isKnown: true, isOwner: true, isTeamPlan: true, organizationId: "org-1", teamEndedAt: null };
    });

    it("keeps the button that makes a team on Team, or where the limit is off", async () => {
        renderCard();

        expect(await screen.findByRole("button", { name: "Create Team" })).toBeDefined();
        expect(screen.queryByText("Work with others")).toBeNull();
    });

    it("makes way for the line without Team, and keeps the teams that exist listed", async () => {
        state.plan.current = { ...state.plan.current, isTeamPlan: false };
        renderCard();

        expect(await screen.findByText("Design")).toBeDefined();
        expect(screen.queryByRole("button", { name: "Create Team" })).toBeNull();
        expect(screen.getByText("Work with others")).toBeDefined();
        expect(screen.getByRole("button", { name: "Get Team" })).toBeDefined();
    });
});
