import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamPlanState } from "../hooks/use-team-plan";
import TeamEndedNotice from "./team-ended-notice";
import TeamLine from "./team-line";

const KEEPS_ACCESS = /Everyone keeps access and your security rules keep working/u;

const state = vi.hoisted(() => {
    return { checkoutPending: false, plan: { current: {} as Record<string, unknown> }, startCheckout: vi.fn() };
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
vi.mock("@/features/billing/hooks/use-checkout", () => {
    return {
        default: () => {
            return { isPending: state.checkoutPending, startCheckout: state.startCheckout };
        },
    };
});
vi.mock("../hooks/use-team-plan", () => {
    return { useTeamPlan: () => state.plan.current };
});

const plan = (overrides: Partial<TeamPlanState>) => {
    state.plan.current = { hadTeam: false, isKnown: true, isOwner: false, isTeamPlan: false, organizationId: "org-1", teamEndedAt: null, ...overrides };
};

describe("TeamLine", () => {
    beforeEach(() => {
        state.checkoutPending = false;
        state.startCheckout.mockReset();
    });

    it("gives an owner one button that starts the Team checkout for the organization shown, monthly", async () => {
        plan({ isOwner: true });
        render(<TeamLine actionLabel="Get Team" description="Invite people." title="Work with others" />);

        await userEvent.setup().click(screen.getByRole("button", { name: "Get Team" }));

        expect(state.startCheckout).toHaveBeenCalledExactlyOnceWith("team");
        expect(screen.queryByText("Ask an owner of the organization to get Team.")).toBeNull();
    });

    it("tells somebody who cannot buy it to ask an owner, with no button", () => {
        plan({ isOwner: false });
        render(<TeamLine actionLabel="Get Team" description="Invite people." title="Work with others" />);

        expect(screen.queryByRole("button")).toBeNull();
        expect(screen.getByText("Ask an owner of the organization to get Team.")).toBeDefined();
    });

    it("is a named group, not an alert", () => {
        plan({ isOwner: true });
        render(<TeamLine actionLabel="Get Team" description="Invite people." title="Work with others" />);

        expect(screen.getByRole("group", { name: "Work with others" })).toBeDefined();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("holds the button while the checkout starts", () => {
        plan({ isOwner: true });
        state.checkoutPending = true;
        render(<TeamLine actionLabel="Get Team" description="Invite people." title="Work with others" />);

        expect((screen.getByRole("button", { name: "Get Team" }) as HTMLButtonElement).disabled).toBe(true);
    });
});

describe("TeamEndedNotice", () => {
    it("tells an owner when Team ended, and offers it again", () => {
        plan({ hadTeam: true, isOwner: true, teamEndedAt: Date.UTC(2026, 0, 12) });
        render(<TeamEndedNotice />);

        expect(screen.getByText("Team ended on date:2026-01-12")).toBeDefined();
        expect(screen.getByText(KEEPS_ACCESS)).toBeDefined();
        expect(screen.getByRole("button", { name: "Get Team again" })).toBeDefined();
    });

    it("says that Team has ended when the date is not stored", () => {
        plan({ hadTeam: true, isOwner: true, teamEndedAt: null });
        render(<TeamEndedNotice />);

        expect(screen.getByText("Team has ended")).toBeDefined();
    });

    it.each([
        ["an ended member", { hadTeam: true, isOwner: false }],
        ["an organization that never had Team", { hadTeam: false, isOwner: true }],
        ["Team now, or the limit off or not for sale", { hadTeam: true, isOwner: true, isTeamPlan: true }],
    ])("shows nothing for %s", (_name, overrides) => {
        plan(overrides);
        const { container } = render(<TeamEndedNotice />);

        expect(container.textContent).toBe("");
    });
});
