// @vitest-environment jsdom

/**
 * What the bell hands the desktop shell's dock badge: the number of chats that wait for the person, never the bell's own unread
 * number (reading a notification must not drop a chat that still waits), and only in the shell.
 */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return {
        /** What `useWaitingChatCount` answers, and what it was asked to be enabled with. */
        asked: [] as boolean[],
        inShell: true,
        unreadCount: 5,
        waiting: undefined as number | undefined,
    };
});
const setNativeBadge = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a> };
});
vi.mock("@/features/chat/core/stores/thread-store-hooks", () => {
    return { useCurrentThreadId: () => undefined };
});
vi.mock("@neore/ui/components/button", () => {
    return { Button: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button> };
});
vi.mock("@neore/ui/components/popover", () => {
    const passthrough = ({ children }: { children?: ReactNode }) => <div>{children}</div>;

    return { Popover: passthrough, PopoverContent: () => null, PopoverTitle: passthrough, PopoverTrigger: passthrough };
});
vi.mock("@neore/ui/components/scroll-area", () => {
    return { ScrollArea: ({ children }: { children?: ReactNode }) => <div>{children}</div> };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: undefined };
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("@/lib/native/bridge", () => {
    return { isNativeShell: () => state.inShell, notifyNative: async () => {}, setNativeBadge };
});
vi.mock("@/features/chat/thread-list/hooks/use-waiting-details", () => {
    return {
        useWaitingChatCount: (enabled: boolean) => {
            state.asked.push(enabled);

            return enabled ? state.waiting : undefined;
        },
    };
});
vi.mock("../hooks/use-notification-inbox", () => {
    return {
        default: () => {
            return {
                isLoading: false,
                items: [],
                loaded: true,
                markAllRead: async () => {},
                markAllReadPending: false,
                markRead: () => {},
                unreadCount: state.unreadCount,
            };
        },
    };
});
vi.mock("../lib/notification-labels", () => {
    return { default: () => () => "", useNotificationSubject: () => () => "" };
});
vi.mock("./notification-list", () => {
    return { default: () => null };
});

const { default: NotificationBell } = await import("./notification-bell");

beforeEach(() => {
    setNativeBadge.mockClear();
    state.asked = [];
    state.inShell = true;
    state.unreadCount = 5;
    state.waiting = undefined;
});

afterEach(cleanup);

describe("NotificationBell dock badge", () => {
    it("shows the chats that wait, not the unread notifications, and follows the number as it changes", () => {
        state.waiting = 2;
        const view = render(<NotificationBell />);

        expect(setNativeBadge).toHaveBeenCalledExactlyOnceWith(2);

        // Reading every notification changes nothing about a chat that still waits.
        state.unreadCount = 0;
        view.rerender(<NotificationBell />);

        expect(setNativeBadge).toHaveBeenCalledTimes(1);

        state.waiting = 1;
        view.rerender(<NotificationBell />);

        expect(setNativeBadge).toHaveBeenLastCalledWith(1);
    });

    it("sets nothing before the first answer, as a placeholder zero would overwrite a real count", () => {
        render(<NotificationBell />);

        expect(setNativeBadge).not.toHaveBeenCalled();
    });

    it("asks nothing in a browser, where there is no dock", () => {
        state.inShell = false;
        state.waiting = 2;
        render(<NotificationBell />);

        expect(state.asked.at(-1)).toBe(false);
        expect(setNativeBadge).not.toHaveBeenCalled();
    });
});
