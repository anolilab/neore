import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import OrganizationMembersCard from "./organization-members-card";

const TEAM_ENDED = /Team ended/u;

const state = vi.hoisted(() => {
    return { canInvite: true, plan: { current: {} as Record<string, unknown> } };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { date: (date: Date) => `date:${date.toISOString().slice(0, 10)}` },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@/components/settings/settings-link", () => {
    return { useOpenSettings: () => vi.fn() };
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
            return {
                data: { id: "org-1", members: [{ createdAt: "2026-01-01", id: "m1", user: { name: "Ada Lovelace" } }] },
                isFetching: false,
                isSuccess: true,
            };
        },
        useHasPermission: (_client: unknown, { permissions }: { permissions: Record<string, string[]> }) => {
            return { data: { success: "invitation" in permissions ? state.canInvite : true }, isPending: false };
        },
    };
});
vi.mock("./invite-member-dialog", () => {
    return { default: () => null };
});
vi.mock("./member-cell", () => {
    return { default: ({ member }: { member: { user: { name: string } } }) => <p>{member.user.name}</p> };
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

const plan = (overrides: Record<string, unknown>) => {
    state.plan.current = { hadTeam: false, isKnown: true, isOwner: false, isTeamPlan: true, organizationId: "org-1", teamEndedAt: null, ...overrides };
};

describe("OrganizationMembersCard", () => {
    beforeEach(() => {
        state.canInvite = true;
        plan({});
    });

    it("keeps the invitation button, and no line, on Team", () => {
        plan({ isOwner: true });
        render(<OrganizationMembersCard />);

        expect(screen.getByRole("button", { name: "Send Invitation" })).toBeDefined();
        expect(screen.queryByText("Work with others")).toBeNull();
        expect(screen.getByText("Ada Lovelace")).toBeDefined();
    });

    it("looks as it does on Team when the limit is off or Team is not for sale: the answer says it is Team", () => {
        plan({ isOwner: false, isTeamPlan: true });
        render(<OrganizationMembersCard />);

        expect(screen.getByRole("button", { name: "Send Invitation" })).toBeDefined();
        expect(screen.queryByText("Work with others")).toBeNull();
        expect(screen.queryByText("Team has ended")).toBeNull();
    });

    it("gives a free owner the line and its button in place of the invitation button, with the members still listed", () => {
        plan({ isOwner: true, isTeamPlan: false });
        render(<OrganizationMembersCard />);

        expect(screen.queryByRole("button", { name: "Send Invitation" })).toBeNull();
        expect(screen.getByText("Work with others")).toBeDefined();
        expect(screen.getByRole("button", { name: "Get Team" })).toBeDefined();
        expect(screen.getByText("Ada Lovelace")).toBeDefined();
    });

    it("tells a free admin who may invite to ask an owner, with no button", () => {
        plan({ isOwner: false, isTeamPlan: false });
        render(<OrganizationMembersCard />);

        expect(screen.getByText("Work with others")).toBeDefined();
        expect(screen.getByText("Ask an owner of the organization to get Team.")).toBeDefined();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("shows a free member, who may not invite, neither the button nor the line", () => {
        state.canInvite = false;
        plan({ isOwner: false, isTeamPlan: false });
        render(<OrganizationMembersCard />);

        expect(screen.queryByText("Work with others")).toBeNull();
        expect(screen.queryByRole("button")).toBeNull();
        expect(screen.getByText("Ada Lovelace")).toBeDefined();
    });

    it("gives an owner whose Team has ended the notice at the top, and not a second line", () => {
        plan({ hadTeam: true, isOwner: true, isTeamPlan: false, teamEndedAt: Date.UTC(2026, 0, 12) });
        render(<OrganizationMembersCard />);

        expect(screen.getByText("Team ended on date:2026-01-12")).toBeDefined();
        expect(screen.getByRole("button", { name: "Get Team again" })).toBeDefined();
        expect(screen.queryByText("Work with others")).toBeNull();
        expect(screen.queryByRole("button", { name: "Send Invitation" })).toBeNull();
        expect(screen.getByText("Ada Lovelace")).toBeDefined();
    });

    it("gives an admin of an ended organization the line to ask an owner, and no notice", () => {
        plan({ hadTeam: false, isOwner: false, isTeamPlan: false });
        render(<OrganizationMembersCard />);

        expect(screen.queryByText(TEAM_ENDED)).toBeNull();
        expect(screen.getByText("Ask an owner of the organization to get Team.")).toBeDefined();
    });
});
