import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { RecentSearch } from "@neore/client-runtime";
import { addRecentSearch } from "@neore/client-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OfflineCache, ScopedCache } from "./cache";
import { createOfflineCache, MAX_CACHED_STATUSES, MAX_MESSAGES_PER_THREAD, MAX_SAVED_DRAFTS, MAX_THREADS_WITH_MESSAGES } from "./cache";
import { createTestDatabase } from "./test-database";
import type { CachedCollection, CachedMessage, CachedStatus, CachedThread } from "./types";

const open: { close: () => void }[] = [];

const makeCache = () => {
    const clock = { now: 1000 };
    const database = createTestDatabase();

    open.push(database);

    return { cache: createOfflineCache(database, { now: () => clock.now }), clock, database };
};

afterEach(() => {
    for (const database of open) {
        database.close();
    }

    open.length = 0;
});

const thread = (id: string, updatedAt: number, overrides: Partial<CachedThread> = {}): CachedThread => {
    return { id, status: "finish", title: `Thread ${id}`, updatedAt, ...overrides };
};

const message = (id: string, threadId: string, createdAt: number, overrides: Partial<CachedMessage> = {}): CachedMessage => {
    return { createdAt, id, role: "assistant", shareText: `text ${id}`, status: "success", text: `text ${id}`, threadId, ...overrides };
};

const status = (id: string, updatedAt: number, overrides: Partial<CachedStatus> = {}): CachedStatus => {
    return { id, kind: "host", label: "Laptop", status: "idle", updatedAt, ...overrides };
};

const owned = async (cache: OfflineCache, userId = "u1") => {
    await cache.bindOwner(userId);

    return cache.forOwner(userId);
};

describe("the chats anything is saved of", () => {
    it("are those of the list, and those only their messages or a status are saved of", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("a", 10)]);
        await scoped.saveMessages("a", [message("m1", "a", 1)]);
        await scoped.saveMessages("child", [message("m2", "child", 1), message("m3", "child", 2)]);
        await scoped.saveStatuses([status("s1", 1, { threadId: "followed" }), status("s2", 1)]);

        const saved = await scoped.loadSavedIds();

        expect(saved.toSorted((a, b) => a.localeCompare(b))).toEqual(["a", "child", "followed"]);

        await scoped.forgetThreads(["a", "child", "followed"]);

        expect(await scoped.loadSavedIds()).toEqual([]);
    });
});

describe("threads", () => {
    it("stores the list with the time it was synced and reads it back newest first", async () => {
        const { cache, clock } = makeCache();
        const scoped = await owned(cache);

        clock.now = 5000;
        await scoped.saveThreads([thread("a", 10), thread("b", 20)]);

        const rows = await scoped.loadThreads();

        expect(rows.map((row) => row.id)).toEqual(["b", "a"]);
        expect(rows.every((row) => row.syncedAt === 5000)).toBe(true);
    });

    it("never lets an older save replace a newer cached row", async () => {
        const { cache, clock } = makeCache();
        const scoped = await owned(cache);

        clock.now = 2000;
        await scoped.saveThreads([thread("a", 200, { title: "newer" })]);
        clock.now = 3000;
        await scoped.saveThreads([thread("a", 100, { title: "older" })]);

        const [row] = await scoped.loadThreads();

        expect(row?.title).toBe("newer");
    });

    it("lets a newer save replace an older row", async () => {
        const { cache, clock } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("a", 100, { title: "old" })]);
        clock.now = 2000;
        await scoped.saveThreads([thread("a", 200, { title: "new" })]);

        const [row] = await scoped.loadThreads();

        expect(row?.title).toBe("new");
        expect(row?.syncedAt).toBe(2000);
    });

    it("keeps a cached thread that a later live page does not list", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("a", 10), thread("b", 20)]);
        await scoped.saveThreads([thread("b", 20)]);

        const rows = await scoped.loadThreads();

        expect(rows.map((row) => row.id)).toEqual(["b", "a"]);
    });
});

describe("share text", () => {
    it("saves a file as a label, never its address", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);
        const files = [{ isImage: true, mediaType: "image/png", name: "chart.png", url: "https://api.neore.test/k?sig=secret" }];

        await scoped.saveMessages("t1", [message("m1", "t1", 1, { files, text: "Here it is" }), message("m2", "t1", 2, { files, text: "" })]);

        const saved = await scoped.loadMessages("t1");

        expect(saved.map((row) => row.text)).toEqual(["Here it is\n[Attachment]", "[Attachment]"]);
        expect(JSON.stringify(saved)).not.toContain("secret");
    });

    it("saves what a voice note says with the text, so it can be read offline", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);
        const files = [{ isImage: false, isVoiceNote: true as const, mediaType: "audio/wav", name: "voice-note.wav", url: "https://api.neore.test/k?sig=x" }];

        await scoped.saveMessages("t1", [message("m1", "t1", 1, { files, text: "", voiceTranscript: "Move the review" })]);

        const [saved] = await scoped.loadMessages("t1");

        expect(saved?.text).toBe("Move the review\n[Attachment]");
    });

    it("saves nothing of the files a coding agent changed on the person's computer", async () => {
        const { cache, database } = makeCache();
        const scoped = await owned(cache);
        const row = { ...message("m1", "t1", 1, { text: "Fixed it." }), hostChanges: { files: [{ added: 1, path: "src/private.ts", removed: 0 }], patch: "+a private line" } };

        await scoped.saveMessages("t1", [row]);

        const stored = JSON.stringify(await database.getAllAsync("SELECT * FROM cached_messages", []));

        expect(stored).toContain("Fixed it.");
        expect(stored).not.toContain("private");
    });

    it("keeps the display text and the share text apart through a save and a read", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveMessages("t1", [message("m1", "t1", 1, { shareText: "Look at this", text: "Look at this[Attachment]" })]);

        const [row] = await scoped.loadMessages("t1");

        expect(row?.text).toBe("Look at this[Attachment]");
        expect(row?.shareText).toBe("Look at this");
    });

    it("a newer save replaces the share text", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveMessages("t1", [message("m1", "t1", 1, { shareText: "first draft", updatedAt: 1 })]);
        await scoped.saveMessages("t1", [message("m1", "t1", 1, { shareText: "final", updatedAt: 2 })]);

        const [row] = await scoped.loadMessages("t1");

        expect(row?.shareText).toBe("final");
    });
});

describe("messages", () => {
    it("keeps the last 50 messages of a thread", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("t", 1)]);
        await scoped.saveMessages(
            "t",
            Array.from({ length: 80 }, (_, index) => message(`m${index}`, "t", index)),
        );

        const rows = await scoped.loadMessages("t");

        expect(rows).toHaveLength(MAX_MESSAGES_PER_THREAD);
        expect(rows[0]?.id).toBe("m30");
        expect(rows.at(-1)?.id).toBe("m79");
    });

    it("keeps messages for the 20 most recent threads only", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);
        const ids = Array.from({ length: 25 }, (_, index) => `t${index}`);

        await scoped.saveThreads(ids.map((id, index) => thread(id, index + 1)));

        for (const id of ids) {
            // eslint-disable-next-line no-await-in-loop -- sequential, like opening one chat after another
            await scoped.saveMessages(id, [message(`m-${id}`, id, 1)]);
        }

        const withMessages: string[] = [];

        for (const id of ids) {
            // eslint-disable-next-line no-await-in-loop -- sequential, like opening one chat after another
            const stored = await scoped.loadMessages(id);

            if (stored.length > 0) {
                withMessages.push(id);
            }
        }

        expect(withMessages).toHaveLength(MAX_THREADS_WITH_MESSAGES);
        expect(withMessages).not.toContain("t0");
        expect(withMessages).toContain("t24");
    });

    it("drops a thread's messages when newer threads push it out of the top 20", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("old", 1)]);
        await scoped.saveMessages("old", [message("m1", "old", 1)]);
        await scoped.saveThreads(Array.from({ length: 20 }, (_, index) => thread(`n${index}`, 100 + index)));

        expect(await scoped.loadMessages("old")).toEqual([]);
    });

    it("never lets an older save replace a newer cached message", async () => {
        const { cache, clock } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("t", 1)]);
        clock.now = 9000;
        await scoped.saveMessages("t", [message("m", "t", 5, { status: "success", text: "complete reply" })]);
        clock.now = 8000;
        await scoped.saveMessages("t", [message("m", "t", 5, { status: "streaming", text: "partial" })]);

        const [row] = await scoped.loadMessages("t");

        expect(row?.text).toBe("complete reply");
    });

    it("keeps a cached message that a later live page does not list", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("t", 1)]);
        await scoped.saveMessages("t", [message("a", "t", 1), message("b", "t", 2)]);
        await scoped.saveMessages("t", [message("b", "t", 2)]);

        const rows = await scoped.loadMessages("t");

        expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
    });
});

describe("pruning threads missing from a complete list", () => {
    it("drops a thread, its messages and its statuses once a complete list no longer has it", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("a", 10), thread("b", 20)], { syncedAt: 100 });
        await scoped.saveMessages("a", [message("m1", "a", 1)], { syncedAt: 100 });
        await scoped.saveStatuses([status("h1", 5, { threadId: "a" })], { syncedAt: 100 });
        await scoped.pruneThreads(["b"], { readStartedAt: 200 });

        const remaining = await scoped.loadThreads();

        expect(remaining.map((row) => row.id)).toEqual(["b"]);
        expect(await scoped.loadMessages("a")).toEqual([]);
        expect(await scoped.loadStatuses()).toEqual([]);
    });

    it("keeps a thread that a newer read saved after this read began", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("fresh", 30)], { syncedAt: 300 });
        await scoped.pruneThreads([], { readStartedAt: 200 });

        const remaining = await scoped.loadThreads();

        expect(remaining.map((row) => row.id)).toEqual(["fresh"]);
    });

    it("empties the older rows when the complete list is empty", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("a", 10)], { syncedAt: 100 });
        await scoped.pruneThreads([], { readStartedAt: 200 });

        expect(await scoped.loadThreads()).toEqual([]);
    });
});

describe("messages of a chat the list has not stored yet", () => {
    it("keeps the messages of a new chat, up to the same 20 threads", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveMessages("fresh", [message("m1", "fresh", 1)]);

        expect(await scoped.loadMessages("fresh")).toHaveLength(1);

        for (let index = 0; index < MAX_THREADS_WITH_MESSAGES; index += 1) {
            // eslint-disable-next-line no-await-in-loop -- one thread after the other
            await scoped.saveMessages(`other-${index}`, [message(`o${index}`, `other-${index}`, 1)]);
        }

        expect(await scoped.loadMessages("other-0")).toHaveLength(1);
        expect(await scoped.loadMessages(`other-${MAX_THREADS_WITH_MESSAGES - 1}`)).toHaveLength(0);
        expect(await scoped.loadMessages("fresh")).toHaveLength(1);
    });

    it("refuses a thread the list stored but ranks outside the newest 20", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads(Array.from({ length: MAX_THREADS_WITH_MESSAGES + 1 }, (_, index) => thread(`t${index}`, 100 - index)));
        await scoped.saveMessages(`t${MAX_THREADS_WITH_MESSAGES}`, [message("m1", `t${MAX_THREADS_WITH_MESSAGES}`, 1)]);

        expect(await scoped.loadMessages(`t${MAX_THREADS_WITH_MESSAGES}`)).toEqual([]);
    });
});

describe("read-start stamps", () => {
    it("never lets a save stamped by an older read replace the rows of a newer one", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("t1", 10)]);
        await scoped.saveMessages("t1", [message("m1", "t1", 1, { text: "new" })], { syncedAt: 2000 });
        await scoped.saveMessages("t1", [message("m1", "t1", 1, { text: "old" })], { syncedAt: 1000 });

        const [saved] = await scoped.loadMessages("t1");

        expect(saved).toMatchObject({ syncedAt: 2000, text: "new" });
    });
});

describe("locked threads", () => {
    it("forgets a thread and its messages once the server says it is locked", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("a", 10), thread("b", 20)]);
        await scoped.saveMessages("a", [message("m1", "a", 1)]);
        await scoped.saveMessages("b", [message("m2", "b", 1)]);
        await scoped.forgetThreads(["a"]);

        const threads = await scoped.loadThreads();

        expect(threads.map((row) => row.id)).toEqual(["b"]);
        expect(await scoped.loadMessages("a")).toEqual([]);
        expect(await scoped.loadMessages("b")).toHaveLength(1);
    });

    it("forgets the statuses of a locked thread too", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("a", 10), thread("b", 20)]);
        await scoped.saveStatuses([status("h1", 10, { threadId: "a" }), status("h2", 11, { threadId: "b" })]);
        await scoped.forgetThreads(["a"]);

        const remaining = await scoped.loadStatuses();

        expect(remaining.map((row) => row.id)).toEqual(["h2"]);
    });
});

describe("statuses", () => {
    it("stores host and worker status with the time it was synced", async () => {
        const { cache, clock } = makeCache();
        const scoped = await owned(cache);

        clock.now = 4000;
        await scoped.saveStatuses([status("h1", 10, { lastSeenAt: 9, status: "busy" }), status("w1", 11, { kind: "worker", label: "Worker 1" })]);

        const rows = await scoped.loadStatuses();

        expect(rows.map((row) => row.id).toSorted((a, b) => a.localeCompare(b))).toEqual(["h1", "w1"]);
        expect(rows.find((row) => row.id === "h1")).toMatchObject({ kind: "host", lastSeenAt: 9, status: "busy", syncedAt: 4000 });
    });

    it("keeps the newest 100 statuses", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveStatuses(Array.from({ length: 120 }, (_, index) => status(`w${index}`, index, { kind: "worker" })));

        const rows = await scoped.loadStatuses();

        expect(rows).toHaveLength(MAX_CACHED_STATUSES);
        expect(rows.some((row) => row.id === "w119")).toBe(true);
        expect(rows.some((row) => row.id === "w0")).toBe(false);
    });

    it("never lets an older status replace a newer one, and keeps one a later save omits", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveStatuses([status("h1", 20, { status: "idle" }), status("h2", 5)]);
        await scoped.saveStatuses([status("h1", 10, { status: "busy" })]);

        const rows = await scoped.loadStatuses();

        expect(rows.find((row) => row.id === "h1")?.status).toBe("idle");
        expect(rows.map((row) => row.id)).toContain("h2");
    });
});

describe("sign-out and account switch", () => {
    const fill = async (cache: OfflineCache) => {
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("t", 1)]);
        await scoped.saveMessages("t", [message("m", "t", 1)]);
        await scoped.saveStatuses([status("h", 1)]);

        return scoped;
    };

    it("empties every cached table on clear", async () => {
        const { cache, database } = makeCache();

        await fill(cache);
        await cache.clear();

        for (const table of ["cached_threads", "cached_messages", "cached_statuses", "cache_meta"]) {
            // eslint-disable-next-line no-await-in-loop -- four small reads
            expect(await database.getAllAsync(`SELECT * FROM ${table}`), table).toEqual([]);
        }
    });

    it("refuses a save from a screen of the account that just signed out", async () => {
        const { cache } = makeCache();
        const scoped = await fill(cache);

        await cache.clear();
        await scoped.saveThreads([thread("late", 99)]);
        await scoped.saveMessages("t", [message("late", "t", 99)]);

        const next = await owned(cache, "u2");

        expect(await next.loadThreads()).toEqual([]);
        expect(await next.loadMessages("t")).toEqual([]);
    });

    it("empties the cache when a different account binds, and keeps it for the same one", async () => {
        const { cache } = makeCache();
        const scoped = await fill(cache);

        await cache.bindOwner("u1");
        expect(await scoped.loadThreads()).toHaveLength(1);

        await cache.bindOwner("u2");

        const second = await owned(cache, "u2");

        expect(await second.loadThreads()).toEqual([]);
        expect(await scoped.loadThreads()).toEqual([]);
    });

    it("reads nothing for a scope other than the bound account", async () => {
        const { cache } = makeCache();

        await fill(cache);

        expect(await cache.forOwner("someone-else").loadThreads()).toEqual([]);
    });
});

describe("recent searches", () => {
    const search = (query: string): RecentSearch => {
        return { query, type: "threads" };
    };

    it("counts two changes made at once, and keeps them for the same account", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await Promise.all([
            scoped.changeRecentSearches((searches) => addRecentSearch(searches, search("budget"))),
            scoped.changeRecentSearches((searches) => addRecentSearch(searches, search("launch"))),
        ]);
        await cache.bindOwner("u1");

        expect(await scoped.changeRecentSearches((searches) => searches)).toEqual([search("launch"), search("budget")]);
    });

    it("go with a sign-out, and a search from the old account's screen is not kept", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.changeRecentSearches(() => [search("budget")]);
        await cache.clear();
        await scoped.changeRecentSearches(() => [search("late")]);

        // The same account again: binding another one would empty the file by itself.
        const next = await owned(cache);

        expect(await next.changeRecentSearches((searches) => searches)).toEqual([]);
    });
});

describe("leaving nothing behind in the file", () => {
    it("overwrites deleted rows and compacts the file when it is cleared", async () => {
        const database = createTestDatabase();
        const executed: string[] = [];
        const recording = {
            ...database,
            execAsync: async (source: string) => {
                executed.push(source.trim());
                await database.execAsync(source);
            },
        };
        const cache = createOfflineCache(recording);

        await cache.bindOwner("user-a");

        const [secureDelete] = await database.getAllAsync<{ secure_delete: number }>("PRAGMA secure_delete");

        expect(secureDelete?.secure_delete).toBe(1);

        await cache.clear();

        expect(executed).toEqual(expect.arrayContaining(["VACUUM", "VACUUM kept"]));
        database.close();
    });
});

describe("schema setup", () => {
    it("tries again after a failed setup instead of failing every later call, clear() included", async () => {
        const database = createTestDatabase();
        let failures = 1;
        const flaky = {
            ...database,
            execAsync: async (source: string) => {
                if (failures > 0) {
                    failures -= 1;

                    throw new Error("disk I/O error");
                }

                await database.execAsync(source);
            },
        };

        open.push(database);

        const cache = createOfflineCache(flaky);

        await expect(cache.bindOwner("u1")).rejects.toThrow("disk I/O error");
        await expect(cache.clear()).resolves.toBeUndefined();
        await cache.bindOwner("u1");

        const scoped = cache.forOwner("u1");

        await scoped.saveThreads([thread("a", 10)]);

        expect(await scoped.loadThreads()).toHaveLength(1);
    });

    it("recreates the tables when the file was written by another schema version", async () => {
        const database = createTestDatabase();

        open.push(database);
        await database.execAsync("CREATE TABLE cached_threads (id TEXT PRIMARY KEY NOT NULL, headline TEXT); INSERT INTO cached_threads VALUES ('old', 'x');");

        const cache = createOfflineCache(database);

        await cache.bindOwner("u1");

        const scoped = cache.forOwner("u1");

        await scoped.saveThreads([thread("a", 10)]);

        const listed = await scoped.loadThreads();

        expect(listed.map((row) => row.id)).toEqual(["a"]);
    });

    it("keeps the rows of a file whose schema version matches", async () => {
        const database = createTestDatabase();

        open.push(database);

        const first = createOfflineCache(database);

        await first.bindOwner("u1");
        await first.forOwner("u1").saveThreads([thread("a", 10)]);

        const second = createOfflineCache(database);

        await second.bindOwner("u1");

        expect(await second.forOwner("u1").loadThreads()).toHaveLength(1);
    });
});

describe("read-only by construction", () => {
    it("holds only read tables, and what waits for its person: no table of writes the app sends later", async () => {
        const { cache, database } = makeCache();

        await cache.bindOwner("u1");

        const rows = await database.getAllAsync<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");

        expect(rows.map((row) => row.name)).toEqual(["cache_meta", "cached_collections", "cached_messages", "cached_statuses", "cached_threads"]);

        const kept = await database.getAllAsync<{ name: string }>("SELECT name FROM kept.sqlite_master WHERE type = 'table' ORDER BY name");

        expect(kept.map((row) => row.name)).toEqual(["chat_drafts", "kept_meta", "unsent_prompts"]);
    });
});

describe("whose message a saved one is", () => {
    it("is the person's own only when it was saved so", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveMessages("t1", [message("m1", "t1", 1, { ownText: "Why?" }), message("m2", "t1", 2)]);

        const saved = await scoped.loadMessages("t1");

        expect(saved.map((row) => row.ownText)).toStrictEqual(["Why?", undefined]);
    });

    it("keeps the messages of a version-eight file, as not known to be the person's until a read says so", async () => {
        const database = createTestDatabase();

        open.push(database);

        const before = await owned(createOfflineCache(database));

        await before.saveMessages("t1", [message("m1", "t1", 5, { ownText: "Why?" })], { syncedAt: 100 });
        await database.execAsync("ALTER TABLE cached_messages DROP COLUMN own_text; PRAGMA user_version = 8");

        const after = await owned(createOfflineCache(database));
        const [kept] = await after.loadMessages("t1");

        expect(kept?.id).toBe("m1");
        expect(kept?.ownText).toBeUndefined();

        await after.saveMessages("t1", [message("m1", "t1", 5, { ownText: "Why?" })], { syncedAt: 200 });

        const [read] = await after.loadMessages("t1");

        expect(read?.ownText).toBe("Why?");
    });
});

describe("the version-one cache", () => {
    /** A database with the tables an installed version-one app left behind: no share text column yet. */
    const openVersionOneDatabase = async () => {
        const database = createTestDatabase();

        open.push(database);
        await database.execAsync(`
            CREATE TABLE cached_threads (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, runner TEXT, updated_at INTEGER NOT NULL, synced_at INTEGER NOT NULL);
            CREATE TABLE cached_messages (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, synced_at INTEGER NOT NULL);
            CREATE INDEX cached_messages_by_thread ON cached_messages (thread_id, created_at);
            PRAGMA user_version = 1;
        `);

        return database;
    };

    it("keeps the saved chats when it is opened, and their messages have no share text until a read replaces them", async () => {
        const database = await openVersionOneDatabase();

        await database.runAsync("INSERT INTO cached_threads (id, title, status, runner, updated_at, synced_at) VALUES (?, ?, ?, ?, ?, ?)", ["t1", "Saved chat", "finish", null, 10, 10]);
        await database.runAsync("INSERT INTO cached_messages (id, thread_id, role, text, status, created_at, updated_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["m1", "t1", "assistant", "Saved reply", "success", 5, 5, 10]);

        const cache = createOfflineCache(database, { now: () => 1000 });
        const scoped = await owned(cache);

        const threads = await scoped.loadThreads();
        const messages = await scoped.loadMessages("t1");
        const [version] = await database.getAllAsync<{ user_version: number }>("PRAGMA user_version");

        expect(threads.map((row) => row.title)).toEqual(["Saved chat"]);
        expect(messages.map((row) => row.text)).toEqual(["Saved reply"]);
        expect(messages[0]?.shareText).toBe("");
        expect(version?.user_version).toBe(9);
        // The chat state columns were added on the way up: the chat reads as uncollected.
        expect(threads[0]?.collectionId).toBeUndefined();
    });

    it("keeps a newer empty share text against an older copy that has text", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveMessages("t1", [message("m1", "t1", 5, { shareText: "", text: "", updatedAt: 2 })], { syncedAt: 100 });
        await scoped.saveMessages("t1", [message("m1", "t1", 5, { shareText: "old text", text: "old text", updatedAt: 1 })], { syncedAt: 200 });

        const [saved] = await scoped.loadMessages("t1");

        expect(saved?.shareText).toBe("");
    });

    it("takes the share text from a live read even when the device clock has moved back past the saved stamp", async () => {
        const database = await openVersionOneDatabase();

        await database.runAsync("INSERT INTO cached_threads (id, title, status, runner, updated_at, synced_at) VALUES (?, ?, ?, ?, ?, ?)", ["t1", "Saved chat", "finish", null, 10, 10]);
        // Saved long after the clock was last right, so the stamp is later than any read made now.
        await database.runAsync("INSERT INTO cached_messages (id, thread_id, role, text, status, created_at, updated_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["m1", "t1", "assistant", "Saved reply", "success", 5, 5, 900]);

        const cache = createOfflineCache(database, { now: () => 100 });
        const scoped = await owned(cache);

        await scoped.saveMessages("t1", [message("m1", "t1", 5, { shareText: "Saved reply", text: "Saved reply", updatedAt: 5 })], { syncedAt: 100 });

        const [saved] = await scoped.loadMessages("t1");

        expect(saved?.shareText).toBe("Saved reply");
    });
});

describe("message read stamps", () => {
    it("keeps a refresh's newer copy that lands after an older-page save of the same message", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        // A refresh starts at 100. Meanwhile an older-page read (started at 200) saves the run on screen: the message on
        // screen came from a read at 50, the older page's rows from the read at 200.
        await scoped.saveMessages("t", [{ ...message("m", "t", 5, { text: "partial" }), syncedAt: 50 }, { ...message("o", "t", 1), syncedAt: 200 }], { syncedAt: 200 });
        // The refresh lands with the finished reply.
        await scoped.saveMessages("t", [message("m", "t", 5, { text: "complete reply" })], { syncedAt: 100 });

        const rows = await scoped.loadMessages("t");

        expect(rows.find((row) => row.id === "m")).toMatchObject({ syncedAt: 100, text: "complete reply" });
        expect(rows.find((row) => row.id === "o")?.syncedAt).toBe(200);
    });
});

describe("message writes", () => {
    /** Counts the message upserts that reach the database: each is one call across to the native side in the app. */
    const countingCache = () => {
        const made = makeCache();
        const upserts: number[] = [];
        const { runAsync } = made.database;

        made.database.runAsync = async (source, params = []) => {
            if (source.trimStart().startsWith("INSERT INTO cached_messages")) {
                upserts.push(params.length);
            }

            await runAsync(source, params);
        };

        return { ...made, upserts };
    };

    it("saves a read's messages in one statement, not one per row", async () => {
        const { cache, upserts } = countingCache();
        const scoped = await owned(cache);
        const messages = Array.from({ length: MAX_MESSAGES_PER_THREAD }, (_, index) => message(`m${index}`, "t", index + 1));

        await scoped.saveMessages("t", messages);

        expect(upserts).toStrictEqual([MAX_MESSAGES_PER_THREAD * 10]);
        expect(await scoped.loadMessages("t")).toHaveLength(MAX_MESSAGES_PER_THREAD);
    });

    it("splits a very large save into statements of at most 99 rows", async () => {
        const { cache, upserts } = countingCache();
        const scoped = await owned(cache);

        await scoped.saveMessages(
            "t",
            Array.from({ length: 250 }, (_, index) => message(`m${index}`, "t", index + 1)),
        );

        expect(upserts).toStrictEqual([990, 990, 520]);
    });

    it("guards each row of one statement against its stored copy, as row-by-row saves did", async () => {
        const { cache, clock } = countingCache();
        const scoped = await owned(cache);

        clock.now = 5000;
        await scoped.saveMessages("t", [message("kept", "t", 1, { text: "newer", updatedAt: 9 }), message("old", "t", 2, { updatedAt: 1 })]);
        clock.now = 6000;
        await scoped.saveMessages("t", [message("kept", "t", 1, { text: "stale", updatedAt: 3 }), message("old", "t", 2, { text: "fresh", updatedAt: 4 })]);

        const rows = await scoped.loadMessages("t");

        expect(rows.map((row) => [row.id, row.text, row.syncedAt])).toStrictEqual([
            ["kept", "newer", 5000],
            ["old", "fresh", 6000],
        ]);
    });

    it("keeps the later copy when one save holds the same message twice", async () => {
        const { cache } = countingCache();
        const scoped = await owned(cache);

        await scoped.saveMessages("t", [message("m", "t", 1, { text: "first", updatedAt: 1 }), message("m", "t", 1, { text: "second", updatedAt: 2 })]);

        const rows = await scoped.loadMessages("t");

        expect(rows.map((row) => row.text)).toStrictEqual(["second"]);
    });
});

describe("chat state and collections", () => {
    it("saves each chat's state and reads it back", async () => {
        const { cache } = makeCache();
        const scoped = await owned(cache);

        await scoped.saveThreads([thread("a", 10, { awaitingInput: "question", collectionId: "c1", inputNeededUntil: 77, lastReplyAt: 8, lastViewedAt: 5, snoozedUntil: 99, snoozePullRequestSince: 98 }), thread("b", 5)]);

        const [first, second] = await scoped.loadThreads();

        expect(first).toMatchObject({ awaitingInput: "question", collectionId: "c1", inputNeededUntil: 77, lastReplyAt: 8, lastViewedAt: 5, snoozedUntil: 99, snoozePullRequestSince: 98 });
        expect(second?.collectionId).toBeUndefined();
        expect(second?.awaitingInput).toBeUndefined();
    });

    it("lets a later read take a chat out of its collection although the chat's own stamp did not move", async () => {
        const { cache, clock } = makeCache();
        const scoped = await owned(cache);

        clock.now = 100;
        await scoped.saveThreads([thread("a", 10, { collectionId: "c1" })]);
        clock.now = 200;
        await scoped.saveThreads([thread("a", 10)]);

        const [saved] = await scoped.loadThreads();

        expect(saved?.collectionId).toBeUndefined();
    });

    describe("unfileThreads", () => {
        it("clears the collection of the saved chats the read does not list, and only those that read is not older than", async () => {
            const { cache } = makeCache();
            const scoped = await owned(cache);

            await scoped.saveThreads([thread("listed", 1, { collectionId: "c1" }), thread("gone", 1, { collectionId: "c1" })], { syncedAt: 10 });
            await scoped.saveThreads([thread("newer", 1, { collectionId: "c1" })], { syncedAt: 300 });
            await scoped.unfileThreads(["listed"], { readStartedAt: 200 });

            const saved = await scoped.loadThreads();

            expect(saved.map((row) => [row.id, row.collectionId])).toEqual([
                ["newer", "c1"],
                ["listed", "c1"],
                ["gone", undefined],
            ]);
        });
    });

    describe("a version-two file", () => {
        it("keeps every saved chat, uncollected, and takes the new columns", async () => {
            const database = createTestDatabase();

            open.push(database);
            await database.execAsync(`
                CREATE TABLE cached_threads (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, runner TEXT, updated_at INTEGER NOT NULL, synced_at INTEGER NOT NULL);
                CREATE TABLE cached_messages (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, share_text TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, synced_at INTEGER NOT NULL);
                CREATE TABLE cache_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
                INSERT INTO cached_threads VALUES ('t1', 'Saved one', 'finish', NULL, 10, 10), ('t2', 'Saved two', 'running', 'host', 20, 20);
                INSERT INTO cache_meta VALUES ('owner', 'u1');
                PRAGMA user_version = 2;
            `);

            const cache = createOfflineCache(database, { now: () => 1000 });
            const scoped = await owned(cache);
            const saved = await scoped.loadThreads();

            expect(saved.map((row) => [row.id, row.title, row.runner, row.collectionId])).toEqual([
                ["t2", "Saved two", "host", undefined],
                ["t1", "Saved one", undefined, undefined],
            ]);

            // The new columns work on the migrated table.
            await scoped.saveThreads([thread("t1", 30, { collectionId: "c1", status: "finish" })]);

            const migrated = await scoped.loadThreads();

            expect(migrated.find((row) => row.id === "t1")?.collectionId).toBe("c1");
        });
    });

    it.each([
        ["three", 3, ""],
        ["four", 4, ", input_needed_until INTEGER"],
    ])("keeps the chats of a version-%s file and takes the columns it lacks", async (_name, version, columns) => {
        const database = createTestDatabase();

        open.push(database);
        await database.execAsync(`
            CREATE TABLE cached_threads (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, runner TEXT, updated_at INTEGER NOT NULL, synced_at INTEGER NOT NULL, awaiting_input TEXT, last_reply_at INTEGER, last_viewed_at INTEGER, snoozed_until INTEGER, collection_id TEXT${columns});
            CREATE TABLE cached_messages (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, share_text TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, synced_at INTEGER NOT NULL);
            CREATE TABLE cache_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
            INSERT INTO cached_threads (id, title, status, updated_at, synced_at, collection_id) VALUES ('t1', 'Saved one', 'finish', 10, 10, 'c1');
            INSERT INTO cache_meta VALUES ('owner', 'u1');
            PRAGMA user_version = ${String(version)};
        `);

        const scoped = await owned(createOfflineCache(database, { now: () => 1000 }));
        const [saved] = await scoped.loadThreads();

        expect(saved).toMatchObject({ collectionId: "c1", title: "Saved one" });
        expect(saved?.inputNeededUntil).toBeUndefined();

        await scoped.saveThreads([thread("t1", 30, { inputNeededUntil: 77, snoozePullRequestSince: 88 })]);

        const [taken] = await scoped.loadThreads();

        expect(taken).toMatchObject({ inputNeededUntil: 77, snoozePullRequestSince: 88 });
    });

    describe("the saved collection list", () => {
        const collection = (id: string, updatedAt: number, overrides: Partial<CachedCollection> = {}): CachedCollection => {
            return { color: "blue", id, name: `Collection ${id}`, updatedAt, ...overrides };
        };

        it("is replaced whole by a live answer, so a deleted collection is gone", async () => {
            const { cache } = makeCache();
            const scoped = await owned(cache);

            await scoped.saveCollections([collection("a", 1), collection("b", 2, { pinnedAt: 7 })], { syncedAt: 100 });
            await scoped.saveCollections([collection("b", 2, { pinnedAt: 7 })], { syncedAt: 200 });

            const rows = await scoped.loadCollections();

            expect(rows.map((row) => [row.id, row.name, row.pinnedAt, row.syncedAt])).toEqual([["b", "Collection b", 7, 200]]);
        });

        it("ignores an answer from a read that began before the saved one", async () => {
            const { cache } = makeCache();
            const scoped = await owned(cache);

            await scoped.saveCollections([collection("b", 2)], { syncedAt: 200 });
            await scoped.saveCollections([collection("a", 1), collection("b", 2)], { syncedAt: 100 });

            const kept = await scoped.loadCollections();

            expect(kept.map((row) => row.id)).toEqual(["b"]);
        });

        it("goes with the account: sign-out and another account's bind empty it", async () => {
            const { cache } = makeCache();
            const scoped = await owned(cache);

            await scoped.saveCollections([collection("a", 1)], { syncedAt: 100 });
            await cache.bindOwner("u2");

            expect(await cache.forOwner("u2").loadCollections()).toEqual([]);

            await cache.forOwner("u2").saveCollections([collection("z", 1)], { syncedAt: 300 });
            await cache.clear();
            await cache.bindOwner("u2");

            expect(await cache.forOwner("u2").loadCollections()).toEqual([]);
            // The stamp went too, so the first read of the next account is never refused as older.
            await cache.forOwner("u2").saveCollections([collection("y", 1)], { syncedAt: 50 });

            const next = await cache.forOwner("u2").loadCollections();

            expect(next.map((row) => row.id)).toEqual(["y"]);
        });
    });
});

describe("unsent drafts", () => {
    const bound = async () => {
        const made = makeCache();

        await made.cache.bindOwner("u1");

        return { ...made, scoped: made.cache.forOwner("u1") };
    };

    it("keeps a chat's unsent words with where they came from, and drops them when the box is emptied", async () => {
        const { scoped } = await bound();

        await scoped.saveDraft("t1", { draftFrom: "shellLink", text: "from a share" });
        await scoped.saveDraft("new", { text: "typed" });

        expect(await scoped.loadDraft("t1")).toEqual({ draftFrom: "shellLink", text: "from a share" });
        expect(await scoped.loadDraft("new")).toEqual({ text: "typed" });

        await scoped.saveDraft("t1", undefined);

        expect(await scoped.loadDraft("t1")).toBeUndefined();
        expect(await scoped.loadDraft("new")).toEqual({ text: "typed" });
    });

    it("reads a mark it does not know as none", async () => {
        const { database, scoped } = await bound();

        await scoped.saveDraft("t1", { text: "words" });
        await database.runAsync("UPDATE chat_drafts SET draft_from = 'bogus'");

        expect(await scoped.loadDraft("t1")).toEqual({ text: "words" });
    });

    it("forgets the draft of a chat the server refuses, locks or deletes, as it forgets the chat", async () => {
        const { scoped } = await bound();

        await scoped.saveThreads([thread("t1", 10), thread("t2", 20)]);
        await scoped.saveDraft("t1", { text: "one" });
        await scoped.saveDraft("t2", { text: "two" });
        await scoped.forgetThreads(["t1"]);

        expect(await scoped.loadDraft("t1")).toBeUndefined();
        expect(await scoped.loadDraft("t2")).toEqual({ text: "two" });

        // A complete list read that no longer holds the chat removes it the same way.
        await scoped.pruneThreads([], { readStartedAt: 1000 });

        expect(await scoped.loadDraft("t2")).toBeUndefined();
    });

    it("is emptied at sign-out and by another account's bind, and takes no save from a signed-out account", async () => {
        const { cache, scoped } = await bound();

        await scoped.saveDraft("t1", { text: "mine" });
        await cache.clear();
        await scoped.saveDraft("t1", { text: "late save" });

        await cache.bindOwner("u1");

        expect(await cache.forOwner("u1").loadDraft("t1")).toBeUndefined();

        await cache.forOwner("u1").saveDraft("t1", { text: "mine" });
        await cache.bindOwner("u2");
        await cache.bindOwner("u1");

        expect(await cache.forOwner("u1").loadDraft("t1")).toBeUndefined();
    });

    it("keeps the newest drafts only", async () => {
        const { clock, scoped } = await bound();

        for (let index = 0; index < MAX_SAVED_DRAFTS + 3; index += 1) {
            clock.now += 1;
            // eslint-disable-next-line no-await-in-loop -- the stamps must differ
            await scoped.saveDraft(`t${index}`, { text: `draft ${index}` });
        }

        expect(await scoped.loadDraft("t0")).toBeUndefined();
        expect(await scoped.loadDraft(`t${MAX_SAVED_DRAFTS + 2}`)).toEqual({ text: `draft ${MAX_SAVED_DRAFTS + 2}` });
    });

    it("asks about a chat that only a draft is left of, and not about the new chat's box", async () => {
        const { scoped } = await bound();

        await scoped.saveDraft("t1", { text: "one" });
        await scoped.saveDraft("new", { text: "two" });

        expect(await scoped.loadSavedIds()).toEqual(["t1"]);
    });

    it("keeps a version-four file's chats, and takes drafts beside them", async () => {
        const database = createTestDatabase();

        open.push(database);

        const old = createOfflineCache(database);

        await old.bindOwner("u1");
        await old.forOwner("u1").saveThreads([thread("a", 10)]);
        await database.execAsync("PRAGMA user_version = 4");

        const next = createOfflineCache(database);

        await next.bindOwner("u1");

        const scoped = next.forOwner("u1");

        await scoped.saveDraft("a", { text: "words" });

        expect(await scoped.loadThreads()).toHaveLength(1);
        expect(await scoped.loadDraft("a")).toEqual({ text: "words" });
    });
});

describe("what exists on the phone alone", () => {
    const prompt = { chatKey: "t1", createdAt: 1000, id: "p1", value: "{}" };
    const search: RecentSearch = { query: "budget", type: "threads" };
    let folder: string;

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), "neore-kept-"));
    });

    afterEach(() => {
        rmSync(folder, { force: true, recursive: true });
    });

    /** The app started on the files of this phone. */
    const start = () => {
        const database = createTestDatabase({ cacheFile: join(folder, "cache.db"), keptFile: join(folder, "kept.db") });

        return { cache: createOfflineCache(database, { now: () => 1000 }), database };
    };

    const fill = async (scoped: ScopedCache) => {
        await scoped.saveThreads([thread("t1", 10)]);
        await scoped.saveDraft("t1", { draftFrom: "shellLink", text: "words" });
        await scoped.saveUnsentPrompts({ removedIds: [], saved: [prompt] });
        await scoped.changeRecentSearches(() => [search]);
    };

    const read = async (scoped: ScopedCache) => [await scoped.loadDraft("t1"), await scoped.loadUnsentPrompts(), await scoped.changeRecentSearches((searches) => searches)];

    const filled = [{ draftFrom: "shellLink", text: "words" }, [prompt], [search]];
    const nothing = [undefined, [], []];

    /** The files as version seven left them: everything in the cache file. */
    const writeVersionSeven = async () => {
        const { cache, database } = start();

        await fill(await owned(cache));
        await database.execAsync(`
            CREATE TABLE main.chat_drafts AS SELECT * FROM kept.chat_drafts;
            CREATE TABLE main.unsent_prompts AS SELECT * FROM kept.unsent_prompts;
            INSERT INTO main.cache_meta SELECT * FROM kept.kept_meta WHERE key = 'recent_searches';
            DROP TABLE kept.chat_drafts; DROP TABLE kept.unsent_prompts; DROP TABLE kept.kept_meta;
            PRAGMA main.user_version = 7;
        `);
        database.close();
    };

    it("outlives the cache file, which the system may delete", async () => {
        const before = start();

        await fill(await owned(before.cache));
        before.database.close();
        rmSync(join(folder, "cache.db"));

        const { cache, database } = start();
        const scoped = await owned(cache);

        open.push(database);

        expect(await scoped.loadThreads()).toEqual([]);
        expect(await read(scoped)).toEqual(filled);
    });

    it("goes when another account binds after the cache file was deleted", async () => {
        const before = start();

        await fill(await owned(before.cache));
        before.database.close();
        rmSync(join(folder, "cache.db"));

        const { cache, database } = start();

        open.push(database);

        expect(await read(await owned(cache, "u2"))).toEqual(nothing);
    });

    it("goes at sign-out, also when the cache file cannot be emptied", async () => {
        const { cache, database } = start();

        open.push(database);
        await fill(await owned(cache));
        await database.execAsync("CREATE TRIGGER stop BEFORE DELETE ON cached_threads BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");

        await expect(cache.clear()).rejects.toThrow("disk I/O error");
        await expect(database.getAllAsync("SELECT 1 FROM chat_drafts UNION ALL SELECT 1 FROM unsent_prompts UNION ALL SELECT 1 FROM kept_meta")).resolves.toEqual([]);
    });

    it("moves out of a version-seven cache file once, with the saved chats staying there", async () => {
        await writeVersionSeven();

        const { cache, database } = start();
        const scoped = await owned(cache);

        open.push(database);

        expect(await read(scoped)).toEqual(filled);
        expect(await scoped.loadThreads()).toHaveLength(1);
        expect(await database.getAllAsync("SELECT name FROM main.sqlite_master WHERE name IN ('chat_drafts', 'unsent_prompts')")).toEqual([]);
        expect(await database.getAllAsync("SELECT key FROM main.cache_meta")).toEqual([{ key: "owner" }]);
    });

    describe("in a file that does not open", () => {
        const keptFile = () => join(folder, "kept.db");

        /** A run of the app that left saved chats and drafts, and ended. */
        const leaveFiles = async () => {
            const { cache, database } = start();

            await fill(await owned(cache));
            database.close();
        };

        /** What the next start of the app reads, on files that open again. */
        const readNext = async () => {
            const { cache, database } = start();

            open.push(database);

            return await read(await owned(cache));
        };

        beforeEach(async () => {
            vi.spyOn(console, "warn").mockImplementation(() => {});
            await leaveFiles();
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it.each([
            ["is no database", () => writeFileSync(join(folder, "kept.db"), "not a database at all".repeat(500))],
            [
                "has a damaged page",
                () => {
                    const bytes = readFileSync(join(folder, "kept.db"));

                    // The first page names the tables and stays whole: the file opens, and its rows do not read.
                    writeFileSync(join(folder, "kept.db"), bytes.fill("x", 4096));
                },
            ],
        ])("makes one that %s anew, and keeps the saved chats", async (_name, damage) => {
            damage();

            const { cache, database } = start();
            const scoped = await owned(cache);

            expect(await scoped.loadThreads()).toHaveLength(1);
            expect(await read(scoped)).toEqual(nothing);

            await fill(scoped);
            database.close();

            expect(await readNext()).toEqual(filled);
        });

        /** Each keeps the file from being used, and gives it back. */
        const passing = [
            [
                "is locked",
                () => {
                    const other = new DatabaseSync(keptFile());

                    other.exec("BEGIN EXCLUSIVE");

                    return () => other.close();
                },
            ],
            [
                "cannot be written",
                () => {
                    chmodSync(keptFile(), 0o444);

                    return () => chmodSync(keptFile(), 0o644);
                },
            ],
        ] as const;

        it.each(passing)("goes on without the drafts while it %s, and has them again at the next start", async (_name, hold) => {
            const giveBack = hold();
            const { cache, database } = start();
            const scoped = await owned(cache);

            expect(await scoped.loadThreads()).toHaveLength(1);
            expect(await read(scoped)).toEqual(nothing);

            await scoped.saveThreads([thread("t2", 20)]);
            await scoped.saveDraft("t2", { text: "typed meanwhile" });

            expect(await scoped.loadDraft("t2")).toEqual({ text: "typed meanwhile" });

            database.close();
            giveBack();

            expect(await readNext()).toEqual(filled);
        });

        it.each(passing)("is deleted at sign-out while it %s, with the saved chats emptied", async (_name, hold) => {
            const giveBack = hold();
            const { cache, database } = start();

            await owned(cache);
            await cache.clear();

            expect(await database.getAllAsync("SELECT id FROM cached_threads")).toEqual([]);

            database.close();
            giveBack();

            expect(await readNext()).toEqual(nothing);
        });

        it("keeps the drafts of the next account after such a sign-out", async () => {
            const giveBack = passing[0][1]();
            const { cache, database } = start();

            await owned(cache);
            await cache.clear();
            giveBack();
            await fill(await owned(cache));
            database.close();

            expect(await readNext()).toEqual(filled);
        });

        it("empties the saved chats at sign-out when its folder cannot be had, and says that the file may be left", async () => {
            const { database } = start();
            const noFolder = async () => {
                throw new Error("no folder");
            };
            const cache = createOfflineCache({ ...database, kept: { path: noFolder, remove: noFolder } });

            open.push(database);

            const scoped = await owned(cache);

            expect(await scoped.loadThreads()).toHaveLength(1);

            await expect(cache.clear()).rejects.toThrow("no folder");
            expect(await database.getAllAsync("SELECT id FROM cached_threads")).toEqual([]);
        });

        it("is deleted at sign-out also when the cache file does not open", async () => {
            const { database } = start();

            open.push(database);

            const cache = createOfflineCache({
                ...database,
                execAsync: async () => {
                    throw new Error("disk I/O error");
                },
            });

            await expect(cache.clear()).rejects.toThrow("disk I/O error");
            expect(existsSync(keptFile())).toBe(false);
        });

        it("leaves what version seven kept in the cache file there, in use, and moves it once the file opens", async () => {
            rmSync(join(folder, "cache.db"));
            rmSync(keptFile());
            await writeVersionSeven();

            const giveBack = passing[0][1]();
            const { cache, database } = start();
            const scoped = await owned(cache);

            expect(await scoped.loadDraft("t1")).toEqual(filled[0]);
            expect(await scoped.loadUnsentPrompts()).toEqual([prompt]);

            database.close();
            giveBack();

            expect(await readNext()).toEqual(filled);
        });

        it("empties what version seven kept in the cache file at sign-out too", async () => {
            rmSync(join(folder, "cache.db"));
            rmSync(keptFile());
            await writeVersionSeven();

            const giveBack = passing[0][1]();
            const { cache, database } = start();

            await owned(cache);
            await cache.clear();
            database.close();
            giveBack();

            expect(await readNext()).toEqual(nothing);
        });
    });

    it("loses nothing when the app is killed at any step of the move", async () => {
        let stopAt = 0;
        let isDone = false;

        while (!isDone) {
            // eslint-disable-next-line no-await-in-loop -- one kill after the other
            await writeVersionSeven();

            const killed = start();
            let statements = 0;
            const step = () => {
                if (statements === stopAt) {
                    throw new Error("killed");
                }

                statements += 1;
            };
            const dying = createOfflineCache({
                ...killed.database,
                execAsync: async (source) => {
                    step();
                    await killed.database.execAsync(source);
                },
                runAsync: async (source, params) => {
                    step();
                    await killed.database.runAsync(source, params);
                },
            });

            // eslint-disable-next-line no-await-in-loop -- as above
            const [outcome] = await Promise.allSettled([dying.bindOwner("u1")]);

            isDone = outcome.status === "fulfilled";
            killed.database.close();

            const { cache, database } = start();

            // eslint-disable-next-line no-await-in-loop -- as above
            expect(await read(await owned(cache)), `killed at statement ${String(stopAt)}`).toEqual(filled);

            database.close();
            rmSync(join(folder, "cache.db"));
            rmSync(join(folder, "kept.db"));
            stopAt += 1;
        }
    });
});
