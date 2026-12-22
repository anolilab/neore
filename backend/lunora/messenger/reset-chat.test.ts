/**
 * `/new` against the real schema, on a thread made the way a messenger makes one: the reset row it writes and each refusal's
 * outcome (`resetMessengerChat`). What the model is then sent is `reset-context.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { LunoraError } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contextResetOf } from "../agent/context-reset-read";
import { isContextResetRow } from "../agent/context-reset-shape";
import { THREAD_FOLD_CLAIM_SCOPE } from "../agent/thread-compaction-logic";
import { claimOnce } from "../lib/claim-once";
import schema from "../schema";
import { findOrCreateMessengerThread, resetMessengerChat, saveMessengerMessage } from "./functions";

// A refusal `/clear` is not known to make, thrown from inside the handler, to see what the reset does with it.
const handler = vi.hoisted(() => {
    return { failure: undefined as Error | undefined };
});

vi.mock("../chat/context-reset", async (importOriginal) => {
    const original = await importOriginal<typeof import("../chat/context-reset")>();

    return {
        ...original,
        clearContextRowHandler: async (...args: Parameters<typeof original.clearContextRowHandler>) => {
            if (handler.failure) {
                throw handler.failure;
            }

            return await original.clearContextRowHandler(...args);
        },
    };
});

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "owner-user";
const OTHER = "someone-else";
const CHAT = "telegram:77";

let harness: Harness;
let connectionId: string;
let threadId: string;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body);

/** A user message as the webhook saves it. */
const userSays = async (text: string, into = threadId): Promise<string> => {
    const saved = await run(async (ctx) => await ctx.runMutation(saveMessengerMessage, { text, threadId: into, userId: OWNER }));

    return saved.messageId;
};

/** A row of the bot's reply under a prompt: the finished answer, or the empty pending row a reply saves before the model is called. */
const botSays = async (order: number, text: string, status: "pending" | "success" = "success", into = threadId): Promise<void> => {
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: { content: text === "" ? [] : [{ text, type: "text" }], role: "assistant" },
                order,
                status,
                stepOrder: 1,
                threadId: into,
                tool: false,
                userId: OWNER,
            }),
    );
};

const reset = async (clientId = crypto.randomUUID(), externalThreadId = CHAT, userId = OWNER) =>
    await run(async (ctx) => await ctx.runMutation(resetMessengerChat, { clientId, externalThreadId, userId }));

const rows = async (): Promise<any[]> => await run(async (ctx) => await ctx.db.query("messages").collect());
const resetRows = async (): Promise<any[]> => {
    const all = await rows();

    return all.filter((row) => isContextResetRow(row));
};
const thread = async (): Promise<any> => await run(async (ctx) => await ctx.db.get("threads", threadId));
const threadCount = async (): Promise<number> => {
    const all = await run(async (ctx) => await ctx.db.query("threads").collect());

    return all.length;
};

const openChat = async (): Promise<string> => {
    const opened = await run(
        async (ctx) =>
            await ctx.runMutation(findOrCreateMessengerThread, {
                externalThreadId: CHAT,
                messengerConnectionId: connectionId,
                source: "telegram",
                userId: OWNER,
            }),
    );

    return opened.threadId;
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    connectionId = await run(
        async (ctx) =>
            await ctx.db.insert("messengerConnections", {
                connectedAt: 1,
                platform: "telegram",
                platformChatId: "77",
                platformUserId: "4242",
                status: "active",
                userId: OWNER,
            }),
    );
    threadId = await openChat();
    await userSays("first question");
    await botSays(0, "first answer");
});

afterEach(() => {
    handler.failure = undefined;
    harness.close();
});

describe("/new on a messenger chat", () => {
    it("writes one reset after the last reply, marks the thread, and keeps every row", async () => {
        const before = await rows();

        expect(await reset()).toBe("reset");

        const after = await rows();
        const marked = await thread();

        expect(await resetRows()).toHaveLength(1);
        expect(after).toHaveLength(before.length + 1);
        expect(marked.hasContextReset).toBe(true);
    });

    it("is the reset a reply reads for its prompt: the query the context builder asks", async () => {
        const before = await userSays("second question");

        expect(await run(async (ctx) => await contextResetOf(ctx, threadId as never, before as never))).toBeNull();

        await botSays(1, "second answer");
        await reset();

        const after = await userSays("third question");

        expect(await run(async (ctx) => await contextResetOf(ctx, threadId as never, after as never))).toStrictEqual({
            branched: false,
            order: expect.any(Number),
        });
    });

    it("writes one reset for a message delivered twice, and tells the second delivery apart", async () => {
        expect(await reset("message-1")).toBe("reset");
        expect(await reset("message-1")).toBe("repeat");
        expect(await resetRows()).toHaveLength(1);
    });

    it("waits while the newest message has no reply yet (running, or one that failed)", async () => {
        await userSays("second question");

        expect(await reset()).toBe("busy");
        expect(await resetRows()).toStrictEqual([]);
    });

    it("waits while a reply is being written: its pending row is saved before the model is called", async () => {
        await userSays("second question");
        await botSays(1, "", "pending");

        expect(await reset()).toBe("busy");
        expect(await resetRows()).toStrictEqual([]);
    });

    it("waits while a summary or compaction of the chat is being made", async () => {
        await run(async (ctx) => await claimOnce(ctx, THREAD_FOLD_CLAIM_SCOPE, threadId, 60_000, OWNER));

        expect(await reset()).toBe("summarising");
        expect(await resetRows()).toStrictEqual([]);
    });

    it("has nothing to clear in a chat with no thread, and creates none", async () => {
        const before = await threadCount();

        expect(await reset(crypto.randomUUID(), "telegram:999")).toBe("nothing");
        expect(await threadCount()).toBe(before);
    });

    it("has nothing to clear in a chat that is another person's", async () => {
        expect(await reset(crypto.randomUUID(), CHAT, OTHER)).toBe("nothing");
        expect(await resetRows()).toStrictEqual([]);
    });

    it("has nothing to clear in a deleted chat, and resets the live one a later message started under the same id", async () => {
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { deleted: true }));

        expect(await reset()).toBe("nothing");

        const live = await openChat();

        expect(live).not.toBe(threadId);

        await userSays("new chat", live);
        await botSays(1, "answer", "success", live);

        expect(await reset()).toBe("reset");

        const written = await resetRows();

        expect(written.map((row) => row.threadId)).toStrictEqual([live]);
    });

    it("answers a locked chat with nothing, as a locked chat is never answered from a messenger", async () => {
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now() }));

        expect(await reset()).toBe("silent");
        expect(await resetRows()).toStrictEqual([]);
    });

    it("refuses a group chat, which has no single context", async () => {
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { groupChat: { mode: "round-robin", participants: [] } }));

        expect(await reset()).toBe("unavailable");
        expect(await resetRows()).toStrictEqual([]);
    });

    it("throws a refusal it does not know, so the webhook can tell the owner it failed, instead of answering nothing", async () => {
        handler.failure = new LunoraError("FORBIDDEN", "a gate this command has never met");

        await expect(reset()).rejects.toThrow("a gate this command has never met");

        handler.failure = new LunoraError("CONFLICT", "a conflict with another code", { data: { code: "SOMETHING_NEW" } });

        await expect(reset()).rejects.toThrow("a conflict with another code");
        expect(await resetRows()).toStrictEqual([]);
    });
});
