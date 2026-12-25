import { afterEach, describe, expect, it, vi } from "vitest";

import { createOfflineCache } from "./cache";
import { createTestDatabase } from "./test-database";
import type { ThreadPage } from "./thread-list";
import { combineFirstPage, listNotice, loadCachedThreads, OFFLINE_EMPTY_NOTICE, persistThreadPage, readLiveThreadList } from "./thread-list";
import type { ThreadRow } from "./types";

const files = vi.hoisted(() => {
    return {
        forgetChatFiles: vi.fn<(threadIds: ReadonlyArray<string>) => void>(),
        keepChatFiles: vi.fn<(threadIds: ReadonlyArray<string>, options: { readStartedAt: number }) => void>(),
    };
});

// eslint-disable-next-line no-restricted-syntax -- the phone's files are native modules
vi.mock(import("../chat/files/file-tools"), () => files as never);

const open: { close: () => void }[] = [];

const setup = async () => {
    const database = createTestDatabase();

    open.push(database);

    const cache = createOfflineCache(database);

    await cache.bindOwner("u1");

    return cache.forOwner("u1");
};

afterEach(() => {
    for (const database of open) {
        database.close();
    }

    open.length = 0;
});

const settle = () => new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
});

const row = (id: string, updatedAt: number, syncedAt: number): ThreadRow => {
    return { id, status: "finish", syncedAt, title: `Thread ${id}`, updatedAt };
};

const page = (rows: ThreadRow[], overrides: Partial<ThreadPage> = {}): ThreadPage => {
    return { continueCursor: null, isDone: true, lockedIds: new Set(), rows, ...overrides };
};

describe("the files of a listed chat", () => {
    it("removes those of locked chats, and of chats a complete list no longer holds, also with no saved copy", () => {
        persistThreadPage(undefined, page([row("a", 10, 500)], { lockedIds: new Set(["b"]) }), { isComplete: false, startedAt: 500 });

        expect(files.forgetChatFiles).toHaveBeenLastCalledWith(["b"]);
        expect(files.keepChatFiles).not.toHaveBeenCalled();

        persistThreadPage(undefined, page([row("a", 10, 600)]), { isComplete: true, startedAt: 600 });

        expect(files.keepChatFiles).toHaveBeenLastCalledWith(["a"], { readStartedAt: 600 });
    });
});

describe("a live list read that fails", () => {
    it("falls back to the saved rows, whatever the failure", async () => {
        const scoped = await setup();

        await scoped.saveThreads([{ id: "a", status: "finish", title: "Kept", updatedAt: 10 }]);

        const cached = await loadCachedThreads(scoped);
        const unreachable = await readLiveThreadList({
            cache: scoped,
            fetchFirstPage: async () => {
                throw new TypeError("Network request failed");
            },
        });
        const failed = await readLiveThreadList({
            cache: scoped,
            fetchFirstPage: async () => {
                throw new Error("Could not load chats.");
            },
        });

        expect(cached.map((thread) => thread.id)).toEqual(["a"]);
        expect(unreachable.kind).toBe("unreachable");
        expect(failed).toEqual({ kind: "failed", message: "Could not load chats." });

        const afterFailures = await loadCachedThreads(scoped);

        expect(afterFailures.map((thread) => thread.id)).toEqual(["a"]);
    });

    it("is retried on reconnect and the retry carries no error", async () => {
        const scoped = await setup();
        const failed = await readLiveThreadList({
            cache: scoped,
            fetchFirstPage: async () => {
                throw new Error("Could not load chats.");
            },
        });
        const retried = await readLiveThreadList({ cache: scoped, fetchFirstPage: async (startedAt) => page([row("a", 10, startedAt)]) });

        expect(failed.kind).toBe("failed");
        expect(retried.kind).toBe("page");
        expect(listNotice({ cacheChecked: true, isOffline: false, loadError: undefined, rowCount: 1 })).toBeUndefined();
    });
});

describe("persisting a live page", () => {
    it("saves the rows stamped with the read start, and never saves a locked thread", async () => {
        const scoped = await setup();

        persistThreadPage(scoped, page([row("a", 10, 500), row("b", 20, 500)], { lockedIds: new Set(["b"]) }), { isComplete: false, startedAt: 500 });
        await settle();

        const saved = await loadCachedThreads(scoped);

        expect(saved.map((thread) => thread.id)).toEqual(["a"]);
        expect(saved[0]?.syncedAt).toBe(500);
    });

    it("drops a cached thread the server no longer lists, but only after a complete read", async () => {
        const scoped = await setup();

        await scoped.saveThreads([{ id: "gone", status: "finish", title: "Deleted elsewhere", updatedAt: 5 }], { syncedAt: 100 });

        persistThreadPage(scoped, page([row("a", 10, 500)], { continueCursor: "next", isDone: false }), { isComplete: false, startedAt: 500 });
        await settle();

        const partial = await loadCachedThreads(scoped);

        expect(partial.map((thread) => thread.id).toSorted((a, b) => a.localeCompare(b))).toEqual(["a", "gone"]);

        persistThreadPage(scoped, page([row("a", 10, 600)]), { isComplete: true, startedAt: 600 });
        await settle();

        const complete = await loadCachedThreads(scoped);

        expect(complete.map((thread) => thread.id)).toEqual(["a"]);
    });
});

describe("combineFirstPage", () => {
    it("keeps saved threads the first live page does not reach, newest first", () => {
        const combined = combineFirstPage([row("a", 50, 500), row("b", 40, 500)], [row("a", 50, 100), row("old", 5, 100)]);

        expect(combined.map((thread) => thread.id)).toEqual(["a", "b", "old"]);
    });

    it("prefers the newer copy of a thread, and the live one on a tie", () => {
        const [first] = combineFirstPage([row("a", 50, 500)], [{ ...row("a", 50, 100), title: "saved" }]);
        const [second] = combineFirstPage([row("a", 60, 500)], [{ ...row("a", 50, 900), title: "saved" }]);

        expect(first?.title).toBe("Thread a");
        expect(second?.updatedAt).toBe(60);
    });
});

describe("listNotice", () => {
    it("says nothing is saved only when offline with no rows and the cache was checked", () => {
        expect(listNotice({ cacheChecked: true, isOffline: true, loadError: undefined, rowCount: 0 })).toBe(OFFLINE_EMPTY_NOTICE);
        expect(listNotice({ cacheChecked: false, isOffline: true, loadError: undefined, rowCount: 0 })).toBeUndefined();
        expect(listNotice({ cacheChecked: true, isOffline: true, loadError: undefined, rowCount: 3 })).toBeUndefined();
    });

    it("ends with the outage: online again, the notice is gone", () => {
        expect(listNotice({ cacheChecked: true, isOffline: false, loadError: undefined, rowCount: 0 })).toBeUndefined();
    });

    it("shows a refusal of the read next to the rows still on screen", () => {
        expect(listNotice({ cacheChecked: true, isOffline: false, loadError: "Could not load chats.", rowCount: 4 })).toBe("Could not load chats.");
    });
});

describe("a page with collections", () => {
    it("saves the collection list and the chats' collection, and keeps a locked member out of the saved copy", async () => {
        const scoped = await setup();

        persistThreadPage(
            scoped,
            page(
                [{ ...row("a", 10, 100), collectionId: "c1" }, { ...row("locked", 11, 100), collectionId: "c1", isLocked: true }],
                { collections: [{ color: "blue", id: "c1", name: "Release", syncedAt: 100, updatedAt: 3 }], lockedIds: new Set(["locked"]) },
            ),
            { isComplete: true, startedAt: 100 },
        );
        await settle();

        const threads = await scoped.loadThreads();
        const collections = await scoped.loadCollections();

        expect(threads.map((thread) => [thread.id, thread.collectionId])).toEqual([["a", "c1"]]);
        expect(collections.map((collection) => collection.name)).toEqual(["Release"]);
    });
});

describe("the first read and a chat taken out of its collection", () => {
    it("takes a saved chat the read does not list out of its collection, and keeps the one it lists", async () => {
        const scoped = await setup();

        await scoped.saveThreads([{ collectionId: "c1", id: "past-page", status: "finish", title: "Past", updatedAt: 5 }], { syncedAt: 10 });

        const result = await readLiveThreadList({
            cache: scoped,
            fetchFirstPage: async (startedAt) =>
                page([{ ...row("on-page", 9, startedAt), collectionId: "c1" }], { collections: [], isDone: false }),
            now: () => 100,
        });

        await settle();

        const saved = await scoped.loadThreads();

        expect(result.kind).toBe("page");
        expect(saved.map((thread) => [thread.id, thread.collectionId])).toEqual([
            ["on-page", "c1"],
            ["past-page", undefined],
        ]);
    });

    it("leaves a page with no collection list alone: it says nothing about membership", async () => {
        const scoped = await setup();

        await scoped.saveThreads([{ collectionId: "c1", id: "past-page", status: "finish", title: "Past", updatedAt: 5 }], { syncedAt: 10 });
        await readLiveThreadList({ cache: scoped, fetchFirstPage: async (startedAt) => page([row("on-page", 9, startedAt)], { isDone: false }), now: () => 100 });
        await settle();

        const saved = await scoped.loadThreads();

        expect(saved.find((thread) => thread.id === "past-page")?.collectionId).toBe("c1");
    });
});
