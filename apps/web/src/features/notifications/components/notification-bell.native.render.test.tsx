// @vitest-environment jsdom

/**
 * What the bell hands the desktop shell for a new inbox row: the words the server sent (a locked chat's row is redacted
 * there, `locked-link.ts`), the row's link as the click target, and the id as the dedupe key (and as the legacy `tag`, for an older shell).
 */
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type { NotificationType } from "../lib/notification-labels";

interface Row {
    _id: string;
    link?: string;
    outcome?: "failure" | "success";
    read: boolean;
    title: string;
    type: NotificationType;
}

const inbox = vi.hoisted(() => {
    return { items: [] as Row[], openThreadId: undefined as string | undefined, settings: undefined as Record<string, boolean> | undefined };
});
const LOCKED = "11111111-1111-1111-1111-111111111111";
const OPEN = "22222222-2222-2222-2222-222222222222";
const notifyNative = vi.hoisted(() => vi.fn());

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
    };
});
vi.mock("@/features/chat/core/stores/thread-store-hooks", () => {
    return { useCurrentThreadId: () => inbox.openThreadId };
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
            return { data: inbox.settings };
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("@/lib/native/bridge", () => {
    return { isNativeShell: () => false, notifyNative, setNativeBadge: async () => {} };
});
// The dock badge is `notification-bell.badge.render.test.tsx`'s; here no chat count is asked for.
vi.mock("@/features/chat/thread-list/hooks/use-waiting-details", () => {
    return { useWaitingChatCount: (): undefined => undefined };
});
vi.mock("../hooks/use-notification-inbox", () => {
    return {
        default: () => {
            return {
                isLoading: false,
                items: inbox.items,
                loaded: true,
                markAllRead: async () => {},
                markAllReadPending: false,
                markRead: () => {},
                unreadCount: 0,
            };
        },
    };
});
vi.mock("../lib/notification-labels", () => {
    return {
        default:
            () =>
            ({ type }: { type: string }) =>
                type === "tool_approval" ? "A tool call needs your approval" : "Task finished",
        useNotificationSubject:
            () =>
            ({ title }: { title: string }) =>
                title,
    };
});
vi.mock("./notification-list", () => {
    return { default: () => null };
});

const { default: NotificationBell } = await import("./notification-bell");

const arrive = (rows: Row[]) => {
    inbox.items = [];

    const view = render(<NotificationBell />);

    inbox.items = rows;
    view.rerender(<NotificationBell />);

    return view;
};

describe("NotificationBell native alerts", () => {
    it("alerts for an approval in another chat with the generic words of a locked chat, never its title, and opens it on click", () => {
        notifyNative.mockClear();
        inbox.openThreadId = undefined;
        arrive([{ _id: "n1", link: `/chat/${LOCKED}`, read: false, title: "Locked chat", type: "tool_approval" }]);

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith({
            alwaysShow: true,
            body: "Locked chat",
            dedupeKey: "n1",
            path: `/chat/${LOCKED}`,
            tag: "n1",
            title: "A tool call needs your approval",
        });
    });

    it("does not force an alert over the chat that is already open", () => {
        notifyNative.mockClear();
        inbox.openThreadId = OPEN;
        arrive([{ _id: "n2", link: `/chat/${OPEN}`, read: false, title: "Plan the launch", type: "tool_approval" }]);

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ alwaysShow: false, dedupeKey: "n2", path: `/chat/${OPEN}`, tag: "n2" }));
    });

    it("prefers the waiting row when a finished one arrives with it", () => {
        notifyNative.mockClear();
        inbox.openThreadId = undefined;
        arrive([
            { _id: "n3", link: "/tasks", read: false, title: "Nightly", type: "task" },
            { _id: "n4", link: `/chat/${OPEN}`, read: false, title: "Chat", type: "tool_approval" },
        ]);

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dedupeKey: "n4", path: `/chat/${OPEN}`, tag: "n4" }));
    });

    it("announces nothing for the rows that were already there when the page opened", () => {
        notifyNative.mockClear();
        inbox.items = [{ _id: "n5", link: `/chat/${OPEN}`, read: false, title: "Chat", type: "tool_approval" }];
        render(<NotificationBell />);

        expect(notifyNative).not.toHaveBeenCalled();
    });
    describe("with the push switches", () => {
        it("raises no system notification for a finished run once finished is off, but still for an approval", () => {
            notifyNative.mockClear();
            inbox.openThreadId = undefined;
            inbox.settings = { pushFinishedEnabled: false };

            try {
                arrive([{ _id: "n6", link: "/tasks", outcome: "success", read: false, title: "Nightly", type: "task" }]);

                expect(notifyNative).not.toHaveBeenCalled();

                arrive([{ _id: "n7", link: `/chat/${OPEN}`, read: false, title: "Chat", type: "tool_approval" }]);

                expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dedupeKey: "n7" }));
            } finally {
                inbox.settings = undefined;
            }
        });

        it("alerts for the older wanted arrival when the newest one is switched off", () => {
            notifyNative.mockClear();
            inbox.openThreadId = undefined;
            inbox.settings = { pushFinishedEnabled: false };

            try {
                arrive([
                    { _id: "n8", link: "/tasks", outcome: "success", read: false, title: "Nightly", type: "task" },
                    { _id: "n9", link: "/tasks", outcome: "failure", read: false, title: "Weekly", type: "task" },
                ]);

                expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dedupeKey: "n9" }));
            } finally {
                inbox.settings = undefined;
            }
        });

        it("alerts as before while the settings have not loaded", () => {
            notifyNative.mockClear();
            inbox.settings = undefined;
            arrive([{ _id: "n10", link: "/tasks", outcome: "success", read: false, title: "Nightly", type: "task" }]);

            expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dedupeKey: "n10" }));
        });
    });
});
