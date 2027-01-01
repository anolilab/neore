// @vitest-environment jsdom

/** The phone's menu goes when another page opens, and stays while the page does. The store is the real one. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { location } = vi.hoisted(() => {
    return { location: { pathname: "/dashboard" } };
});

vi.mock("@tanstack/react-router", () => {
    return { useLocation: ({ select }: { select: (value: typeof location) => unknown }) => select(location) };
});

const { useUIStateStore } = await import("../stores/ui-state-store");
const { default: useCloseMenuOnNavigate } = await import("./use-close-menu-on-navigate");

const Frame = () => {
    useCloseMenuOnNavigate();

    return null;
};

const setLeft = (isMobileOpen: boolean) => {
    act(() => useUIStateStore.getState().setSidebarStates({ left: { isMobileOpen, isOpen: true } }));
};
const left = () => useUIStateStore.getState().sidebars.left;

describe("useCloseMenuOnNavigate", () => {
    beforeEach(() => {
        location.pathname = "/dashboard";
        setLeft(false);
    });

    afterEach(cleanup);

    it("closes an open menu when the page changes, not when it opens, and leaves the computer's list as it is", () => {
        const { rerender } = render(<Frame />);

        setLeft(true);
        rerender(<Frame />);
        expect(left()?.isMobileOpen).toBe(true);

        location.pathname = "/chat/abc";
        rerender(<Frame />);
        expect(left()).toEqual({ isMobileOpen: false, isOpen: true });
    });

    it("closes a menu that was saved as open", () => {
        setLeft(true);
        render(<Frame />);

        expect(left()?.isMobileOpen).toBe(false);
    });
});
