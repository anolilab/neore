import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    clearThreadListCache,
    clearThreadListCacheFor,
    getThreadListStorage,
    observeThreadListUser,
    projectThreadList,
    readThreadListCache,
    releaseThreadListWrites,
    toThreadListData,
    writeThreadListCache,
} from "./thread-list-cache";

const SIGNED_URL = "https://files.example.com/agent-files/abc?signature=deadbeef&expires=1";

const listFor = (userId: string, title = "First") => {
    return {
        pinnedThreads: [{ _id: "t1", publicAccessToken: "pin-secret", title }],
        relationships: [{ _id: "r1", _creationTime: 1, branchType: "branch", createdAt: 3, parentThreadId: "t1", threadId: "t2" }],
        tags: [{ _id: "g1", color: "red", name: "Work", order: 0, userId }],
        temporaryThreads: { continueCursor: "c", isDone: true, page: [] },
        threadOrders: [{ _id: "t1", order: 2, summary: "no" }],
        threads: {
            continueCursor: "c",
            isDone: true,
            page: [
                {
                    _creationTime: 1,
                    _id: "t1",
                    avatarUrl: SIGNED_URL,
                    createdAt: 2,
                    lastReplyAt: 8,
                    lastUserMessageAt: 7,
                    customSystemPrompt: "secret prompt",
                    lastMessage: { parts: [{ type: "file", url: SIGNED_URL }] },
                    messages: [{ text: "hello" }],
                    organizationId: "org",
                    publicAccessToken: "share-token",
                    relevantMessages: [{ text: "match" }],
                    status: "active",
                    summary: "a summary",
                    tagIds: ["g1"],
                    title,
                    updatedAt: 4,
                    userId,
                },
            ],
        },
    };
};

describe("thread list cache", () => {
    beforeEach(() => {
        localStorage.clear();
        releaseThreadListWrites();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe("keying", () => {
        it("never shows one user's list to another", () => {
            writeThreadListCache("alice", listFor("alice", "Alice chat"));

            expect(readThreadListCache("bob")).toBeUndefined();
            expect(readThreadListCache("alice")?.threads[0]?.title).toBe("Alice chat");
        });

        it("reads and writes nothing without a user", () => {
            const setItem = vi.spyOn(Storage.prototype, "setItem");
            const getItem = vi.spyOn(Storage.prototype, "getItem");

            writeThreadListCache(undefined, listFor("alice"));

            expect(readThreadListCache(undefined)).toBeUndefined();
            expect(setItem).not.toHaveBeenCalled();
            expect(getItem).not.toHaveBeenCalled();
        });

        it("refuses a list that holds another user's rows", () => {
            writeThreadListCache("bob", listFor("alice"));

            expect(localStorage).toHaveLength(0);
        });

        it("rejects an entry whose recorded owner differs from its key", () => {
            writeThreadListCache("alice", listFor("alice"));
            const [key] = Object.keys(localStorage);
            const entry = JSON.parse(localStorage.getItem(key as string) as string);

            localStorage.setItem(key as string, JSON.stringify({ ...entry, userId: "bob" }));

            expect(readThreadListCache("alice")).toBeUndefined();
            expect(localStorage).toHaveLength(0);
        });
    });

    describe("clearing", () => {
        it("removes every user's list and leaves other keys alone", () => {
            writeThreadListCache("alice", listFor("alice"));
            writeThreadListCache("bob", listFor("bob"));
            localStorage.setItem("neore-collapsed-groups", '["archived"]');

            clearThreadListCache();

            expect(readThreadListCache("alice")).toBeUndefined();
            expect(readThreadListCache("bob")).toBeUndefined();
            expect(localStorage.getItem("neore-collapsed-groups")).toBe('["archived"]');
            expect(localStorage).toHaveLength(1);
        });

        it("removes only the named user's list", () => {
            writeThreadListCache("alice", listFor("alice"));
            writeThreadListCache("bob", listFor("bob"));

            clearThreadListCacheFor("bob");

            expect(readThreadListCache("bob")).toBeUndefined();
            expect(readThreadListCache("alice")).toBeDefined();
            expect(() => clearThreadListCacheFor("bob", undefined)).not.toThrow();
        });

        it("removes a previous version's copy of the named user's list too", () => {
            localStorage.setItem("neore-thread-list:v1:bob", JSON.stringify({ data: listFor("bob"), userId: "bob", v: 1 }));
            writeThreadListCache("alice", listFor("alice"));

            clearThreadListCacheFor("bob");

            expect(localStorage.getItem("neore-thread-list:v1:bob")).toBeNull();
            expect(readThreadListCache("alice")).toBeDefined();
        });

        it("drops a previous version's copy when the user's list is read", () => {
            localStorage.setItem("neore-thread-list:v1:alice", JSON.stringify({ data: listFor("alice"), userId: "alice", v: 1 }));
            writeThreadListCache("alice", listFor("alice"));

            expect(readThreadListCache("alice")).toBeDefined();
            expect(localStorage.getItem("neore-thread-list:v1:alice")).toBeNull();
        });
    });

    describe("write hold", () => {
        it("refuses every write from a sign-out until the identity changes, never on a mere remount", () => {
            observeThreadListUser("alice");
            clearThreadListCache();
            writeThreadListCache("alice", listFor("alice"));
            expect(localStorage).toHaveLength(0);

            // A remounted sidebar sees the same user again.
            observeThreadListUser("alice");
            writeThreadListCache("alice", listFor("alice"));
            expect(localStorage).toHaveLength(0);

            // Signed out, then in again.
            observeThreadListUser(undefined);
            observeThreadListUser("alice");
            writeThreadListCache("alice", listFor("alice"));
            expect(localStorage).toHaveLength(1);
        });

        it("is lifted by a different user signing in, or explicitly after a failed sign-out", () => {
            observeThreadListUser("alice");
            clearThreadListCache();
            observeThreadListUser("bob");
            writeThreadListCache("bob", listFor("bob"));
            expect(readThreadListCache("bob")).toBeDefined();

            clearThreadListCache();
            releaseThreadListWrites();
            writeThreadListCache("bob", listFor("bob"));
            expect(readThreadListCache("bob")).toBeDefined();
        });

        it("refuses writes for a removed account only", () => {
            clearThreadListCacheFor("bob");
            writeThreadListCache("bob", listFor("bob"));
            writeThreadListCache("alice", listFor("alice"));

            expect(readThreadListCache("bob")).toBeUndefined();
            expect(readThreadListCache("alice")).toBeDefined();

            releaseThreadListWrites("bob");
            writeThreadListCache("bob", listFor("bob"));
            expect(readThreadListCache("bob")).toBeDefined();
        });
    });

    it("does not store temporary chats", () => {
        const list = listFor("alice");

        list.temporaryThreads.page.push({ _id: "tmp", expiresAt: Date.now() + 60_000, title: "Throwaway", userId: "alice" } as never);
        list.threads.page.push({ _id: "tmp2", expiresAt: Date.now() + 60_000, title: "Also throwaway", userId: "alice" } as never);
        writeThreadListCache("alice", list);

        expect(readThreadListCache("alice")?.temporaryThreads).toEqual([]);
        expect(readThreadListCache("alice")?.threads.map((row) => row._id)).toEqual(["t1"]);
        expect(JSON.stringify(Object.values(localStorage))).not.toContain("hrowaway");
    });

    it("drops expired and temporary rows from an older stored copy", () => {
        writeThreadListCache("alice", listFor("alice"));

        const key = Object.keys(localStorage)[0] as string;
        const entry = JSON.parse(localStorage.getItem(key) as string);

        entry.data.threads.push(
            { _id: "old", createdAt: 1, expiresAt: Date.now() - 1000, status: "active", title: "Expired" },
            { _id: "live", createdAt: 1, expiresAt: Date.now() + 60_000, status: "active", title: "Live" },
        );
        entry.data.temporaryThreads.push({ _id: "tmp", expiresAt: Date.now() + 60_000, title: "Temp" });
        localStorage.setItem(key, JSON.stringify(entry));

        const stored = readThreadListCache("alice");

        expect(stored?.threads.map((row) => row._id)).toEqual(["t1", "live"]);
        expect(stored?.temporaryThreads).toEqual([]);
    });

    it.each([
        ["no status", { _id: "x", createdAt: 1 }],
        ["no creation time", { _id: "x", status: "active" }],
        ["a non-finite creation time", { _id: "x", createdAt: null, status: "active" }],
    ])("rejects the whole stored list when a thread row has %s", (_name, row) => {
        writeThreadListCache("alice", listFor("alice"));

        const key = Object.keys(localStorage)[0] as string;
        const entry = JSON.parse(localStorage.getItem(key) as string);

        entry.data.threads.push(row);
        localStorage.setItem(key, JSON.stringify(entry));

        expect(readThreadListCache("alice")).toBeUndefined();
        expect(localStorage.getItem(key)).toBeNull();
    });

    it("accepts a row that has only _creationTime and a title-less locked row", () => {
        const list = listFor("alice");

        list.threads.page.push({ _creationTime: 9, _id: "t8", lockedAt: 3, status: "active", userId: "alice" } as never);
        writeThreadListCache("alice", list);

        expect(readThreadListCache("alice")?.threads.map((row) => row._id)).toContain("t8");
    });

    it("keeps what a row's model line reads, Auto and the agent's model, across a reload", () => {
        const list = listFor("alice");

        list.threads.page.push(
            { ...list.threads.page[0], _id: "t8", activeAgent: { model: "acme/agent-model", name: "Ada" }, autoModel: false } as never,
            { ...list.threads.page[0], _id: "t7", autoModel: true } as never,
        );
        writeThreadListCache("alice", list);

        const stored = readThreadListCache("alice");
        const rows = stored === undefined ? [] : (toThreadListData(stored).threads.page as Record<string, unknown>[]);

        expect(rows.find((row) => row._id === "t8")).toMatchObject({ activeAgent: { model: "acme/agent-model" }, autoModel: false });
        expect(rows.find((row) => row._id === "t8")).not.toHaveProperty("activeAgentModel");
        expect(rows.find((row) => row._id === "t7")).toMatchObject({ autoModel: true });
    });

    it("stores no title for a locked chat", () => {
        const list = listFor("alice");

        list.threads.page.push({ ...list.threads.page[0], _id: "t9", lockedAt: 5, title: "Private" } as never);
        writeThreadListCache("alice", list);

        const rows = readThreadListCache("alice")?.threads ?? [];

        expect(rows.find((row) => row._id === "t9")).toMatchObject({ lockedAt: 5 });
        expect(rows.find((row) => row._id === "t9")).not.toHaveProperty("title");
        expect(rows.find((row) => row._id === "t1")).toHaveProperty("title", "First");
        expect(localStorage.getItem(Object.keys(localStorage)[0] as string)).not.toContain("Private");
    });

    describe("failure handling", () => {
        const seed = () => {
            writeThreadListCache("alice", listFor("alice"));

            return Object.keys(localStorage)[0] as string;
        };

        it("falls back to the network on corrupt JSON and drops the entry", () => {
            const key = seed();

            localStorage.setItem(key, "{not json");

            expect(readThreadListCache("alice")).toBeUndefined();
        });

        it.each([
            ["a wrong version", { v: 99 }],
            ["a malformed body", { data: { threads: "nope" } }],
            ["a non-object entry", "text"],
        ])("treats %s as no cache and removes it", (_name, patch) => {
            const key = seed();
            const entry = JSON.parse(localStorage.getItem(key) as string);

            localStorage.setItem(key, JSON.stringify(typeof patch === "string" ? patch : { ...entry, ...patch }));

            expect(readThreadListCache("alice")).toBeUndefined();
            expect(localStorage.getItem(key)).toBeNull();
        });

        it.each([
            ["an object-valued thread title", { threads: { title: { placeholder: true } } }],
            ["a thread without an id", { threads: { _id: undefined } }],
            ["a thread with an unknown field", { threads: { messages: "x" } }],
            ["a numeric tag name", { tags: { name: 1 } }],
            ["a non-string tag id list", { threads: { tagIds: [1] } }],
        ])("drops an entry with %s", (_name, patch) => {
            const key = seed();
            const entry = JSON.parse(localStorage.getItem(key) as string);

            for (const [list, fields] of Object.entries(patch)) {
                entry.data[list][0] = { ...entry.data[list][0], ...fields };
            }

            localStorage.setItem(key, JSON.stringify(entry));

            expect(readThreadListCache("alice")).toBeUndefined();
            expect(localStorage.getItem(key)).toBeNull();
        });

        it("swallows a quota error on write", () => {
            vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
                throw new DOMException("full", "QuotaExceededError");
            });

            expect(() => writeThreadListCache("alice", listFor("alice"))).not.toThrow();
        });

        it("swallows a throwing storage on read and clear", () => {
            const broken = {
                getItem: () => {
                    throw new Error("denied");
                },
                key: () => {
                    throw new Error("denied");
                },
                length: 1,
                removeItem: () => {
                    throw new Error("denied");
                },
                setItem: () => {
                    throw new Error("denied");
                },
            } as unknown as Storage;

            expect(readThreadListCache("alice", broken)).toBeUndefined();
            expect(() => writeThreadListCache("alice", listFor("alice"), broken)).not.toThrow();
            expect(() => clearThreadListCache(broken)).not.toThrow();
        });

        it("reports no storage when the browser denies access to it", () => {
            vi.spyOn(globalThis, "localStorage", "get").mockImplementation(() => {
                throw new DOMException("denied", "SecurityError");
            });

            expect(getThreadListStorage()).toBeUndefined();
            expect(readThreadListCache("alice")).toBeUndefined();
            expect(() => clearThreadListCache()).not.toThrow();
        });

        it("ignores data that is not a thread list result", () => {
            expect(projectThreadList(undefined, "alice")).toBeUndefined();
            expect(projectThreadList({ threads: {} }, "alice")).toBeUndefined();
        });
    });

    describe("what is stored", () => {
        it("keeps only the sidebar's fields", () => {
            writeThreadListCache("alice", listFor("alice"));
            const stored = readThreadListCache("alice");

            expect(Object.keys(stored?.threads[0] ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual([
                "_creationTime",
                "_id",
                "createdAt",
                "lastReplyAt",
                "lastUserMessageAt",
                "status",
                "tagIds",
                "title",
                "updatedAt",
            ]);
            expect(stored?.pinnedThreads).toEqual([{ _id: "t1" }]);
            expect(stored?.threadOrders).toEqual([{ _id: "t1", order: 2 }]);
            expect(stored?.relationships).toEqual([{ branchType: "branch", createdAt: 3, parentThreadId: "t1", threadId: "t2" }]);
            expect(stored?.tags).toEqual([{ _id: "g1", color: "red", name: "Work", order: 0 }]);
        });

        it("keeps the message times the date sections group by, and reads an older entry without them", () => {
            writeThreadListCache("alice", listFor("alice"));

            expect(readThreadListCache("alice")?.threads[0]).toMatchObject({ lastReplyAt: 8, lastUserMessageAt: 7 });

            const key = Object.keys(localStorage).find((name) => name.endsWith(":alice")) ?? "";
            const entry = JSON.parse(localStorage.getItem(key) ?? "{}");

            delete entry.data.threads[0].lastReplyAt;
            delete entry.data.threads[0].lastUserMessageAt;
            localStorage.setItem(key, JSON.stringify(entry));

            const old = readThreadListCache("alice")?.threads[0];

            expect(old?.createdAt).toBe(2);
            expect(old).not.toHaveProperty("lastReplyAt");
        });

        it("writes no messages, share tokens, prompts, summaries or signed URLs", () => {
            writeThreadListCache("alice", listFor("alice"));
            const raw = Object.values(localStorage).join("");

            for (const forbidden of [
                "messages",
                "lastMessage",
                "relevantMessages",
                "publicAccessToken",
                "share-token",
                "secret prompt",
                "a summary",
                "signature=",
                "files.example.com",
            ]) {
                expect(raw).not.toContain(forbidden);
            }
        });

        it("rebuilds the query result shape for the sidebar", () => {
            writeThreadListCache("alice", listFor("alice"));
            const data = toThreadListData(readThreadListCache("alice") as NonNullable<ReturnType<typeof readThreadListCache>>);

            expect(data.threads.page.map((thread) => thread._id)).toEqual(["t1"]);
            expect(data.temporaryThreads.page).toEqual([]);
        });
    });
    describe("collections", () => {
        const withCollections = (userId: string) => {
            const list = listFor(userId);

            return {
                ...list,
                collectedThreads: [
                    { _creationTime: 1, _id: "far", collectionId: "c1", createdAt: 2, lastReplyAt: 8, status: "active", title: "Past the page", userId },
                ],
                threadCollections: [
                    { _id: "c1", color: "blue", createdAt: 1, icon: "rocket", name: "Release", pinnedAt: 5, tinted: true, updatedAt: 2, userId },
                ],
                threads: { ...list.threads, page: [{ ...list.threads.page[0]!, collectionId: "c1" }] },
            };
        };

        it("keeps each chat's collection, the collected chats past the page, and the collections' names, icons, colours and pins", () => {
            writeThreadListCache("alice", withCollections("alice"));
            const stored = readThreadListCache("alice");

            expect(stored?.threads[0]?.collectionId).toBe("c1");
            expect(stored?.collectedThreads[0]).toMatchObject({ _id: "far", collectionId: "c1", title: "Past the page" });
            expect(stored?.threadCollections).toEqual([
                { _id: "c1", color: "blue", createdAt: 1, icon: "rocket", name: "Release", pinnedAt: 5, tinted: true, updatedAt: 2 },
            ]);
            expect(toThreadListData(stored!)).toMatchObject({ collectedThreads: [{ _id: "far" }], threadCollections: [{ _id: "c1" }] });
        });

        it("never stores a collected row of another user", () => {
            const list = withCollections("alice");

            writeThreadListCache("alice", { ...list, collectedThreads: [{ ...list.collectedThreads[0]!, userId: "bob" }] });

            expect(readThreadListCache("alice")).toBeUndefined();
        });

        it("reads a copy stored before collections existed as one with none, not as corrupt", () => {
            writeThreadListCache("alice", listFor("alice"));
            const [key] = Object.keys(localStorage);
            const entry = JSON.parse(localStorage.getItem(key!)!);

            delete entry.data.collectedThreads;
            delete entry.data.threadCollections;
            localStorage.setItem(key!, JSON.stringify(entry));
            const stored = readThreadListCache("alice");

            expect(stored?.threads).toHaveLength(1);
            expect(stored?.collectedThreads).toEqual([]);
            expect(stored?.threadCollections).toEqual([]);
        });

        it("drops a copy whose collection rows are malformed", () => {
            writeThreadListCache("alice", withCollections("alice"));
            const [key] = Object.keys(localStorage);
            const entry = JSON.parse(localStorage.getItem(key!)!);

            entry.data.threadCollections[0].name = 5;
            localStorage.setItem(key!, JSON.stringify(entry));

            expect(readThreadListCache("alice")).toBeUndefined();
        });
    });
});
