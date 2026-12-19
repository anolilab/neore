// @vitest-environment jsdom

/**
 * What the bell hands the desktop shell for a new inbox row: the words the server sent (a locked chat's row is redacted
 * there, `locked-link.ts`), the row's link as the click target, and the id as the tag.
 */
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

interface Row {
    _id: string;
    link?: string;
    read: boolean;
    title: string;
    type: string;
}

const inbox = vi.hoisted(() => {
    return { items: [] as Row[], pathname: "/dashboard" };
});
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
        useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => string }) => select({ location: { pathname: inbox.pathname } }),
    };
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
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("@/lib/native/bridge", () => {
    return { notifyNative, setNativeBadge: async () => {} };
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
        inbox.pathname = "/dashboard";
        arrive([{ _id: "n1", link: "/chat/locked1", read: false, title: "Locked chat", type: "tool_approval" }]);

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith({
            alwaysShow: true,
            body: "Locked chat",
            path: "/chat/locked1",
            tag: "n1",
            title: "A tool call needs your approval",
        });
    });

    it("does not force an alert over the chat that is already open", () => {
        notifyNative.mockClear();
        inbox.pathname = "/chat/abc";
        arrive([{ _id: "n2", link: "/chat/abc", read: false, title: "Plan the launch", type: "tool_approval" }]);

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ alwaysShow: false, path: "/chat/abc", tag: "n2" }));
    });

    it("prefers the waiting row when a finished one arrives with it", () => {
        notifyNative.mockClear();
        inbox.pathname = "/dashboard";
        arrive([
            { _id: "n3", link: "/tasks", read: false, title: "Nightly", type: "task" },
            { _id: "n4", link: "/chat/abc", read: false, title: "Chat", type: "tool_approval" },
        ]);

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "/chat/abc", tag: "n4" }));
    });

    it("announces nothing for the rows that were already there when the page opened", () => {
        notifyNative.mockClear();
        inbox.items = [{ _id: "n5", link: "/chat/abc", read: false, title: "Chat", type: "tool_approval" }];
        render(<NotificationBell />);

        expect(notifyNative).not.toHaveBeenCalled();
    });
});
