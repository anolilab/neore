// @vitest-environment jsdom

/** The production chat list (`app/index.tsx`) with its native modules stubbed: what a swipe of a row does, and how it is taken back. */
import type { ReactNode } from "react";
import { act, createElement, Fragment } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { threadChanges } from "@/chat/thread-menu/thread-changes";

import ThreadListScreen from "../../app/index";

interface ListedThread {
    _creationTime: number;
    _id: string;
    snoozedUntil?: number;
    status: string;
    title: string;
}

const harness = vi.hoisted(() => {
    return { alerts: [] as { onPress?: () => void; text?: string }[][], calls: [] as unknown[], threads: [] as unknown[] };
});

const stable = vi.hoisted(() => {
    return {
        client: {
            action: async (_reference: unknown, args: unknown) => {
                harness.calls.push(args);

                return "ok";
            },
            mutation: async (_reference: unknown, args: { threadIds?: string[] }) => {
                harness.calls.push(args);

                return args.threadIds ? { deletedCount: args.threadIds.length, success: true } : { applied: true };
            },
            query: async () => {
                return { collectedThreads: [], threadCollections: [], threads: { continueCursor: null, isDone: true, page: harness.threads } };
            },
        },
        offline: { cache: undefined, isOffline: false, refreshTick: 0, reportRead: () => {} },
        router: { push: () => {} },
        session: { hasToken: true, status: "signed-in", user: { id: "u1" } },
        statuses: new Map(),
        writeControl: { disabled: false, reason: undefined },
    };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: () => {} },
    Alert: {
        alert: (_title: string, _body: string, buttons: { onPress?: () => void; text?: string }[]) => {
            harness.alerts.push(buttons);
        },
    },
    FlatList: ({ data, keyExtractor, ListHeaderComponent, renderItem }: { data: unknown[]; keyExtractor: (item: unknown) => string; ListHeaderComponent: ReactNode; renderItem: (info: { item: unknown }) => ReactNode }) => (
            <div>
                {ListHeaderComponent}
                {data.map((item) => createElement(Fragment, { key: keyExtractor(item) }, renderItem({ item })))}
            </div>
    ),
    Modal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Platform: { OS: "android" },
    Pressable: ({ children, disabled, onPress }: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    StyleSheet: { absoluteFill: {} },
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// The swipe as two buttons beside the row: the gesture itself is the library's.
// eslint-disable-next-line no-restricted-syntax -- a native gesture cannot run in Node
vi.mock(import("react-native-gesture-handler/ReanimatedSwipeable"), () => ({
    default: ({ children, enabled, onSwipeableOpen }: { children: ReactNode; enabled: boolean; onSwipeableOpen: (direction: string) => void }) => (
            <div>
                {children}
                {["left", "right"].map((direction) => (
                    <button disabled={!enabled} key={direction} onClick={() => onSwipeableOpen(direction)} type="button">{`swipe ${direction}`}</button>
                ))}
            </div>
    ),
    SwipeDirection: { LEFT: "left", RIGHT: "right" },
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator
vi.mock(import("expo-router"), () => ({
    Link: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    useFocusEffect: () => {},
    useRouter: () => stable.router,
} as never));

// eslint-disable-next-line no-restricted-syntax -- secure storage is a native module: no swipe choice was stored
vi.mock(import("expo-secure-store"), () => ({ getItemAsync: async () => null, setItemAsync: async () => {} } as never));

// eslint-disable-next-line no-restricted-syntax -- the signed-in session comes from the app's provider, absent here
vi.mock(import("@/auth/auth-state"), () => ({ useAuth: () => stable.session } as never));

// eslint-disable-next-line no-restricted-syntax -- secure storage is a native module
vi.mock(import("@/chat/last-thread-store"), () => ({ forgetLastThread: async () => {}, lastChatToReopen: async () => undefined } as never));

// eslint-disable-next-line no-restricted-syntax -- the client opens a socket on import
vi.mock(import("@/lib/lunora"), () => ({ getClient: () => stable.client } as never));

// eslint-disable-next-line no-restricted-syntax -- the banner reads the app's offline provider, absent here
vi.mock(import("@/offline/offline-banner"), () => ({ OfflineBanner: () => null } as never));

// eslint-disable-next-line no-restricted-syntax -- the offline state comes from the app's provider, absent here
vi.mock(import("@/offline/offline-context"), () => ({ useOffline: () => stable.offline, useWriteControl: () => stable.writeControl } as never));

// eslint-disable-next-line no-restricted-syntax -- reads the server on its own schedule; no chat here runs on a computer
vi.mock(import("@/offline/use-host-statuses"), () => ({ useHostStatuses: () => stable.statuses } as never));

const chat = (id: string, over: Partial<ListedThread> = {}): ListedThread => {
    return { _creationTime: 1, _id: id, status: "active", title: `Chat ${id}`, ...over };
};

describe("the chat list's swipes", () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const content = () => mounted.container.textContent ?? "";
    const until = async (check: () => void) => {
        await vi.waitFor(async () => {
            await act(async () => {
                await Promise.resolve();
            });
            check();
        });
    };
    const press = async (label: string, check: () => void) => {
        act(() => {
            [...mounted.container.querySelectorAll("button")].find((button) => button.textContent === label)?.click();
        });
        await until(check);
    };
    const open = async (...threads: ListedThread[]) => {
        harness.threads = threads;
        act(() => {
            mounted.root.render(createElement(ThreadListScreen));
        });
        await until(() => expect(content()).toContain("Chat a"));
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        harness.alerts = [];
        harness.calls = [];
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("archives on a swipe to the left, and brings the chat back on Undo", async () => {
        await open(chat("a"));
        await press("swipe left", () => expect(content()).toContain("Archived 1 chat."));

        expect(harness.calls).toStrictEqual([{ status: "archived", threadId: "a" }]);
        expect(content()).not.toContain("Chat a");

        await press("Undo", () => expect(content()).toContain("Chat a"));

        expect(harness.calls[1]).toStrictEqual({ status: "active", threadId: "a" });
        expect(content()).not.toContain("Undo");
    });

    it("asks how long on a swipe to the right, then folds the chat away with the snoozed ones", async () => {
        await open(chat("a"), chat("b"));
        await press("swipe right", () => expect(content()).toContain("Snooze: Chat a"));

        expect(harness.calls).toStrictEqual([]);

        harness.threads = [chat("a", { snoozedUntil: 8_640_000_000_000_000 }), chat("b")];
        await press("Until I wake it", () => expect(content()).toContain("Snoozed: 1"));

        expect(harness.calls).toStrictEqual([{ chosenAt: expect.any(Number), threadId: "a", until: 8_640_000_000_000_000 }]);
        expect(content()).not.toContain("Chat a");

        await press("Snoozed: 1 ▸", () => expect(content()).toContain("Snoozed until you wake it"));

        expect(content()).toContain("Chat a");
    });

    it("shows at once what was done to a chat from its title", async () => {
        await open(chat("a"), chat("b"));
        act(() => {
            threadChanges.publish({ action: { kind: "archive" }, result: { done: ["a"], failed: [], skipped: [], unsent: [] } });
        });
        await until(() => expect(content()).toContain("Undo"));

        expect(content()).not.toContain("Chat a");
        expect(content()).toContain("Chat b");
    });
});
