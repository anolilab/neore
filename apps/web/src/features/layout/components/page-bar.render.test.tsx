// @vitest-environment jsdom

/** The row on top of a page: the tabs of its place, which page it remembers for the place, and the phone's menu button. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { location, setState, viewer } = vi.hoisted(() => {
    return { location: { pathname: "/vault" }, setState: vi.fn(), viewer: { isAnonymous: false, lastChatId: "abc" as string | undefined } };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (text: TemplateStringsArray | string | { id: string }) => (typeof text === "object" && "id" in text ? text.id : String(text)) };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (text: TemplateStringsArray | { message: string }) => {
            return { id: "message" in text ? text.message : text.join("") };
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
        useLocation: ({ select }: { select: (value: typeof location) => unknown }) => select(location),
    };
});

vi.mock("@neore/ui/components/sidebar", () => {
    return {
        useSidebar: () => {
            return { isMobileOpen: false, setState };
        },
    };
});

vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: viewer.isAnonymous };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { lastChatId: viewer.lastChatId } };
        },
    };
});

vi.mock("@/features/notifications/hooks/use-unread-notifications", () => {
    return {
        default: () => {
            return { badge: undefined, label: "Notifications" };
        },
    };
});
vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagReader: () => () => false };
});

const { useNavPlaces } = await import("../hooks/use-nav-places");
const { default: useLastPageStore } = await import("../stores/last-page-store");
const { default: useRememberPage } = await import("../hooks/use-remember-page");
const { default: PageBar } = await import("./page-bar");

const Page = () => {
    useRememberPage();

    return null;
};

const Places = () => (
    <ul>
        {useNavPlaces().map((place) => (
            <li key={place.id}>{`${place.id} ${place.to}`}</li>
        ))}
    </ul>
);

const placeAddresses = () => screen.getAllByRole("listitem").map((item) => item.textContent);

describe("PageBar", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
        useLastPageStore.setState({ lastPages: {} });
        location.pathname = "/vault";
        viewer.isAnonymous = false;
        viewer.lastChatId = "abc";
    });

    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("has a tab for each page of the place, the open one marked", () => {
        render(<PageBar />);

        expect(screen.getByRole("navigation", { name: "Library" })).toBeTruthy();
        expect(screen.getAllByRole("link").map((link) => [link.getAttribute("href"), link.getAttribute("aria-current")])).toEqual([
            ["/prompts", null],
            ["/skills", null],
            ["/pages", null],
            ["/vault", "page"],
        ]);
    });

    it("has no tabs on a page that stands alone, nor where the page asks for none", () => {
        location.pathname = "/tasks";

        const { rerender } = render(<PageBar />);

        expect(screen.queryByRole("navigation")).toBeNull();

        location.pathname = "/evals";
        rerender(<PageBar hasTabs={false} />);

        expect(screen.queryByRole("navigation")).toBeNull();
    });

    it("opens the menu", async () => {
        render(<PageBar />);

        await userEvent.setup().click(screen.getByRole("button", { name: "Open menu" }));

        expect(setState).toHaveBeenCalledWith({ isMobileOpen: true });
    });

    it("has neither tabs nor button where there is no menu and no tabs", () => {
        render(<PageBar hasMenu={false} hasTabs={false} />);

        expect(screen.queryByRole("button")).toBeNull();
        expect(screen.queryByRole("navigation")).toBeNull();
    });

    it("lets a place with tabs open where the person left it, and keeps nothing for the others", () => {
        location.pathname = "/pages/some-page";
        render(<Page />);
        cleanup();
        location.pathname = "/tasks";
        render(<Page />);
        cleanup();

        expect(useLastPageStore.getState().lastPages).toEqual({ library: "/pages" });

        render(<Places />);

        expect(placeAddresses()).toEqual(["home /dashboard", "chat /chat/abc", "tasks /tasks", "library /pages", "develop /develop"]);
    });

    it("opens the first page when the one left is not for this person any more", () => {
        useLastPageStore.setState({ lastPages: { library: "/vault" } });
        viewer.isAnonymous = true;
        viewer.lastChatId = undefined;
        render(<Places />);

        expect(placeAddresses()).toEqual(["chat /chat", "library /prompts"]);
    });
});
