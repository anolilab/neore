// @vitest-environment jsdom

/**
 * The header holds the organization and team switchers; the thread controls are the dock's. A phone's
 * sheet has no top bar, so its header also carries the one search field and New chat.
 */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => {
    return { activeOrganization: undefined as { id: string } | undefined, organizations: [] as { id: string }[] };
});
const viewport = vi.hoisted(() => {
    return { isMobile: false };
});

// The phone sheet's Threads | Messages switch asks which list is open.
const searchScreen = vi.hoisted(() => {
    return { isOpen: false };
});

// The phone's search has stories of its own (`chat-search.stories.tsx`): the header only opens it.
vi.mock("@/features/chat/search/search-screen", () => {
    return {
        default: ({ open }: { open: boolean }) => {
            searchScreen.isOpen = open;

            return null;
        },
    };
});

vi.mock("@neore/ui/components/sidebar", () => {
    return {
        useSidebar: () => {
            return { setState: () => {} };
        },
    };
});

vi.mock("@/features/chat/shared/use-shared-threads", () => {
    return {
        useSharedView: () => {
            return { isShared: false };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (value: string) => value, locale: "en" },
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => vi.fn() };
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

// The group chat dialog stands in as a marker that shows while it is held open, naming the button focus returns to.
vi.mock("@/features/chat/group/create-group-chat-button", () => {
    return {
        default: ({ finalFocus, open }: { finalFocus?: { current: HTMLElement | null }; open?: boolean }) =>
            open ? <div role="dialog">{`New group chat dialog, focus returns to ${finalFocus?.current?.getAttribute("aria-label")}`}</div> : null,
    };
});

vi.mock("@/features/chat/tags/thread-categories", () => {
    return { THREAD_CATEGORY_LABELS: { coding: "Coding" } };
});

vi.mock("@/features/chat/tags/use-thread-tags", () => {
    return { useThreadTags: () => [] };
});

vi.mock("@/lib/native/bridge", () => {
    return { getAddProjectBridge: () => undefined };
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

    it("renders nothing for someone with no organization", () => {
        session.activeOrganization = undefined;
        session.organizations = [];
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

    it("holds none of the thread controls the dock owns", () => {
        session.activeOrganization = { id: "o1" };
        session.organizations = [{ id: "o1" }];
        render(<ThreadListHeader />);

        for (const name of ["Search chats", "Add project", "New chat", "Search filters"]) {
            expect(screen.queryByRole("button", { name })).toBeNull();
        }
    });

    it("carries the way into the search and New chat on a phone", async () => {
        const user = userEvent.setup();

        viewport.isMobile = true;
        session.activeOrganization = undefined;
        session.organizations = [];
        render(<ThreadListHeader />);

        expect(screen.queryByRole("combobox")).toBeNull();
        expect(screen.getByRole("button", { name: "New chat" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Search" }));

        expect(searchScreen.isOpen).toBe(true);
    });

    it("carries the filter menu and Add project beside New chat on a phone", async () => {
        const user = userEvent.setup();

        viewport.isMobile = true;
        session.activeOrganization = undefined;
        session.organizations = [];
        render(<ThreadListHeader />);

        expect(screen.getByRole("button", { name: "Search filters" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Add project" }));

        expect(useThreadListUIStore.getState().showProjectFormDialog).toBe(true);
    });

    it("opens the group chat dialog from the sheet's filter menu, and sends focus back to the menu's button when it closes", async () => {
        viewport.isMobile = true;
        session.activeOrganization = undefined;
        session.organizations = [];
        const user = userEvent.setup();

        render(<ThreadListHeader />);
        await user.click(screen.getByRole("button", { name: "Search filters" }));
        await user.click(await screen.findByRole("menuitem", { name: "New group chat" }));

        // A phone shows the menu itself as a dialog sheet, so the group chat one is found by its text.
        expect(screen.getByText("New group chat dialog, focus returns to Search filters")).toBeTruthy();
    });

    it("has no search field on a computer, whose top bar has it", () => {
        session.activeOrganization = { id: "o1" };
        session.organizations = [{ id: "o1" }];
        render(<ThreadListHeader />);

        expect(screen.queryByRole("combobox")).toBeNull();
    });
});
