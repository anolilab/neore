/**
 * What a bot's owner sees of its computer and what they can do about it: their own bots only, a pause that is asked for and recorded when it
 * happened, and a deletion that leaves the bot.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { impersonation, sessionFrom } = vi.hoisted(() => {
    const state = { by: null as string | null };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, id: userId, impersonatedBy: state.by, isAdmin: false, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const { default: schema } = await import("../schema");
const computers = await import("./computers");
const { checkAndTerminateIdle } = await import("../sandbox/functions");

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => (await harness.run(body)) as T;
const bot = async (name: string, userId = "owner") =>
    await run<string>(
        async (ctx) => await ctx.db.insert("bots", { computerEnabled: true, createdAt: 0, instructions: "x", model: "m", name, updatedAt: 0, userId }),
    );
const session = async (botId: string, status: string, userId = "owner") =>
    await run<string>(
        async (ctx) =>
            await ctx.db.insert("sandboxSessions", {
                botId,
                lastActivityAt: Date.now(),
                sandboxId: `sbx-${botId}`,
                startedAt: 0,
                status,
                timeoutMs: 600_000,
                userId,
            }),
    );
const statusOf = async (id: string): Promise<string> => {
    const row = await run<{ status: string }>(async (ctx) => await ctx.db.get("sandboxSessions", id));

    return row.status;
};
const list = async (userId = "owner") => (await as(userId).query(computers.listBotComputers as never, {} as never)) as { botId: string; state: string }[];

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    impersonation.by = null;
    harness.close();
});

describe("a bot's computer for its owner", () => {
    it("lists the computers that are there, by what they do, and nobody else's", async () => {
        const [running, paused, gone, none, theirs] = [await bot("a"), await bot("b"), await bot("c"), await bot("d"), await bot("e", "other")];

        await session(running, "active");
        await session(paused, "paused");
        await session(gone, "terminated");
        await session(theirs, "active", "other");

        const listed = await list();

        expect(listed.map(({ botId, state }) => [botId, state])).toStrictEqual([
            [running, "running"],
            [paused, "paused"],
        ]);
        expect(JSON.stringify(listed)).not.toContain("sbx-");
        expect(listed.some(({ botId }) => botId === none)).toBe(false);
    });

    it("asks for a pause of a running computer that is not idle, and changes nothing until it happened", async () => {
        const botId = await bot("a");
        const sessionId = await session(botId, "active");

        await expect(as("owner").mutation(computers.pauseBotComputer as never, { botId } as never)).resolves.toBe(true);
        await expect(statusOf(sessionId)).resolves.toBe("active");

        // What the scheduled step decides: a computer in use is paused because its owner asked, a chat's sandbox is not killed for it.
        await expect(run(async (ctx) => await ctx.runMutation(checkAndTerminateIdle, { asked: true, sessionId }))).resolves.toMatchObject({
            pause: true,
            shouldTerminate: true,
        });

        const chat = await run<string>(
            async (ctx) =>
                await ctx.db.insert("sandboxSessions", { lastActivityAt: Date.now(), startedAt: 0, status: "active", timeoutMs: 600_000, userId: "owner" }),
        );

        await expect(run(async (ctx) => await ctx.runMutation(checkAndTerminateIdle, { asked: true, sessionId: chat }))).resolves.toMatchObject({
            shouldTerminate: false,
        });
    });

    it("has nothing to pause when it sleeps", async () => {
        const botId = await bot("a");

        await session(botId, "paused");
        await expect(as("owner").mutation(computers.pauseBotComputer as never, { botId } as never)).resolves.toBe(false);
    });

    it("deletes the computer and leaves the bot", async () => {
        const botId = await bot("a");
        const sessionId = await session(botId, "paused");

        await as("owner").mutation(computers.deleteBotComputer as never, { botId } as never);
        await expect(statusOf(sessionId)).resolves.toBe("terminated");
        await expect(list()).resolves.toStrictEqual([]);
        await expect(run(async (ctx) => await ctx.db.get("bots", botId))).resolves.toMatchObject({ name: "a" });
    });

    it("lets nobody else touch it, an admin acting as the owner included", async () => {
        const botId = await bot("a");
        const sessionId = await session(botId, "active");

        for (const procedure of [computers.pauseBotComputer, computers.deleteBotComputer]) {
            await expect(as("other").mutation(procedure as never, { botId } as never)).rejects.toThrow("Bot not found");
            impersonation.by = "admin";
            await expect(as("owner").mutation(procedure as never, { botId } as never)).rejects.toThrow("impersonating");
            impersonation.by = null;
        }

        await expect(statusOf(sessionId)).resolves.toBe("active");
    });
});

describe("a bot's computer shared by its chats", () => {
    it("is flagged by a run in a chat that took in another person's words, and then marks every chat that uses it", async () => {
        const botId = await bot("Shared");
        const chat = async (fields: Record<string, unknown>) =>
            await run<string>(async (ctx) => await ctx.db.insert("threads", { botId, status: "active", userId: "owner", wordsMarkVersion: 1, ...fields }));
        const clean = await chat({});
        const marked = await chat({ othersWordsAt: 1 });
        const use = async (threadId: string) =>
            await run(async (ctx) => await ctx.runMutation(computers.noteBotComputerUse, { botId, threadId, userId: "owner" }));
        const row = async <T>(table: string, id: string) => await run<T>(async (ctx) => await ctx.db.get(table, id));

        await use(clean);
        expect(await row<{ computerByOthersAt?: number }>("bots", botId)).not.toHaveProperty("computerByOthersAt");
        expect(await row<{ othersWordsAt?: number }>("threads", clean)).not.toHaveProperty("othersWordsAt");

        await use(marked);
        expect(await row<{ computerByOthersAt?: number }>("bots", botId)).toMatchObject({ computerByOthersAt: expect.any(Number) });

        await use(clean);
        expect(await row<{ othersWordsAt?: number }>("threads", clean)).toMatchObject({ othersWordsAt: expect.any(Number) });
    });
});
