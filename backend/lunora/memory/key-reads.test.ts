/**
 * What an API key may read of the user's memories: their own current facts, never a bot's, a retired or expired one,
 * another user's, or one learned in a locked chat.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalAction } from "../_generated/server";
import schema from "../schema";
import { getMemoriesForKey, listMemoriesForKey, searchMemoriesForKey } from "./key-reads";

const { found, registry, sessionFrom } = vi.hoisted(() => {
    return {
        /** What the stubbed retrieval ranks, best first. */
        found: [] as string[],
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, plan: null, role: null, userId: context.auth.userId }
                : null,
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
    };
});

let USER: string;

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "memory_functions", await import("./functions"));
    registerModule(registry, "memory_key_reads", await import("./key-reads"));
    registerModule(registry, "lib_rate_limiter_mutations", await import("../lib/rate-limiter-mutations"));
    registerModule(registry, "memory_retrieve", {
        retrieveRelevantMemories: internalAction.action(async () =>
            found.map((memoryId) => {
                return { memoryId };
            }),
        ),
    });
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    USER = await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
    );
    await setMemoryEnabled(true);
});

afterEach(() => {
    vi.useRealTimers();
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

    it("leaves out a fact learned in an organization: a key names none", async () => {
        const own = await insert("likes tea");
        const learned = await insert("leads the Acme merger", { organizationId: "org-a" });

        expect(await textsOf([learned, own])).toEqual(["likes tea"]);
    });

    it("answers no rows while memory is off", async () => {
        const tea = await insert("likes tea");

        await setMemoryEnabled(false);

        expect(await read([tea])).toEqual({ enabled: false, memories: [] });
    });
});

describe("listMemoriesForKey", () => {
    const list = async (): Promise<{ enabled: boolean; memories: { memory: string }[] }> =>
        (await harness.withIdentity({ userId: USER } as never).query(listMemoriesForKey as never, {} as never)) as never;

    it("lists only what a key may read, newest first", async () => {
        // Two rows written in the same millisecond have no newer one, so the clock is held and moved by hand.
        vi.useFakeTimers({ toFake: ["Date"] });

        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { lockedAt: 1, status: "active", userId: USER }));

        await insert("likes tea");
        await insert("bot secret", { botId: "bot-a" });
        await insert("project secret", { projectId: "project-a" });
        await insert("someone else's", { userId: "user-2" });
        await insert("in Rome this week", { validUntil: "2000-01-01" });
        await insert("said in the locked chat", { threadId });
        await insert("also said there", { threadId });
        vi.advanceTimersByTime(1);
        await insert("lives in Berlin");

        const { memories } = await list();

        expect(memories.map((row) => row.memory)).toEqual(["lives in Berlin", "likes tea"]);
    });

    it("lists no fact learned in an organization", async () => {
        await insert("likes tea");
        await insert("leads the Acme merger", { organizationId: "org-a" });

        const { memories } = await list();

        expect(memories.map((row) => row.memory)).toEqual(["likes tea"]);
    });

    it("answers no rows while memory is off", async () => {
        await insert("likes tea");
        await setMemoryEnabled(false);

        expect(await list()).toEqual({ enabled: false, memories: [] });
    });
});

describe("searchMemoriesForKey", () => {
    const search = async (limit: number): Promise<{ enabled: boolean; memories: { memory: string }[] }> =>
        (await harness.withIdentity({ userId: USER } as never).action(searchMemoriesForKey as never, { limit, query: "tea" } as never)) as never;

    it("cuts to the limit after leaving out what the key may not read", async () => {
        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { lockedAt: 1, status: "active", userId: USER }));
        const locked: string[] = [];

        for (let index = 0; index < 12; index += 1) {
            locked.push(await insert(`locked ${String(index)}`, { threadId }));
        }

        found.splice(0, Infinity, ...locked, await insert("likes tea"), await insert("likes mint tea"));

        const { memories } = await search(2);

        expect(memories.map((row) => row.memory)).toEqual(["likes tea", "likes mint tea"]);
    });

    it("leaves out a fact learned in an organization, even when the search ranks it first", async () => {
        found.splice(0, Infinity, await insert("leads the Acme merger", { organizationId: "org-a" }), await insert("likes tea"));

        const { memories } = await search(5);

        expect(memories.map((row) => row.memory)).toEqual(["likes tea"]);
    });

    it("is limited per user", async () => {
        found.length = 0;

        for (let index = 0; index < 30; index += 1) {
            await search(1);
        }

        await expect(search(1)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });
});
