// @vitest-environment jsdom

/** The announcements stand beside the rail, which a phone hides: one region at every width, there before it has words, and an arrival is said once. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return { isAnonymous: false, isPhone: true, items: [] as { _id: string; read: boolean; title: string; type: string }[] };
});
const notifyNative = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("rooks", () => {
    return { useMediaMatch: () => state.isPhone };
});
vi.mock("@neore/ui/components/sidebar", () => {
    return {
        SidebarInset: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
        useSidebar: () => {
            return { isMobileOpen: false };
        },
    };
});
vi.mock("@/components/programmable-sidebar-provider", () => {
    return { default: ({ children }: { children?: ReactNode }) => <div>{children}</div> };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: state.isAnonymous };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: undefined };
        },
    };
});
vi.mock("@/features/chat/core/stores/thread-store-hooks", () => {
    return { useCurrentThreadId: (): undefined => undefined };
});
vi.mock("@/features/chat/shell-layout", () => {
    return { chatDefaultOpen: [], chatSidebarNames: [], chatSidebarStyle: {} };
});
vi.mock("@/features/chat/thread-list/hooks/use-waiting-details", () => {
    return { useWaitingChatCount: (): undefined => undefined };
});
vi.mock("@/features/layout/components/page-bar", () => {
    return { default: () => null };
});
vi.mock("@/features/layout/components/phone-menu", () => {
    return { default: () => null };
});
vi.mock("@/features/layout/components/sidebar-shortcut", () => {
    return { default: () => null };
});
vi.mock("@/features/layout/hooks/use-close-menu-on-navigate", () => {
    return { default: () => {} };
});
vi.mock("@/features/layout/hooks/use-remember-page", () => {
    return { default: () => {} };
});
vi.mock("@/features/notifications/components/notification-sheet", () => {
    return { default: () => null };
});
vi.mock("@/features/notifications/hooks/use-notification-inbox", () => {
    return {
        default: () => {
            return { items: state.items, loaded: true };
        },
    };
});
vi.mock("@/features/notifications/lib/notification-labels", () => {
    return { default: () => () => "Task finished", useNotificationSubject: () => (item: { title: string }) => item.title };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunoraAuth: () => {
            return { isAuthenticated: true, isLoading: false };
        },
    };
});
vi.mock("@/lib/native/bridge", () => {
    return { isNativeShell: () => false, notifyNative, setNativeBadge: async () => {} };
});

const { default: RailFrame } = await import("./rail-frame");

// A new element each time: React skips one it has already drawn.
const frame = () => <RailFrame>page</RailFrame>;

describe("RailFrame announcements", () => {
    beforeEach(() => {
        state.isAnonymous = false;
        state.isPhone = true;
        state.items = [];
        notifyNative.mockClear();
    });

    afterEach(cleanup);

    it("says an arrival once, in the region that was there before, however the width changes", () => {
        const view = render(frame());
        const region = screen.getByRole("status");
        const observer = new MutationObserver(() => {});

        expect(region.textContent).toBe("");

        observer.observe(region, { characterData: true, childList: true, subtree: true });
        state.items = [{ _id: "n1", read: false, title: "Weekly report", type: "task" }];
        view.rerender(frame());

        for (const isPhone of [false, true, false]) {
            state.isPhone = isPhone;
            view.rerender(frame());

            expect(screen.getAllByRole("status")).toEqual([region]);
        }

        // Everything that changed in the region since the arrival: its words came once.
        expect(observer.takeRecords()).toHaveLength(1);
        expect(region.textContent).toBe("Task finished: Weekly report");
        expect(notifyNative).toHaveBeenCalledOnce();
    });

    it("has no region for a guest, who gets no notifications", () => {
        state.isAnonymous = true;
        render(frame());

        expect(screen.queryByRole("status")).toBeNull();
    });
});
