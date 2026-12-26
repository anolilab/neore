/** Chats deleted elsewhere leave this phone: against the real cache, with the server's answer played. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createOfflineCache } from "@/offline/cache";
import { createTestDatabase } from "@/offline/test-database";

import { forgetDeletedChats, forgetGoneChats, forgetUnlistedGoneChats } from "./gone-chats";
import { returnedPrompts } from "./returned-prompts";

const { forgetLastThread } = vi.hoisted(() => {
    return { forgetLastThread: vi.fn(async (_chat: { threadId: string; userId: string }) => {}) };
});

// eslint-disable-next-line no-restricted-syntax -- the phone's key store is a native module
vi.mock(import("./last-thread-store"), () => ({ forgetLastThread } as never));

const setUp = async () => {
    const database = createTestDatabase();
    const offline = createOfflineCache(database);

    await offline.bindOwner("u1");

    const cache = offline.forOwner("u1");

    for (const [index, threadId] of ["listed", "gone", "locked", "kept"].entries()) {
        // eslint-disable-next-line no-await-in-loop -- one chat after the other
        await cache.saveThreads([{ id: threadId, status: "finish", title: threadId, updatedAt: index }]);
        // eslint-disable-next-line no-await-in-loop -- as above
        await cache.saveMessages(threadId, [{ createdAt: 1, id: `m-${threadId}`, role: "user", shareText: "", status: "success", text: "private", threadId }]);
    }

    const query = vi.fn(async (_reference: unknown, _args: { threadIds: string[] }) => {
        return { gone: ["gone"], hidden: ["locked"] };
    });

    return { cache, client: { query } as never, database, query };
};

describe("chats deleted elsewhere", () => {
    let phone: Awaited<ReturnType<typeof setUp>>;

    beforeEach(async () => {
        phone = await setUp();
        forgetLastThread.mockClear();
        returnedPrompts.clear();
    });

    afterEach(() => {
        phone.database.close();
    });

    it("are asked about when a list read did not hold them, and leave with their messages", async () => {
        const { cache, client, query } = phone;

        await expect(forgetUnlistedGoneChats(client, { cache, userId: "u1" }, ["listed"])).resolves.toEqual(["gone"]);

        expect(query.mock.calls[0]?.[1].threadIds.toSorted((a, b) => a.localeCompare(b))).toEqual(["gone", "kept", "locked"]);
        expect(await cache.loadMessages("gone")).toEqual([]);
        expect(await cache.loadMessages("locked")).toEqual([]);
        expect(await cache.loadMessages("kept")).toHaveLength(1);
        expect(await cache.loadMessages("listed")).toHaveLength(1);
        expect(forgetLastThread).toHaveBeenCalledWith({ threadId: "gone", userId: "u1" });
    });

    it("stay refused when they are deleted, and only until they are read again when they are locked", async () => {
        const { cache, client } = phone;

        await forgetGoneChats(client, { cache, userId: "u1" }, ["gone", "locked"]);

        returnedPrompts.allow("gone", Date.now() + 1000);
        returnedPrompts.allow("locked", Date.now() + 1000);

        expect(returnedPrompts.isRefused("gone")).toBe(true);
        expect(returnedPrompts.isRefused("locked")).toBe(false);
    });

    it("stay as they are when the server cannot be asked, and nothing is asked with nothing to ask about", async () => {
        const { cache, client, query } = phone;

        query.mockRejectedValueOnce(new Error("offline"));

        await expect(forgetUnlistedGoneChats(client, { cache, userId: "u1" }, [])).rejects.toThrow("offline");
        expect(await cache.loadMessages("gone")).toHaveLength(1);

        query.mockClear();

        await expect(forgetUnlistedGoneChats(client, { cache, userId: "u1" }, ["listed", "gone", "locked", "kept"])).resolves.toEqual([]);
        expect(query).not.toHaveBeenCalled();
    });

    it("are refused and forgotten elsewhere even when the saved copy cannot be deleted", async () => {
        const forgetThreads = vi.fn(async () => {
            throw new Error("disk");
        });

        await forgetDeletedChats({ cache: { ...phone.cache, forgetThreads }, userId: "u1" }, ["gone"]);

        expect(returnedPrompts.isRefused("gone")).toBe(true);
        expect(forgetLastThread).toHaveBeenCalledTimes(1);
    });
});
