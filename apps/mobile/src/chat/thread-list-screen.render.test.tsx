// @vitest-environment jsdom

/** The production chat list (`app/index.tsx`) with its native modules stubbed: what a swipe of a row does, and how it is taken back. */
import type { ReactNode } from "react";
import { act, createElement, Fragment } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { threadChanges } from "@/chat/thread-menu/thread-changes";
import { ResumeContext } from "@/offline/resume-tick";

import ThreadListScreen from "../../app/index";

interface ListedThread {
    _creationTime: number;
    _id: string;
    snoozedUntil?: number;
    status: string;
    title: string;
}

const harness = vi.hoisted(() => {
    return { alerts: [] as { onPress?: () => void; text?: string }[][], calls: [] as unknown[],
        /** Holds each action until the test lets it go. */
        gate: undefined as (() => Promise<void>) | undefined,
        /** Whether the first page is the whole list. */
        isDone: true,
        /** How many reads of the list were asked for. */
        listReads: 0,
        /** Whether a read of the list waits, and what lets it go. */
        readGate: undefined as (() => Promise<void>) | undefined, refuse: false, threads: [] as unknown[] };
});

const stable = vi.hoisted(() => {
    return {
        client: {
            action: async (_reference: unknown, args: unknown) => {
                harness.calls.push(args);
                await harness.gate?.();

                if (harness.refuse) {
                    throw Object.assign(new Error("Too many requests"), { code: "TOO_MANY_REQUESTS" });
                }

                return "ok";
            },
            mutation: async (_reference: unknown, args: { threadIds?: string[] }) => {
                harness.calls.push(args);

                return args.threadIds ? { deletedCount: args.threadIds.length, success: true } : { applied: true };
            },
            query: async (_reference: unknown, args?: { paginationOpts?: unknown }) => {
                const { isDone, threads: page } = harness;

                if (args?.paginationOpts !== undefined) {
                    harness.listReads += 1;
                }

                await harness.readGate?.();

                return { collectedThreads: [], threadCollections: [], threads: { continueCursor: isDone ? null : "more", isDone, page } };
            },
        },
        /** Whether the list is the screen on top. */
        isFocused: true,
        offline: { cache: undefined, isOffline: false, refreshTick: 0, reportRead: () => {} },
        router: { push: () => {} },
        session: { hasToken: true, status: "signed-in", user: { id: "u1" } },
        statuses: new Map(),
        writeControl: { disabled: false, reason: undefined },
    };
});

// eslint-disable-next-line no-restricted-syntax -- the phone's files are native modules
vi.mock(import("@/chat/files/file-tools"), () => ({ forgetChatFiles: () => {}, keepChatFiles: () => {} } as never));

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: () => {} },
    Alert: {
        alert: (_title: string, _body: string, buttons: { onPress?: () => void; text?: string }[]) => {
            harness.alerts.push(buttons);
        },
    },
    AppState: {
        addEventListener: () => {
            return { remove: () => {} };
        },
        currentState: "active",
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
    useIsFocused: () => stable.isFocused,
    useRouter: () => stable.router,
} as never));

// eslint-disable-next-line no-restricted-syntax -- secure storage is a native module: no swipe choice was stored
vi.mock(import("expo-secure-store"), () => ({ getItemAsync: async () => null, setItemAsync: async () => {} } as never));

// eslint-disable-next-line no-restricted-syntax -- it reads secure storage, a native module
vi.mock(import("@/time-zone/travel-zone-banner"), () => ({ TravelZoneBanner: () => null } as never));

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
    // The first letters are the newest.
    return { _creationTime: 1000 - (id.codePointAt(0) ?? 0), _id: id, status: "active", title: `Chat ${id}`, ...over };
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
        harness.gate = undefined;
        harness.isDone = true;
        harness.listReads = 0;
        harness.readGate = undefined;
        harness.refuse = false;
        stable.isFocused = true;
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

    it("keeps a snooze over a read that began before it, on a list that goes on past its first page", async () => {
        harness.isDone = false;
        await open(chat("a"), chat("b"));

        const read = Promise.withResolvers<void>();

        harness.readGate = async () => await read.promise;
        stable.offline = { ...stable.offline, refreshTick: stable.offline.refreshTick + 1 };
        act(() => {
            mounted.root.render(createElement(ThreadListScreen));
        });
        await press("swipe right", () => expect(content()).toContain("Snooze: Chat a"));
        await press("Until I wake it", () => expect(content()).toContain("Snoozed: 1"));
        // The read answers with the chat as it was before.
        read.resolve();
        await until(() => expect(content()).toContain("Chat b"));

        expect(content()).toContain("Snoozed: 1");
        expect(content()).not.toContain("Chat a");
    });

    it("brings a chat back on Undo though the first page does not hold it", async () => {
        harness.isDone = false;
        await open(chat("a"), chat("b"));
        harness.threads = [chat("b")];
        await press("swipe left", () => expect(content()).toContain("Archived 1 chat."));
        await press("Undo", () => expect(content()).toContain("Restored 1 chat."));

        expect(content()).toContain("Chat a");
    });

    it("offers Undo again when it did not go through", async () => {
        await open(chat("a"));
        await press("swipe left", () => expect(content()).toContain("Undo"));
        harness.refuse = true;
        await press("Undo", () => expect(content()).toContain("Too many changes at once"));

        harness.refuse = false;
        await press("Undo", () => expect(content()).toContain("Chat a"));
    });

    it("runs a second swipe after the first, and loses neither", async () => {
        const first = Promise.withResolvers<void>();

        await open(chat("a"), chat("b"));
        harness.gate = async () => await first.promise;

        const swipes = [...mounted.container.querySelectorAll("button")].filter((button) => button.textContent === "swipe left");

        act(() => {
            swipes[0]?.click();
            swipes[1]?.click();
        });
        await until(() => expect(harness.calls).toHaveLength(1));
        harness.gate = undefined;
        first.resolve();
        await until(() => expect(harness.calls).toHaveLength(2));
        await until(() => expect(content()).not.toContain("Chat b"));

        expect(content()).not.toContain("Chat a");
    });

    it("takes a chat out of the fold when its time has come", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

        try {
            harness.threads = [chat("a", { snoozedUntil: Date.now() + 60_000 }), chat("b")];
            act(() => {
                mounted.root.render(createElement(ThreadListScreen));
            });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(10);
            });

            expect(content()).toContain("Snoozed: 1");

            await act(async () => {
                await vi.advanceTimersByTimeAsync(60_000);
            });

            expect(content()).toContain("Chat a");
            expect(content()).not.toContain("Snoozed: 1");
        } finally {
            vi.useRealTimers();
        }
    });

    describe("when the app comes back to the front", () => {
        const show = (resume: number) => {
            act(() => {
                mounted.root.render(createElement(ResumeContext, { value: resume }, createElement(ThreadListScreen)));
            });
        };

        it("reads the list once more, and keeps the rows on screen meanwhile", async () => {
            harness.threads = [chat("a")];
            show(0);
            await until(() => expect(content()).toContain("Chat a"));

            expect(harness.listReads).toBe(1);

            const read = Promise.withResolvers<void>();

            harness.readGate = async () => await read.promise;
            harness.threads = [chat("a"), chat("b", { title: "Chat new" })];
            show(1);
            await until(() => expect(harness.listReads).toBe(2));

            // The saved rows stay until the new ones arrive.
            expect(content()).toContain("Chat a");
            expect(content()).not.toContain("Chat new");

            read.resolve();
            await until(() => expect(content()).toContain("Chat new"));

            show(1);

            expect(harness.listReads).toBe(2);
        });

        it("reads nothing while another screen is on top, and once when the list is shown again", async () => {
            harness.threads = [chat("a")];
            show(0);
            await until(() => expect(content()).toContain("Chat a"));

            stable.isFocused = false;
            show(1);
            show(2);
            await act(async () => {
                await Promise.resolve();
            });

            expect(harness.listReads).toBe(1);

            stable.isFocused = true;
            show(2);
            await until(() => expect(harness.listReads).toBe(2));
        });
    });
});
