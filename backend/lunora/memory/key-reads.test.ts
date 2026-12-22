/**
 * What an API key may read of the user's memories: their own current facts, never a bot's, a retired or expired one,
 * another user's, or one learned in a locked chat.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { getMemoriesForKey } from "./key-reads";

let USER: string;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    USER = await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
    );
    await setMemoryEnabled(true);
});

afterEach(() => {
    harness.close();
});

const setMemoryEnabled = async (memoryEnabled: boolean): Promise<void> => {
    await harness.run(async (ctx: any) => {
        const settings = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q: any) => q.eq("userId", USER))
            .unique();

        await (settings
            ? ctx.db.patch("userSettings", settings._id, { memoryEnabled })
            : ctx.db.insert("userSettings", { memoryEnabled, timezone: "UTC", userId: USER }));
    });
};

const insert = async (memory: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("memories", {
                lastConfirmedAt: Date.now(),
                memory,
                source: "auto",
                type: "identity",
                updatedAt: Date.now(),
                userId: USER,
                ...fields,
            }),
    );

const read = async (ids: string[]): Promise<{ enabled: boolean; memories: { memory: string }[] }> =>
    (await harness.withIdentity({ userId: USER } as never).query(getMemoriesForKey as never, { ids } as never)) as never;

const textsOf = async (ids: string[]): Promise<string[]> => {
    const { memories } = await read(ids);

    return memories.map((row) => row.memory);
};

describe("getMemoriesForKey", () => {
    it("returns the user's current facts in the order asked", async () => {
        const tea = await insert("likes tea");
        const berlin = await insert("lives in Berlin");

        expect(await textsOf([berlin, tea])).toEqual(["lives in Berlin", "likes tea"]);
    });

    it("leaves out a bot's, another user's, a retired and an expired memory, and an unknown id", async () => {
        const bot = await insert("bot secret", { botId: "bot-a" });
        const other = await insert("someone else's", { userId: "user-2" });
        const retired = await insert("old address");

        await harness.run(async (ctx: any) => await ctx.db.patch("memories", retired, { supersededBy: retired }));

        const expired = await insert("in Rome this week", { validUntil: "2000-01-01" });
        const pinned = await insert("pinned past its date", { pinned: true, validUntil: "2000-01-01" });

        expect(await textsOf([bot, other, retired, expired, pinned, "no-such-id"])).toEqual(["pinned past its date"]);
    });

    it("leaves out a fact learned in a chat that is locked now", async () => {
        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { lockedAt: 1, status: "active", userId: USER }));
        const learned = await insert("said in the locked chat", { threadId });
        const quoted = await insert("quotes the locked chat", { evidence: { at: 1, quote: "words", threadId } });

        expect(await textsOf([learned, quoted])).toEqual([]);
    });

    it("answers no rows while memory is off", async () => {
        const tea = await insert("likes tea");

        await setMemoryEnabled(false);

        expect(await read([tea])).toEqual({ enabled: false, memories: [] });
    });
});
