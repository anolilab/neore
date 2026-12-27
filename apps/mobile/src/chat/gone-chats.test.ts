/** Chats deleted elsewhere leave this phone: against the real cache, with the server's answer played. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createOfflineCache } from "@/offline/cache";
import { createTestDatabase } from "@/offline/test-database";

import { forgetDeletedChats, forgetGoneChats, forgetUnlistedGoneChats } from "./gone-chats";
import { returnedPrompts } from "./returned-prompts";
import { giveBack } from "./test-returned-prompt";
import { unsentKeeper } from "./unsent-keeper";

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

    /** Where the server saved the sends whose answer was lost, by their `clientMessageId`. */
    const saved: Record<string, { outcome: string; threadId?: string }> = {};
    const query = vi.fn(async (_reference: unknown, { clientMessageId, threadIds = [] }: { clientMessageId?: string; threadIds?: string[] }) => {
        if (clientMessageId !== undefined) {
            return saved[clientMessageId] ?? { outcome: "none" };
        }

        return { gone: threadIds.filter((id) => id === "gone"), hidden: threadIds.filter((id) => id === "locked") };
    });

    return { cache, client: { query } as never, database, query, saved };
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

        expect(query.mock.calls[0]?.[1].threadIds?.toSorted((a, b) => a.localeCompare(b))).toEqual(["gone", "kept", "locked"]);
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

    it("are asked about in several calls when the phone holds more than one takes", async () => {
        const { cache, client, query } = phone;
        const many = Array.from({ length: 450 }, (_, index) => `chat-${String(index)}`);

        await expect(forgetGoneChats(client, { cache, userId: "u1" }, [...many, "gone"])).resolves.toEqual(["gone"]);

        const sizes = query.mock.calls.map(([, args]) => args.threadIds?.length ?? 0);

        expect(Math.max(...sizes)).toBeLessThanOrEqual(400);
        expect(query.mock.calls.flatMap(([, args]) => args.threadIds)).toHaveLength(451);
    });

    describe("with a message that did not go out", () => {
        const keeping = { stop: () => {} };
        const onPhone = async () => {
            const rows = await phone.cache.loadUnsentPrompts();

            return rows.map(({ value }) => (JSON.parse(value) as { prompt: string }).prompt);
        };

        beforeEach(async () => {
            const keeper = unsentKeeper.bind(Promise.resolve(phone.cache));

            keeping.stop = keeper.stop;
            await keeper.started;
        });

        afterEach(() => {
            keeping.stop();
        });

        it("take it along, also when it is all this phone has of them", async () => {
            const { cache, client } = phone;

            await cache.forgetThreads(["gone", "locked"]);
            giveBack(returnedPrompts, "gone", { clientMessageId: "a", prompt: "In the deleted chat", threadId: "gone" });
            giveBack(returnedPrompts, "new:1", { clientMessageId: "b", mayHaveBeenSent: true, prompt: "Saved in the locked chat", savedThreadId: "locked" });
            giveBack(returnedPrompts, "kept", { clientMessageId: "c", prompt: "In a chat that stays", threadId: "kept" });
            await unsentKeeper.whenWritten();
            expect(await onPhone()).toHaveLength(3);

            await forgetUnlistedGoneChats(client, { cache, userId: "u1" }, ["listed"]);
            await unsentKeeper.whenWritten();

            expect(returnedPrompts.entries().map(({ item }) => item.prompt)).toEqual(["In a chat that stays"]);
            expect(await onPhone()).toEqual(["In a chat that stays"]);
        });

        it.each([
            ["locked", { outcome: "locked", threadId: "t7" }],
            ["in the trash", { outcome: "trashed", threadId: "t7" }],
            ["deleted", { outcome: "gone", threadId: "t7" }],
            ["deleted for good, which leaves no id of it", { outcome: "gone", threadId: "" }],
        ])("take a new chat's message whose answer was lost, once the chat it was saved into is %s", async (_case, answer) => {
            const { cache, client, saved } = phone;

            saved.lost = answer;
            giveBack(returnedPrompts, "new:1", { clientMessageId: "lost", mayHaveBeenSent: true, prompt: "Private by now" });
            giveBack(returnedPrompts, "new:2", { clientMessageId: "never-saved", mayHaveBeenSent: true, prompt: "Never arrived" });

            await forgetUnlistedGoneChats(client, { cache, userId: "u1" }, ["listed"]);
            await unsentKeeper.whenWritten();

            expect(returnedPrompts.unsavedChats().map(({ preview }) => preview)).toEqual(["Never arrived"]);
            expect(await onPhone()).toEqual(["Never arrived"]);
        });

        it("are linked to it while they are open, so a later lock takes it", async () => {
            const { cache, client, saved } = phone;

            saved.lost = { outcome: "ok", threadId: "t7" };
            giveBack(returnedPrompts, "new:1", { clientMessageId: "lost", mayHaveBeenSent: true, prompt: "Saved" });

            await forgetUnlistedGoneChats(client, { cache, userId: "u1" }, ["listed"]);
            expect(returnedPrompts.chatIds()).toEqual(["t7"]);

            returnedPrompts.forget("t7");
            expect(returnedPrompts.entries()).toEqual([]);
        });

        it("keep it when the refusal is older than a read that showed the chat open, on the phone too", async () => {
            const { cache } = phone;

            giveBack(returnedPrompts, "locked", { clientMessageId: "a", prompt: "Still mine", threadId: "locked" });
            await unsentKeeper.whenWritten();

            // As `persistThreadPage` of a list read that began while the chat was locked, and lands after the chat was read again.
            returnedPrompts.allow("locked", 2000);
            await cache.forgetThreads(["locked"]);
            returnedPrompts.forget("locked", 1000);
            await unsentKeeper.whenWritten();

            expect(returnedPrompts.list("locked")).toHaveLength(1);
            expect(await onPhone()).toEqual(["Still mine"]);
        });

        it("leave nothing for the next account when the answer comes after a sign-out", async () => {
            const { cache, client, query } = phone;
            const answer = Promise.withResolvers<{ outcome: string; threadId: string }>();

            giveBack(returnedPrompts, "new:1", { clientMessageId: "lost", mayHaveBeenSent: true, prompt: "Private" });
            query.mockReturnValueOnce(answer.promise as never);

            const asked = forgetUnlistedGoneChats(client, { cache, userId: "u1" }, ["listed"]);

            unsentKeeper.signOut();
            answer.resolve({ outcome: "locked", threadId: "t7" });
            await asked;

            expect(returnedPrompts.isRefused("t7")).toBe(false);
        });
    });
});
