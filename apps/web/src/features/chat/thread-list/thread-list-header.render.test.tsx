// @vitest-environment jsdom

/**
 * The header holds the organization and team switchers and the Mine / Shared switch; the thread controls are the dock's. A phone's
 * sheet has no top bar, so its header also carries the one search field and New Thread.
 */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => {
    return { activeOrganization: undefined as { id: string } | undefined, organizations: [] as { id: string }[] };
});
const sharedView = vi.hoisted(() => {
    return { canShow: false, isShared: false, setShared: vi.fn() };
});
const viewport = vi.hoisted(() => {
    return { isMobile: false };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => vi.fn() };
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

vi.mock("@/lib/lunora/crpc", () => {
    return { useCRPCClient: () => {} };
});

// Whose past searches the sheet's field offers: nobody's here (`search-bar.render.test.tsx` covers them).
vi.mock("./hooks/use-thread-list-cache", () => {
    return { useCacheUserId: () => undefined };
});

vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => false };
});

const { useThreadListUIStore } = await import("./stores/thread-list-ui-store");
const { default: ThreadListHeader } = await import("./thread-list-header");

describe("ThreadListHeader", () => {
    beforeEach(() => {
        viewport.isMobile = false;
        vi.stubGlobal("matchMedia", (query: string) => {
            return {
                addEventListener: vi.fn(),
                addListener: vi.fn(),
                matches: viewport.isMobile,
                media: query,
                removeEventListener: vi.fn(),
                removeListener: vi.fn(),
            };
        });
        vi.stubGlobal(
            "ResizeObserver",
            class {
                disconnect = vi.fn();

                observe = vi.fn();

                unobserve = vi.fn();
            },
        );
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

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

    it("carries the search field, at 16px, and New Thread on a phone, bound to the thread list's own query", () => {
        viewport.isMobile = true;
        session.activeOrganization = undefined;
        session.organizations = [];
        sharedView.canShow = false;
        render(<ThreadListHeader />);

        const field = screen.getByRole("combobox", { name: "Search thread titles and summaries" });

        expect(screen.getAllByRole("combobox")).toHaveLength(1);
        expect(field.className).toContain("text-base");
        expect(screen.getByRole("button", { name: "New Thread" })).toBeTruthy();

        fireEvent.change(field, { target: { value: "budget" } });

        expect(useThreadListUIStore.getState().searchQuery).toBe("budget");
    });

    it("has no search field on a computer, whose top bar has it", () => {
        session.activeOrganization = { id: "o1" };
        session.organizations = [{ id: "o1" }];
        render(<ThreadListHeader />);

        expect(screen.queryByRole("combobox")).toBeNull();
    });
});
