import { afterEach, describe, expect, it } from "vitest";

import { createOfflineCache } from "./cache";
import { canReadOnNetwork, createReadAhead, READ_AHEAD_MAX, READ_AHEAD_WINDOW } from "./read-ahead";
import { createTestDatabase } from "./test-database";
import type { MessageRow, ThreadRow } from "./types";

const open: { close: () => void }[] = [];

/** Every thread of `rows` is saved by the list, as a list read leaves it. */
const setup = async (rows: ThreadRow[] = []) => {
    const database = createTestDatabase();

    open.push(database);

    const cache = createOfflineCache(database);

    await cache.bindOwner("u1");

    const scoped = cache.forOwner("u1");

    await scoped.saveThreads(rows, { syncedAt: 1 });

    return scoped;
};

afterEach(() => {
    for (const database of open) {
        database.close();
    }

    open.length = 0;
});

const LIST_READ_AT = 1000;

/** A finished chat with a reply nobody has looked at, as a live read of the list gives it. */
const unread = (id: string, overrides: Partial<ThreadRow> = {}): ThreadRow => {
    return { id, lastReplyAt: 500, lastViewedAt: 100, status: "finish", syncedAt: LIST_READ_AT, title: `Chat ${id}`, updatedAt: 500, ...overrides };
};

const message = (threadId: string, id: string, createdAt: number, syncedAt: number, text = `text ${id}`): MessageRow => {
    return { createdAt, id, role: "assistant", shareText: text, status: "success", syncedAt, text, threadId, updatedAt: createdAt };
};

/** Chats in the order of the list, the first the most recent. */
const ranked = (...ids: string[]): ThreadRow[] => ids.map((id, index) => unread(id, { updatedAt: 500 - index }));

/** The same rows as a later live read of the list gives them. */
const reread = (rows: ThreadRow[], at: number): ThreadRow[] =>
    rows.map((row) => {
        return { ...row, syncedAt: at };
    });

/** What the cache is told to save as a copy made at `syncedAt`: a row of a read carries no stamp of its own. */
const copy = (row: MessageRow): Omit<MessageRow, "syncedAt"> => {
    return { createdAt: row.createdAt, id: row.id, role: row.role, shareText: row.shareText, status: row.status, text: row.text, threadId: row.threadId, updatedAt: row.updatedAt };
};

const textsOf = async (cache: Awaited<ReturnType<typeof setup>>, threadId: string): Promise<string[]> => {
    const rows = await cache.loadMessages(threadId);

    return rows.map(({ text }) => text);
};

const idsOf = async (cache: Awaited<ReturnType<typeof setup>>): Promise<string[]> => {
    const rows = await cache.loadThreads();

    return rows.map(({ id }) => id);
};

const deferred = () => {
    let release = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });

    return { promise, release };
};

/** Everything here waits on microtasks only, so a fixed number of turns lets a pass get as far as it can. */
const settle = async () => {
    for (let turn = 0; turn < 50; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- each turn lets the next step of the read run
        await Promise.resolve();
    }
};

interface Served {
    /** The chats asked for, in order, with the time each read began. */
    asked: { startedAt: number; threadId: string }[];
    inFlight: number;
    maxInFlight: number;
}

/** A read-ahead over `cache` whose server answers `pages` (a chat with none has no page: its read fails as a lost connection). */
const build = (
    cache: Awaited<ReturnType<typeof setup>>,
    {
        canRead = () => true,
        hold,
        isRefused,
        onRefusal,
        onRefused,
        pages = {},
    }: {
        canRead?: () => boolean;
        hold?: () => Promise<void> | undefined;
        isRefused?: (threadId: string) => boolean;
        onRefusal?: (threadId: string) => void;
        onRefused?: (threadId: string) => void;
        pages?: Record<string, MessageRow[] | "locked" | "offline">;
    } = {},
) => {
    const served: Served = { asked: [], inFlight: 0, maxInFlight: 0 };
    let clock = 5000;
    const readAhead = createReadAhead({
        cache,
        canRead,
        fetchRows: async (threadId, startedAt) => {
            served.asked.push({ startedAt, threadId });
            served.inFlight += 1;
            served.maxInFlight = Math.max(served.maxInFlight, served.inFlight);

            try {
                await hold?.();

                const page = pages[threadId] ?? "offline";

                if (page === "offline") {
                    throw new TypeError("Network request failed");
                }

                if (page === "locked") {
                    throw Object.assign(new Error("This chat is locked."), { code: "FORBIDDEN", data: { code: "THREAD_LOCKED" } });
                }

                return { olderCursor: "older", rows: page.map((row) => {
                    return { ...row, syncedAt: startedAt };
                }) };
            } finally {
                served.inFlight -= 1;
            }
        },
        isRefused,
        now: () => {
            clock += 1;

            return clock;
        },
        onRefusal,
        onRefused,
    });

    return { readAhead, served };
};

const pagesOf = (...ids: string[]): Record<string, MessageRow[]> => Object.fromEntries(ids.map((id) => [id, [message(id, `${id}-1`, 10, 0, `Reply of ${id}`)]]));

describe("which chats are read ahead", () => {
    it("reads the newest page of a finished, unread chat and saves it", async () => {
        const cache = await setup([unread("t1")]);
        const { readAhead, served } = build(cache, { pages: pagesOf("t1") });

        await readAhead.afterListRead([unread("t1")], LIST_READ_AT);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["t1"]);
        expect(await textsOf(cache, "t1")).toEqual(["Reply of t1"]);
    });

    it("leaves out a running chat, one that waits for the person, an errored one, a read one, a snoozed one, an archived one and a locked one", async () => {
        const rows = [
            unread("running", { status: "running" }),
            unread("asking", { awaitingInput: "approval" }),
            unread("errored", { status: "error" }),
            unread("read", { lastViewedAt: 600 }),
            unread("snoozed", { snoozedUntil: 9_999_999_999_999 }),
            unread("archived", { status: "archived" }),
            unread("locked", { isLocked: true }),
            unread("waiting", { inputNeededUntil: 9_999_999_999_999 }),
            unread("ok"),
        ];
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, { pages: pagesOf("ok") });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["ok"]);
    });

    it("leaves out a chat the last list read did not bring, whose row is only the saved copy", async () => {
        const rows = [unread("saved", { syncedAt: LIST_READ_AT - 1 })];
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, { pages: pagesOf("saved") });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked).toEqual([]);
    });

    it("reads only chats near the top of the list, newest first", async () => {
        const rows = Array.from({ length: READ_AHEAD_WINDOW + 2 }, (_, index) => unread(`t${String(index)}`, { lastReplyAt: 500, updatedAt: 1000 - index }));
        // The two oldest are unread too, and are never reached.
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, { pages: pagesOf(...rows.map(({ id }) => id)) });

        await readAhead.afterListRead(rows.toReversed(), LIST_READ_AT);

        const asked = served.asked.map(({ threadId }) => threadId);

        expect(asked).toEqual(["t0", "t1", "t2"]);
        expect(asked).not.toContain(`t${String(READ_AHEAD_WINDOW)}`);
    });

    it("does not reach past the window for a chat when the ones before it are read", async () => {
        const rows = [...Array.from({ length: READ_AHEAD_WINDOW }, (_, index) => unread(`r${String(index)}`, { lastViewedAt: 900, updatedAt: 2000 - index })), unread("far", { updatedAt: 100 })];
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, { pages: pagesOf("far") });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked).toEqual([]);
    });
});

describe("how many, and how", () => {
    it("reads at most three chats per list read, one after the other", async () => {
        const rows = ["a", "b", "c", "d", "e"].map((id, index) => unread(id, { updatedAt: 500 - index }));
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, {
            hold: async () => {
                await settle();
            },
            pages: pagesOf("a", "b", "c", "d", "e"),
        });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(READ_AHEAD_MAX).toBe(3);
        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a", "b", "c"]);
        expect(served.maxInFlight).toBe(1);
    });

    it("skips a chat whose saved copy is already current and reads the next one instead", async () => {
        const rows = [unread("current", { updatedAt: 500 }), unread("stale", { updatedAt: 400 })];
        const cache = await setup(rows);

        await cache.saveMessages("current", [copy(message("current", "c1", 10, 0))], { syncedAt: 600 });
        await cache.saveMessages("stale", [copy(message("stale", "s1", 10, 0))], { syncedAt: 300 });

        const { readAhead, served } = build(cache, { pages: pagesOf("current", "stale") });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["stale"]);
    });

    it("reads a chat again when it changed after the copy that was saved", async () => {
        const rows = [unread("t1", { lastReplyAt: 700, updatedAt: 700 })];
        const cache = await setup(rows);

        await cache.saveMessages("t1", [copy(message("t1", "m1", 10, 0))], { syncedAt: 600 });

        const { readAhead, served } = build(cache, { pages: { t1: [message("t1", "m1", 10, 0), message("t1", "m2", 20, 0, "A newer reply")] } });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["t1"]);
        expect(await textsOf(cache, "t1")).toContain("A newer reply");
    });

    it("stamps the rows with the moment the read started", async () => {
        const cache = await setup([unread("t1")]);
        const { readAhead, served } = build(cache, { pages: pagesOf("t1") });

        await readAhead.afterListRead([unread("t1")], LIST_READ_AT);

        const [asked] = served.asked;
        const [saved] = await cache.loadMessages("t1");

        expect(saved?.syncedAt).toBe(asked?.startedAt);
    });
});

describe("a second list read with the same content", () => {
    it("reads nothing more once the chats were read", async () => {
        const rows = ranked("a", "b");
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, { pages: pagesOf("a", "b") });

        await readAhead.afterListRead(rows, LIST_READ_AT);
        await readAhead.afterListRead(reread(rows, LIST_READ_AT + 6000), LIST_READ_AT + 6000);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a", "b"]);
    });

    it("does not start a second pass while the first is still reading", async () => {
        const rows = ranked("a", "b");
        const cache = await setup(rows);
        const gate = deferred();
        const { readAhead, served } = build(cache, { hold: async () => await gate.promise, pages: pagesOf("a", "b") });
        const first = readAhead.afterListRead(rows, LIST_READ_AT);

        await settle();
        await readAhead.afterListRead(reread(rows, LIST_READ_AT + 6000), LIST_READ_AT + 6000);
        gate.release();
        await first;

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a", "b"]);
        expect(served.maxInFlight).toBe(1);
    });

    it("reads a chat that changed since, and only that one", async () => {
        const rows = ranked("a", "b");
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, { pages: pagesOf("a", "b") });

        await readAhead.afterListRead(rows, LIST_READ_AT);
        await readAhead.afterListRead(reread([rows[0] as ThreadRow, { ...(rows[1] as ThreadRow), lastReplyAt: 9000, updatedAt: 9000 }], LIST_READ_AT + 6000), LIST_READ_AT + 6000);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a", "b", "b"]);
    });
});

describe("when a read fails", () => {
    it("stops the pass at a lost connection, and the next list read tries again", async () => {
        const rows = ranked("a", "b");
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, { pages: pagesOf("b") });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a"]);

        await readAhead.afterListRead(reread(rows, LIST_READ_AT + 6000), LIST_READ_AT + 6000);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a", "a"]);
    });
});

describe("what a person does comes first", () => {
    it("drops the read in flight when a chat is tapped, saves nothing of it and reads no more", async () => {
        const rows = ranked("a", "b");
        const cache = await setup(rows);
        const gate = deferred();
        const { readAhead, served } = build(cache, { hold: async () => await gate.promise, pages: pagesOf("a", "b") });
        const running = readAhead.afterListRead(rows, LIST_READ_AT);

        await settle();
        readAhead.giveWay();
        gate.release();
        await running;

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a"]);
        expect(await cache.loadMessages("a")).toEqual([]);
    });

    it("reads again at the next list read after a tap", async () => {
        const rows = [unread("a")];
        const cache = await setup(rows);
        const gate = deferred();
        const { readAhead, served } = build(cache, { hold: async () => await gate.promise, pages: pagesOf("a") });
        const running = readAhead.afterListRead(rows, LIST_READ_AT);

        await settle();
        readAhead.giveWay();
        gate.release();
        await running;
        await readAhead.afterListRead(reread(rows, LIST_READ_AT + 6000), LIST_READ_AT + 6000);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a", "a"]);
        expect(await textsOf(cache, "a")).toEqual(["Reply of a"]);
    });

    it("reads nothing while the app is not in front, offline or on a metered network", async () => {
        const rows = [unread("a")];
        const cache = await setup(rows);
        const { readAhead, served } = build(cache, { canRead: () => false, pages: pagesOf("a") });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked).toEqual([]);
    });

    it("stops between two chats when the app leaves the front", async () => {
        const rows = ranked("a", "b");
        const cache = await setup(rows);
        let isAllowed = true;
        const { readAhead, served } = build(cache, {
            canRead: () => isAllowed,
            hold: async () => {
                isAllowed = false;
            },
            pages: pagesOf("a", "b"),
        });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a"]);
    });

    it("reads nothing once it is stopped, and saves nothing of a read still out (sign-out, another account)", async () => {
        const rows = ranked("a", "b");
        const cache = await setup(rows);
        const gate = deferred();
        const { readAhead, served } = build(cache, { hold: async () => await gate.promise, pages: pagesOf("a", "b") });
        const running = readAhead.afterListRead(rows, LIST_READ_AT);

        await settle();
        readAhead.stop();
        gate.release();
        await running;
        await readAhead.afterListRead(reread(rows, LIST_READ_AT + 6000), LIST_READ_AT + 6000);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["a"]);
        expect(await cache.loadMessages("a")).toEqual([]);
    });
});

describe("the rules of the offline copy", () => {
    it("forgets a chat the server refuses, as the chat screen does, and says so before the copy is dropped", async () => {
        const rows = [unread("t1")];
        const cache = await setup(rows);
        const told: string[] = [];

        await cache.saveMessages("t1", [copy(message("t1", "m1", 10, 0, "Old words"))], { syncedAt: 1 });

        const { readAhead } = build(cache, {
            onRefusal: (threadId) => {
                told.push(`refusal ${threadId}`);
            },
            onRefused: (threadId) => {
                told.push(`refused ${threadId}`);
            },
            pages: { t1: "locked" },
        });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(told).toEqual(["refusal t1", "refused t1"]);
        expect(await cache.loadMessages("t1")).toEqual([]);
        expect(await idsOf(cache)).not.toContain("t1");
    });

    it("does not read a chat already refused, and does not save a page of one refused while it was read", async () => {
        const rows = [unread("old"), unread("new")];
        const cache = await setup(rows);
        const refused = new Set(["old"]);
        const { readAhead, served } = build(cache, {
            hold: async () => {
                refused.add("new");
            },
            isRefused: (threadId) => refused.has(threadId),
            pages: pagesOf("old", "new"),
        });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["new"]);
        expect(await cache.loadMessages("new")).toEqual([]);
    });

    it("saves nothing of a chat outside the newest chats the cache keeps messages for", async () => {
        const rows = Array.from({ length: 22 }, (_, index) => unread(`t${String(index)}`, { lastViewedAt: 900, updatedAt: 2000 - index }));
        const cache = await setup([...rows, unread("old", { updatedAt: 1 })]);
        const { readAhead, served } = build(cache, { pages: pagesOf("old") });

        await readAhead.afterListRead([unread("old", { updatedAt: 1 })], LIST_READ_AT);

        expect(served.asked.map(({ threadId }) => threadId)).toEqual(["old"]);
        expect(await cache.loadMessages("old")).toEqual([]);
    });

    it("does not save a page that leaves a hole in the copy already saved, and does save one that joins it", async () => {
        const rows = [unread("hole", { updatedAt: 500 }), unread("joins", { updatedAt: 400 })];
        const cache = await setup(rows);

        await cache.saveMessages("hole", [copy(message("hole", "h1", 10, 0, "Old one")), copy(message("hole", "h2", 20, 0, "Old two"))], { syncedAt: 1 });
        await cache.saveMessages("joins", [copy(message("joins", "j1", 10, 0, "Old one")), copy(message("joins", "j2", 20, 0, "Old two"))], { syncedAt: 1 });

        const { readAhead } = build(cache, {
            pages: {
                hole: [message("hole", "h50", 500, 0, "Much later"), message("hole", "h51", 510, 0, "Latest")],
                joins: [message("joins", "j2", 20, 0, "Old two"), message("joins", "j3", 30, 0, "New reply")],
            },
        });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(await textsOf(cache, "hole")).toEqual(["Old one", "Old two"]);
        expect(await textsOf(cache, "joins")).toEqual(["Old one", "Old two", "New reply"]);
    });

    it("leaves the chat's row in the list as it was: nothing marks it read or moves it", async () => {
        const rows = [unread("t1")];
        const cache = await setup(rows);
        const before = await cache.loadThreads();
        const { readAhead } = build(cache, { pages: pagesOf("t1") });

        await readAhead.afterListRead(rows, LIST_READ_AT);

        expect(await cache.loadThreads()).toEqual(before);
    });
});

describe("the network it may read on", () => {
    it.each([
        ["WIFI", true],
        ["ETHERNET", true],
        ["CELLULAR", false],
        ["VPN", false],
        ["UNKNOWN", false],
        ["NONE", false],
        [undefined, false],
    ])("on %s: %s", (type, expected) => {
        expect(canReadOnNetwork({ isConnected: type !== undefined && type !== "NONE", type })).toBe(expected);
    });

    it("reads nothing while the device says it is not connected", () => {
        expect(canReadOnNetwork({ isConnected: false, type: "WIFI" })).toBe(false);
    });
});
