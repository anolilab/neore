// @vitest-environment jsdom

/** The phone sheet's section navigation: one row until it is opened, then every destination as a link or a button. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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
        useLocation: () => {
            return { pathname: "/chat/abc" };
        },
    };
});

vi.mock("@neore/ui/components/sidebar", () => {
    return {
        useSidebar: () => {
            return { setState: vi.fn() };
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
    return { default: () => vi.fn() };
});
vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useModalState: () => {
            return { open: vi.fn() };
        },
    };
});
vi.mock("@/features/layout/components/sidebar-shortcut", () => {
    const entry = (to: string, label: string) => {
        return { icon: () => null, matcher: (path: string) => path.startsWith(to), shortLabelKey: label, to };
    };

    return { useNavLinks: () => [entry("/dashboard", "Home"), entry("/chat", "Chat"), entry("/prompts", "Prompts")] };
});

const SECTIONS_ROW = /^Sections/u;

const { default: MobileSectionNav } = await import("./mobile-section-nav");

describe("MobileSectionNav", () => {
    afterEach(cleanup);

    it("is one row until it is opened, and names the current section on it", () => {
        render(<MobileSectionNav />);

        const row = screen.getByRole("button", { name: SECTIONS_ROW });

        expect(row.getAttribute("aria-expanded")).toBe("false");
        expect(row.textContent).toContain("Chat");
        expect(screen.queryAllByRole("link")).toHaveLength(0);
    });

    it("lists every destination once opened, the current one marked, with Settings and Help after the links", () => {
        render(<MobileSectionNav />);

        fireEvent.click(screen.getByRole("button", { name: SECTIONS_ROW }));

        expect(screen.getByRole("button", { name: SECTIONS_ROW }).getAttribute("aria-expanded")).toBe("true");
        expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual(["Home", "Chat", "Prompts"]);
        expect(screen.getByRole("link", { name: "Chat" }).getAttribute("aria-current")).toBe("page");
        expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Help" })).toBeTruthy();
    });
});
