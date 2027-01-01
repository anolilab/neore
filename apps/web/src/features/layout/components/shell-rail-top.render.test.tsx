// @vitest-environment jsdom

/** The chat shell's rail top: the toggle that folds the thread list, then New chat, in the same place whether the list is open or not. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navigate = vi.hoisted(() => vi.fn());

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
    return { useNavigate: () => navigate };
});

const { SidebarProvider, useSidebar } = await import("@neore/ui/components/sidebar");
const { default: ShellRailTop } = await import("./shell-rail-top");

const Folder = () => {
    const { setState } = useSidebar("left");

    return (
        <button
            onClick={() => {
                setState({ isOpen: false });
            }}
            type="button"
        >
            fold from the shortcut
        </button>
    );
};

const renderRail = (isOpen: boolean) =>
    render(
        <SidebarProvider defaultOpen={isOpen ? ["left"] : []} sidebarNames={["left"]}>
            <ShellRailTop />
            <div data-side="left" data-slot="sidebar">
                <button type="button">a thread row</button>
            </div>
            <div data-side="right" data-slot="sidebar">
                <button type="button">a details tab</button>
            </div>
            <Folder />
        </SidebarProvider>,
    );

describe("ShellRailTop", () => {
    beforeEach(() => {
        // A focused control opens its tooltip, which positions itself with a ResizeObserver, which it constructs.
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
        navigate.mockClear();
        vi.unstubAllGlobals();
    });

    it("puts the toggle first and New chat right after it, with the list open or folded", () => {
        for (const isOpen of [true, false]) {
            const { unmount } = renderRail(isOpen);
            const buttons = screen.getAllByRole("button");

            expect(buttons[0]).toBe(screen.getByRole("button", { name: "Toggle left sidebar" }));
            expect(buttons[1]).toBe(screen.getByRole("button", { name: "New chat" }));
            unmount();
        }
    });

    it("goes to a new chat from the rail with the list folded", () => {
        renderRail(false);

        fireEvent.click(screen.getByRole("button", { name: "New chat" }));

        expect(navigate).toHaveBeenCalledWith({ search: {}, to: "/chat" });
    });

    it("says whether the list is open, and flips with each press", () => {
        renderRail(true);

        const toggle = screen.getByRole("button", { name: "Toggle left sidebar" });

        expect(toggle.getAttribute("aria-expanded")).toBe("true");

        fireEvent.click(toggle);

        expect(toggle.getAttribute("aria-expanded")).toBe("false");

        fireEvent.click(toggle);

        expect(toggle.getAttribute("aria-expanded")).toBe("true");
    });

    it("takes the focus from a row of the list when the list folds away under it", () => {
        renderRail(true);

        const row = screen.getByRole("button", { name: "a thread row" });

        row.focus();
        fireEvent.click(screen.getByRole("button", { name: "fold from the shortcut" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Toggle left sidebar" }));
    });

    it("leaves the focus in the right-hand details panel when the list folds", () => {
        renderRail(true);

        const tab = screen.getByRole("button", { name: "a details tab" });

        tab.focus();
        fireEvent.click(screen.getByRole("button", { name: "fold from the shortcut" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "Toggle left sidebar" }));
    });

    it("leaves the focus alone when it was not in the list", () => {
        renderRail(true);

        const folder = screen.getByRole("button", { name: "fold from the shortcut" });

        folder.focus();
        fireEvent.click(folder);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(folder);
    });
});
