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
import { patchRow } from "../lib/patch";
import schema from "../schema";
import { findOrCreateMessengerThread, resetMessengerChat, saveMessengerMessage, threadRecentMedia } from "./functions";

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

// The answer `resetMessengerChat` schedules in its own transaction, as the mutation hands it over.
const scheduledAnswers = vi.hoisted(() => {
    return { jobs: [] as { args: Record<string, unknown>; retry: unknown; shardKey: string }[] };
});

vi.mock("../lib/shard-scheduler", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-scheduler")>()),
        runAfterOnShard: async (_scheduler: unknown, _delay: number, _target: unknown, args: Record<string, unknown>, shardKey: string, retry?: unknown) => {
            scheduledAnswers.jobs.push({ args, retry, shardKey });

            return "job";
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

const ANSWER = { inboundAt: 1, platform: "telegram", platformChatId: "77" };

/** `/new` from the paired contact (`4242`), received `receivedAt` (default: now, after every row the test saved). */
const reset = async (
    clientId = crypto.randomUUID(),
    externalThreadId = CHAT,
    userId = OWNER,
    { platform = "telegram", platformUserId = "4242", receivedAt = Date.now() }: { platform?: string; platformUserId?: string; receivedAt?: number } = {},
) =>
    await run(
        async (ctx) =>
            await ctx.runMutation(resetMessengerChat, {
                answer: { ...ANSWER, platform },
                clientId,
                connectionId,
                externalThreadId,
                platformUserId,
                receivedAt,
                userId,
            }),
    );

/** What the reset scheduled as its answer: the text, for each job. */
const answers = (): unknown[] => scheduledAnswers.jobs.map((job) => job.args.text);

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
    scheduledAnswers.jobs.length = 0;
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

    it("never resets a chat that is another person's: the connection is not theirs, and their own has no such chat", async () => {
        expect(await reset(crypto.randomUUID(), CHAT, OTHER)).toBe("silent");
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

    it("schedules its answer in the same transaction, on the owner's shard, with a retry for a failed send", async () => {
        expect(await reset()).toBe("reset");

        expect(scheduledAnswers.jobs).toStrictEqual([
            {
                args: { ...ANSWER, command: "new", connectionId, platformUserId: "4242", text: "Started a new conversation.", userId: OWNER },
                retry: { backoff: "exponential", baseMs: 2000, maxAttempts: 4 },
                shardKey: OWNER,
            },
        ]);
    });

    it("schedules nothing for a repeated delivery or a chat that is not answered", async () => {
        await reset("message-1");
        scheduledAnswers.jobs.length = 0;

        expect(await reset("message-1")).toBe("repeat");
        expect(answers()).toStrictEqual([]);

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now() }));

        expect(await reset()).toBe("silent");
        expect(answers()).toStrictEqual([]);
    });

    it("tells a chat that its /new came too late when a message of it was saved after the command arrived", async () => {
        const receivedAt = Date.now();

        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        await userSays("sent right after /new");
        await botSays(1, "its answer");

        expect(await reset(crypto.randomUUID(), CHAT, OWNER, { receivedAt })).toBe("overtaken");
        expect(answers()).toStrictEqual([expect.stringContaining("Send /new again")]);
        expect(await resetRows()).toStrictEqual([]);
    });

    it("still sees a message that came after the command when a long tool reply has been written since", async () => {
        const receivedAt = Date.now();

        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        await userSays("sent right after /new");

        // A reply with tools writes a row for each step and each tool result.
        for (let order = 1; order <= 25; order += 1) {
            await botSays(order, `step ${order}`);
        }

        expect(await reset(crypto.randomUUID(), CHAT, OWNER, { receivedAt })).toBe("overtaken");
        expect(await resetRows()).toStrictEqual([]);
    });

    it("cuts what a reply reads for media at the reset a real /new wrote", async () => {
        const fileRow = await run(
            async (ctx) =>
                await ctx.db.insert("messages", {
                    message: { content: [{ data: "storage:agent-files/abc", mediaType: "application/pdf", type: "file" }], role: "user" },
                    order: 1,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: OWNER,
                }),
        );

        await botSays(1, "got it");

        const media = async () => await run(async (ctx) => await ctx.runQuery(threadRecentMedia, { threadId }));

        expect(fileRow).toBeDefined();
        expect(await media()).toBe("files");
        expect(await reset()).toBe("reset");
        expect(await media()).toBe("none");
    });

    it("does not take a reply to an earlier message for a later one, even when it is saved after the command arrived", async () => {
        const receivedAt = Date.now();

        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        // The reply finished after /new arrived, but its prompt came before: no message the reset would leave behind.
        await botSays(1, "an answer that finished late");

        expect(await reset(crypto.randomUUID(), CHAT, OWNER, { receivedAt })).toBe("reset");
    });

    it("does nothing when the pairing changed since the webhook looked: another contact, no contact, or no connection", async () => {
        expect(await reset(crypto.randomUUID(), CHAT, OWNER, { platformUserId: "someone-who-is-not-paired" })).toBe("silent");

        await run(
            async (ctx) =>
                await patchRow(ctx.db, "messengerConnections", await ctx.db.get("messengerConnections", connectionId), { platformUserId: undefined }),
        );

        expect(await reset()).toBe("silent");

        await run(async (ctx) => await ctx.db.delete("messengerConnections", connectionId));

        expect(await reset()).toBe("silent");
        expect(await resetRows()).toStrictEqual([]);
        expect(answers()).toStrictEqual([]);
    });

    it("does not reset for a connection that is another owner's", async () => {
        const theirs = await run(
            async (ctx) =>
                await ctx.db.insert("messengerConnections", { connectedAt: 1, platform: "telegram", platformUserId: "4242", status: "active", userId: OTHER }),
        );

        expect(
            await run(
                async (ctx) =>
                    await ctx.runMutation(resetMessengerChat, {
                        answer: ANSWER,
                        clientId: crypto.randomUUID(),
                        connectionId: theirs,
                        externalThreadId: CHAT,
                        platformUserId: "4242",
                        receivedAt: Date.now(),
                        userId: OWNER,
                    }),
            ),
        ).toBe("silent");
        expect(await resetRows()).toStrictEqual([]);
    });

    it("answers a locked chat with nothing even while a reply to it is running, and never with a wait notice", async () => {
        await userSays("second question");
        await botSays(1, "", "pending");
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now() }));

        expect(await reset()).toBe("silent");
        expect(answers()).toStrictEqual([]);
    });

    it("finds a restored chat however many newer ones were deleted under the same id", async () => {
        const restored = threadId;

        await run(async (ctx) => await ctx.db.patch("threads", restored, { deleted: true }));

        for (let index = 0; index < 25; index += 1) {
            await run(
                async (ctx) =>
                    await ctx.db.insert("threads", {
                        deleted: true,
                        externalThreadId: CHAT,
                        messengerConnectionId: connectionId,
                        source: "telegram",
                        status: "active",
                        tags: ["telegram"],
                        title: `Deleted ${index}`,
                        updatedAt: Date.now(),
                        userId: OWNER,
                    }),
            );
        }

        await run(async (ctx) => await ctx.db.patch("threads", restored, { deleted: false }));

        const before = await threadCount();

        expect(await openChat()).toBe(restored);
        expect(await threadCount()).toBe(before);
        expect(await reset()).toBe("reset");

        const written = await resetRows();

        expect(written.map((row) => row.threadId)).toStrictEqual([restored]);
    });

    it("throws a refusal it does not know, so the webhook can tell the owner it failed, instead of answering nothing", async () => {
        handler.failure = new LunoraError("FORBIDDEN", "a gate this command has never met");

        await expect(reset()).rejects.toThrow("a gate this command has never met");

        handler.failure = new LunoraError("CONFLICT", "a conflict with another code", { data: { code: "SOMETHING_NEW" } });

        await expect(reset()).rejects.toThrow("a conflict with another code");
        expect(await resetRows()).toStrictEqual([]);
    });
});
