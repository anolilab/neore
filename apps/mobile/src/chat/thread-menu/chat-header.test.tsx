// @vitest-environment jsdom

/** A chat's title: what its owner can do from it, what the screen does afterwards, and what a locked or someone else's chat shows. */
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatHeader } from "./chat-header";
import type { ThreadChange } from "./thread-changes";
import { threadChanges } from "./thread-changes";

const { alert } = vi.hoisted(() => {
    return { alert: vi.fn<(title: string) => void>() };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    Alert: { alert },
    Modal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Pressable: ({ children, disabled, onPress }: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    StyleSheet: { absoluteFill: {} },
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator: the header is drawn in place
vi.mock(import("expo-router"), () => ({
    Stack: { Screen: ({ options }: { options: { headerTitle: () => ReactNode } }) => <header>{options.headerTitle()}</header> },
} as never));

interface Thread {
    deletingAt?: number;
    lockedAt?: number;
    snoozedUntil?: number;
    snoozePullRequestSince?: number;
    status: string;
    title?: string;
    userId?: string;
}

const chat: Thread = { status: "active", title: "Fix the build", userId: "u1" };

describe("a chat's title", () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const onGone = vi.fn<(threadId: string) => void>();
    const onPutAway = vi.fn<() => void>();
    const mutation = vi.fn<(...args: unknown[]) => Promise<{ applied: boolean }>>();
    const query = vi.fn<(...args: unknown[]) => Promise<{ count: number; open: number; threadId: string }[]>>();
    const action = vi.fn<(...args: unknown[]) => Promise<string>>();
    const changes: ThreadChange[] = [];
    let stopHearing: () => void = () => {};
    let push: (thread: Thread | null) => void = () => {};
    const client = {
        action,
        mutation,
        query,
        subscribe: (_query: unknown, _args: unknown, onValue: typeof push) => {
            push = onValue;

            return () => {};
        },
    };
    const show = (thread: Thread | null, canWrite = true) => {
        act(() => {
            mounted.root.render(createElement(ChatHeader, { accountId: "u1", canWrite, client: () => client as never, onGone, onPutAway, threadId: "t1" }));
        });
        act(() => {
            push(thread);
        });
    };
    const press = async (label: string) => {
        await act(async () => {
            [...mounted.container.querySelectorAll("button")].find((button) => button.textContent?.startsWith(label))?.click();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        onGone.mockClear();
        onPutAway.mockClear();
        alert.mockClear();
        action.mockReset().mockResolvedValue("ok");
        query.mockReset().mockResolvedValue([]);
        mutation.mockReset().mockResolvedValue({ applied: true });
        changes.length = 0;
        stopHearing = threadChanges.subscribe((change) => {
            changes.push(change);
        });
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        stopHearing();
        act(() => {
            mounted.root.unmount();
        });
    });

    it("says so when the chat is deleted elsewhere while it is open, and not while it is there", () => {
        show(chat);

        expect(onGone).not.toHaveBeenCalled();

        show({ ...chat, deletingAt: 1 });

        expect(onGone).toHaveBeenLastCalledWith("t1");

        show(null);

        expect(onGone).toHaveBeenCalledTimes(2);
    });

    it("snoozes the chat until it is woken, tells the list and leaves", async () => {
        show(chat);
        await press("Fix the build");
        await press("Snooze");
        await press("Until I wake it");

        expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { chosenAt: expect.any(Number), threadId: "t1", until: 8_640_000_000_000_000 }, { onlineOnly: true });
        expect(changes.map((change) => change.result.done)).toStrictEqual([["t1"]]);
        expect(onPutAway).toHaveBeenCalledTimes(1);
    });

    it("offers to wait for its pull request only when it has an open one, and says so while it waits, never the time it holds", async () => {
        show(chat);
        await press("Fix the build");
        await press("Snooze");

        expect(mounted.container.textContent).not.toContain("pull request");

        await press("Cancel");
        query.mockResolvedValue([{ count: 2, open: 2, threadId: "t1" }]);
        await press("Fix the build");
        await press("Snooze");
        await press("Until any of its pull requests changes");

        expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { chosenAt: expect.any(Number), threadId: "t1", until: "pullRequestChange" }, { onlineOnly: true });

        show({ ...chat, snoozedUntil: Date.now() + 1000, snoozePullRequestSince: 1 });

        expect(mounted.container.textContent).toContain("Until its pull request changes");
    });

    it("archives the chat and leaves, and says so when it could not", async () => {
        action.mockRejectedValueOnce(new Error("offline"));
        show(chat);
        await press("Fix the build");
        await press("Archive");

        expect(alert).toHaveBeenCalledExactlyOnceWith("Could not change 1 chat.");
        expect(onPutAway).not.toHaveBeenCalled();

        await press("Fix the build");
        await press("Archive");

        expect(action).toHaveBeenLastCalledWith(expect.anything(), { status: "archived", threadId: "t1" });
        expect(onPutAway).toHaveBeenCalledTimes(1);
    });

    it("wakes a snoozed chat and stays in it; no end is never printed as a date", async () => {
        show({ ...chat, snoozedUntil: 8_640_000_000_000_000 });

        expect(mounted.container.textContent).toContain("Snoozed until you wake it");

        await press("Fix the build");
        await press("Wake");

        expect(mutation).toHaveBeenCalledTimes(1);
        expect(onPutAway).not.toHaveBeenCalled();
    });

    it.each([
        ["someone else's chat keeps its title", { ...chat, userId: "u2" }, "Fix the build"],
        ["a locked chat shows no title", { ...chat, lockedAt: 1, title: "Secret" }, "Chat"],
        ["a chat that is gone shows no title", null, "Chat"],
    ])("offers nothing for a chat that is not the person's to put away: %s", async (_case, thread, title) => {
        show(thread);
        await press(title);

        expect(mounted.container.textContent).toBe(title);
    });

    it("offers nothing while writing is off", async () => {
        show(chat, false);
        await press("Fix the build");

        expect(mounted.container.textContent).toBe("Fix the build ▾");
    });
});
