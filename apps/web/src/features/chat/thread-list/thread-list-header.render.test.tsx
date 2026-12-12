// @vitest-environment jsdom

/** The header holds the organization and team switchers and the Mine / Shared switch; everything else moved to the dock. */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => {
    return { activeOrganization: undefined as { id: string } | undefined, organizations: [] as { id: string }[] };
});
const sharedView = vi.hoisted(() => {
    return { canShow: false, isShared: false, setShared: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/features/chat/shared/use-shared-threads", () => {
    return { useSharedView: () => sharedView };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: session.activeOrganization };
        },
        useAuthOrganizationList: () => {
            return { data: session.organizations };
        },
    };
});

vi.mock("@/features/auth/components/organization/organization-switcher", () => {
    return { default: () => <button type="button">Organization switcher</button> };
});

vi.mock("@/features/auth/components/team/team-switcher", () => {
    return { default: () => <button type="button">Team switcher</button> };
});

const { useThreadListUIStore } = await import("./stores/thread-list-ui-store");
const { default: ThreadListHeader } = await import("./thread-list-header");

describe("ThreadListHeader", () => {
    it("renders nothing for someone with no organization and no shared chat", () => {
        session.activeOrganization = undefined;
        session.organizations = [];
        sharedView.canShow = false;
        const { container } = render(<ThreadListHeader />);

        // eslint-disable-next-line testing-library/no-node-access -- an empty header must leave no markup behind
        expect(container.firstChild).toBeNull();
    });

    it("shows the team switcher inside an organization, and the organization switcher once there are several", () => {
        session.activeOrganization = { id: "o1" };
        session.organizations = [{ id: "o1" }];
        const { unmount } = render(<ThreadListHeader />);

        expect(screen.getByRole("button", { name: "Team switcher" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Organization switcher" })).toBeNull();
        unmount();

        session.organizations = [{ id: "o1" }, { id: "o2" }];
        render(<ThreadListHeader />);

        expect(screen.getByRole("button", { name: "Organization switcher" })).toBeTruthy();
    });

    it("offers Mine / Shared when the person has a grant but no organization, and a click on Shared saves the choice", () => {
        session.activeOrganization = undefined;
        session.organizations = [];
        sharedView.canShow = true;
        render(<ThreadListHeader />);

        expect(screen.getByRole("button", { name: "Mine" }).getAttribute("aria-pressed")).toBe("true");
        expect(screen.getByRole("button", { name: "Shared" }).getAttribute("aria-pressed")).toBe("false");
        fireEvent.click(screen.getByRole("button", { name: "Shared" }));

        expect(sharedView.setShared).toHaveBeenCalledWith(true);
    });

    it("makes both sides at least 44 px tall for a touch screen, and keeps the compact height for a mouse", () => {
        session.activeOrganization = undefined;
        session.organizations = [];
        sharedView.canShow = true;
        render(<ThreadListHeader />);

        for (const name of ["Mine", "Shared"]) {
            expect(screen.getByRole("button", { name }).className).toContain("any-pointer-coarse:min-h-11");
        }
    });

    it("leaves selection mode when the side changes, so no hidden row stays selected for a bulk action", () => {
        session.activeOrganization = undefined;
        session.organizations = [];
        sharedView.canShow = true;
        useThreadListUIStore.getState().enterSelectionMode();
        render(<ThreadListHeader />);

        fireEvent.click(screen.getByRole("button", { name: "Shared" }));

        expect(useThreadListUIStore.getState().isSelectionMode).toBe(false);
    });

    it("holds none of the thread controls the dock owns", () => {
        session.activeOrganization = { id: "o1" };
        session.organizations = [{ id: "o1" }];
        render(<ThreadListHeader />);

        for (const name of ["Search threads", "Add project", "New Thread", "Search filters"]) {
            expect(screen.queryByRole("button", { name })).toBeNull();
        }
    });
});
