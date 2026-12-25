import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The browser's locks, shared by the "tabs" of a test: a name is held until its holder is done or its tab is closed. */
const createLocks = () => {
    const held = new Map<string, number>();
    const waiting: { name: string; run: () => void; tab: number }[] = [];
    const release = (name: string): void => {
        held.delete(name);
        const index = waiting.findIndex((entry) => entry.name === name);

        if (index !== -1) {
            waiting.splice(index, 1).forEach((entry) => entry.run());
        }
    };

    return {
        /** Closing a tab lets go of what it held, and of what it waited for. */
        closeTab: (tab: number): void => {
            for (let index = waiting.length - 1; index >= 0; index -= 1) {
                if (waiting[index]?.tab === tab) {
                    waiting.splice(index, 1);
                }
            }

            for (const [name, owner] of held) {
                if (owner === tab) {
                    release(name);
                }
            }
        },
        forTab: (tab: number) => {
            return {
                request: async (name: string, options: { ifAvailable?: boolean; signal?: AbortSignal }, callback: (lock: unknown) => unknown) => {
                    if (held.has(name)) {
                        if (options.ifAvailable) {
                            return await callback(null);
                        }

                        await new Promise<void>((resolve) => {
                            waiting.push({ name, run: resolve, tab });
                        });
                    }

                    held.set(name, tab);

                    const answer = await callback({ name });

                    if (held.get(name) === tab) {
                        release(name);
                    }

                    return answer;
                },
            };
        },
    };
};

/** Long enough for a tab to find out about its locks, too short for a waiting tab to take a queue over. */
const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(500);
};

/** Long enough for a tab that is gone to count as closed. */
const graceOver = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(10_000);
};

const browser = { locks: createLocks() };
/** What each tab's `sessionStorage` held when it was closed or reloaded. */
const leftBehind = new Map<number, Record<string, string>>();

/** The tab closes, or starts to reload: its locks go, its `sessionStorage` is kept for it. */
const leave = (tab: number): void => {
    leftBehind.set(tab, { ...sessionStorage });
    browser.locks.closeTab(tab);
};
/** Ends the tabs a test left open: they share this one page, so they would hear of the next test's queues. */
const endSessions: (() => void)[] = [];

/** A tab of its own: fresh modules and the `sessionStorage` it left behind (none for a new tab), on the one `localStorage` and the one set of locks. */
const openTab = async (tab: number, userId = "user-1") => {
    vi.resetModules();
    sessionStorage.clear();

    const own = Object.entries(leftBehind.get(tab) ?? {});

    for (const [key, value] of own) {
        sessionStorage.setItem(key, value);
    }

    vi.stubGlobal("navigator", { locks: browser.locks.forTab(tab), userAgent: "" });

    const { allowPromptQueueRestore, clearPromptQueues, usePromptQueueStore } = await import("./prompt-queue-store");
    const { clearTabQueues } = await import("./prompt-queue-session");

    endSessions.push(clearPromptQueues);
    allowPromptQueueRestore(userId);
    await settle();

    const store = usePromptQueueStore;

    return {
        clearPromptQueues,
        clearTabQueues,
        /** Shows the chat; the answer leaves it again. */
        open: async (threadId: string) => {
            store.getState().hydrate(threadId);

            const leaveChat = store.getState().takeOverClosedTabs(threadId);

            await settle();

            return leaveChat;
        },
        queue: (threadId: string) => store.getState().queues[threadId],
        store,
        texts: (threadId: string) => store.getState().queues[threadId]?.items.map((item) => item.text) ?? [],
    };
};

/** The copies that hold a queue: not the marks of those taken over. */
const kept = (): string[] => Object.keys(localStorage).filter((key) => key.startsWith("neore-queue:") && localStorage.getItem(key)?.includes('"q":') === true);

const say = (text: string) => {
    return { attachments: [], text };
};

describe("queued messages of a closed tab", () => {
    beforeEach(() => {
        localStorage.clear();
        leftBehind.clear();
        browser.locks = createLocks();
        vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    });

    afterEach(() => {
        for (const end of endSessions) {
            end();
        }

        endSessions.length = 0;

        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("come back in the next tab on that chat, paused, and only once", async () => {
        const first = await openTab(1);

        first.store.getState().enqueue("t1", say("run the tests"));
        first.store.getState().enqueue("t1", say("then ship it"));
        first.store.getState().shift("t1");
        leave(1);

        const second = await openTab(2);

        await second.open("t1");

        // The message that was sent before the tab closed is not in it.
        expect(second.texts("t1")).toEqual(["then ship it"]);
        expect(second.queue("t1")?.paused).toBe(true);

        const third = await openTab(3);

        await third.open("t1");
        expect(third.texts("t1")).toEqual([]);
    });

    it("stay with their tab while it is open, and move to an open tab of that chat when it closes", async () => {
        const second = await openTab(2);

        await second.open("t1");

        const first = await openTab(1);

        first.store.getState().enqueue("t1", say("from the first tab"));
        await settle();
        // The browser tells the other tabs of a new entry.
        const [key = ""] = kept();

        globalThis.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key), oldValue: null }));
        await settle();
        expect(second.texts("t1")).toEqual([]);

        second.store.getState().enqueue("t1", say("from the second tab"));
        leave(1);
        await settle();
        // It may only be reloading.
        expect(second.texts("t1")).toEqual(["from the second tab"]);
        await graceOver();

        expect(second.texts("t1")).toEqual(["from the second tab", "from the first tab"]);
        expect(second.queue("t1")?.paused).toBe(true);
        expect(kept()).toHaveLength(1);
    });

    it("stay with a tab that only reloads, and do not pause another tab's queue", async () => {
        const first = await openTab(1);

        first.store.getState().enqueue("t1", say("from the first tab"));

        const second = await openTab(2);

        await second.open("t1");
        second.store.getState().enqueue("t1", say("from the second tab"));
        // The first tab's own storage, which the second replaced on this one page.
        sessionStorage.clear();
        first.store.getState().setPaused("t1", true);
        leave(1);
        await settle();

        const reloaded = await openTab(1);

        await reloaded.open("t1");
        await graceOver();

        expect(reloaded.texts("t1")).toEqual(["from the first tab"]);
        expect(second.texts("t1")).toEqual(["from the second tab"]);
        expect(second.queue("t1")?.paused).toBe(false);
    });

    it("are dropped by a tab that comes back after another took them over, so none is sent twice", async () => {
        const first = await openTab(1);

        first.store.getState().enqueue("t1", say("once"));
        leave(1);

        const second = await openTab(2);

        await second.open("t1");
        expect(second.texts("t1")).toEqual(["once"]);

        // Reopened, or woken after the browser discarded it: its own storage still holds the message.
        const returned = await openTab(1);

        await returned.open("t1");
        await graceOver();
        expect(returned.texts("t1")).toEqual([]);
        expect(second.texts("t1")).toEqual(["once"]);

        // What it queues from now on is its own again, a reload later too.
        sessionStorage.clear();
        returned.store.getState().enqueue("t1", say("new"));
        leave(1);

        const again = await openTab(1);

        await again.open("t1");
        expect(again.texts("t1")).toEqual(["new"]);
    });

    it("are not taken by a tab that shows another chat by then", async () => {
        const second = await openTab(2);
        const leaveChat = await second.open("t1");
        const first = await openTab(1);

        first.store.getState().enqueue("t1", say("for whoever opens the chat"));
        await settle();
        leaveChat();
        leave(1);
        await graceOver();
        expect(second.texts("t1")).toEqual([]);

        const third = await openTab(3);

        await third.open("t1");
        expect(third.texts("t1")).toEqual(["for whoever opens the chat"]);
    });

    it("stay with their tab over a reload when the chat was locked meanwhile, which drops the copies", async () => {
        const first = await openTab(1);

        first.store.getState().enqueue("t1", say("after the unlock"));
        leave(1);

        const reloaded = await openTab(1);
        const { dropClosedTabQueuesOf } = await import("./closed-tab-queues");

        dropClosedTabQueuesOf("t1");
        await reloaded.open("t1");

        expect(reloaded.texts("t1")).toEqual(["after the unlock"]);
        expect(kept()).toHaveLength(1);
    });

    it("wait for their account when the tab starts signed out", async () => {
        const first = await openTab(1);

        first.store.getState().enqueue("t1", say("mine"));
        leave(1);

        const signedOut = await openTab(1);

        signedOut.clearTabQueues();
        expect(sessionStorage).toHaveLength(0);
        expect(kept()).toHaveLength(1);
        leave(1);

        const signedIn = await openTab(1);

        await signedIn.open("t1");
        expect(signedIn.texts("t1")).toEqual(["mine"]);
    });

    it("are never another account's, and go when the session ends", async () => {
        const first = await openTab(1);

        first.store.getState().enqueue("t1", say("mine"));
        leave(1);

        const other = await openTab(2, "user-2");

        await other.open("t1");
        expect(other.texts("t1")).toEqual([]);

        // The other account signing out leaves it alone; its own account's session ending does not.
        other.clearPromptQueues();
        expect(kept()).toHaveLength(1);

        const again = await openTab(3);

        // Signed out from a page that kept no queues: only the account that leaves loses its own.
        again.clearPromptQueues("user-2");
        expect(kept()).toHaveLength(1);
        again.clearPromptQueues("user-1");
        expect(kept()).toEqual([]);
    });

    it("are kept for 30 days, and dropped for a chat that is locked", async () => {
        const { dropClosedTabQueuesOf } = await import("./closed-tab-queues");
        const first = await openTab(1);

        vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
        first.store.getState().enqueue("t1", say("old"));
        vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));
        first.store.getState().enqueue("t2", say("locked"));
        first.store.getState().enqueue("t3", say("new"));
        leave(1);
        dropClosedTabQueuesOf("t2");

        const second = await openTab(2);

        await second.open("t1");
        await second.open("t2");
        await second.open("t3");

        expect([...second.texts("t1"), ...second.texts("t2"), ...second.texts("t3")]).toEqual(["new"]);
    });

    it("leave nothing behind in a browser without Web Locks, where an open tab cannot be told from a closed one", async () => {
        vi.resetModules();
        vi.stubGlobal("navigator", { userAgent: "" });

        const { allowPromptQueueRestore, usePromptQueueStore } = await import("./prompt-queue-store");

        allowPromptQueueRestore("user-1");
        await settle();
        usePromptQueueStore.getState().enqueue("t1", say("only here"));

        expect(kept()).toEqual([]);
    });
});
