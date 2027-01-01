// @vitest-environment jsdom

/** The places on top of the phone's menu: every one a link, the open one marked, then Settings and what is new. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const { openChangelog, openSettings, setState, viewer } = vi.hoisted(() => {
    return { openChangelog: vi.fn(), openSettings: vi.fn(), setState: vi.fn(), viewer: { isAnonymous: false } };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { _: (value: string) => value }, t };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
            <a href={to} {...rest}>
                {children}
            </a>
        ),
    };
});

vi.mock("@neore/ui/components/sidebar", () => {
    return {
        useSidebar: () => {
            return { setState };
        },
    };
});

vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return { default: () => viewer };
});
vi.mock("@/features/notifications/hooks/use-unread-notifications", () => {
    return {
        default: () => {
            return { badge: "3", label: "Notifications, 3 unread" };
        },
    };
});
vi.mock("@/features/changelog/hooks/use-changelog", () => {
    return {
        default: () => {
            return { unreadCount: 0 };
        },
    };
});
vi.mock("@/features/changelog/stores/changelog-store", () => {
    return { default: () => openChangelog };
});
vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useModalState: () => {
            return { open: openSettings };
        },
    };
});
vi.mock("@/features/layout/hooks/use-nav-places", () => {
    const place = (id: string, label: string, to: string) => {
        return { icon: () => null, id, currentPage: id === "library" ? { label: "Vault", to: "/vault" } : undefined, label, to };
    };

    return { useNavPlaces: () => [place("home", "Home", "/dashboard"), place("chat", "Chat", "/chat/abc"), place("library", "Library", "/vault")] };
});

const { default: MobilePlaces } = await import("./mobile-places");
const { default: useNotificationSheetStore } = await import("@/features/notifications/stores/notification-sheet-store");

describe("MobilePlaces", () => {
    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("shows every place at once, the open one marked", () => {
        render(<MobilePlaces />);

        expect(screen.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")])).toEqual([
            ["Home", "/dashboard", null],
            ["Chat", "/chat/abc", null],
            ["Library", "/vault", "page"],
        ]);
    });

    it("opens the notifications as it closes the menu, and has no row for them for a guest", async () => {
        const view = render(<MobilePlaces />);

        await userEvent.setup().click(screen.getByRole("button", { name: "Notifications, 3 unread" }));

        expect(setState).toHaveBeenCalledWith({ isMobileOpen: false });
        expect(useNotificationSheetStore.getState().isOpen).toBe(true);

        viewer.isAnonymous = true;
        view.rerender(<MobilePlaces key="guest" />);

        expect(screen.queryByRole("button", { name: "Notifications, 3 unread" })).toBeNull();

        viewer.isAnonymous = false;
    });

    it("closes the menu on a pick, also of the place that is open", async () => {
        render(<MobilePlaces />);

        await userEvent.setup().click(screen.getByRole("link", { name: "Library" }));

        expect(setState).toHaveBeenCalledWith({ isMobileOpen: false });
    });

    it.each([
        ["Settings", openSettings],
        ["What's New", openChangelog],
    ])("closes the menu and opens %s", async (name, open) => {
        render(<MobilePlaces />);

        await userEvent.setup().click(screen.getByRole("button", { name }));

        expect(setState).toHaveBeenCalledWith({ isMobileOpen: false });
        expect(open).toHaveBeenCalledOnce();
    });
});
