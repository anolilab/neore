/**
 * Telegram, Slack and Discord go through the same pipeline as every other
 * platform (`acceptInbound`): freshness → claim-once dedupe → pairing → rate
 * limits → persist and schedule the reply. Each test drives the real handler
 * with a correctly signed request; only the rate limiter and the key lookup
 * are stubbed.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { claimKey } from "../lib/claim-once";
import { bytesToHex, hmacSha256, hmacSha256Hex } from "../lib/crypto";
import {
    findOrCreateMessengerThread,
    getConnectionById,
    markConnectionDirect,
    pairConnection,
    resetMessengerChat,
    saveMessengerMessage,
    touchConnection,
} from "./functions";
import { MAX_WECHAT_BODY_CHARS } from "./platforms/wechat";
import { handleDiscordWebhook, handleSlackWebhook, handleTelegramWebhook, handleWeChatWebhook, handleWhatsAppWebhook } from "./webhooks";

const rateLimit = vi.hoisted(() => {
    /** `refuse`: operations that answer "over the limit", by prefix. */
    return { ok: true, operations: [] as string[], refuse: [] as string[] };
});

/** Where `resetMessengerChat`'s own scheduling of the `/new` answer is recorded: the running test's list of scheduled jobs. */
const jobs = vi.hoisted(() => {
    return { retry: [] as unknown[], sink: undefined as { args: Record<string, unknown>; path: string }[] | undefined };
});

vi.mock("../lib/shard-scheduler", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/shard-scheduler")>();

    return {
        ...original,
        runAfterOnShard: async (
            scheduler: import("../lib/shard-scheduler").RunAfter,
            delay: number,
            target: { __lunoraRef: string },
            args: Record<string, unknown>,
            shardKey: string,
            retry?: unknown,
        ) => {
            if (target.__lunoraRef !== "messenger_respond:sendChatCommandReply" || jobs.sink === undefined) {
                return await original.runAfterOnShard(scheduler, delay, target, args, shardKey, retry as never);
            }

            jobs.sink.push({ args, path: target.__lunoraRef });
            jobs.retry.push(retry);

            return "job";
        },
    };
});

const access = vi.hoisted(() => {
    return { status: "ok" as "ok" | "refused" };
});

vi.mock("../organization-security/access-worker", () => {
    return {
        credentialAccess: async () => {
            return { refusals: [], status: access.status };
        },
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        checkRateLimit: async (_context: unknown, operation: string) => {
            rateLimit.operations.push(operation);

            return { ok: (rateLimit.ok || !operation.startsWith("messenger/connection")) && rateLimit.refuse.every((prefix) => !operation.startsWith(prefix)) };
        },
    };
});

const NOW = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);
const OWNER = "user-owner";
const SENDER = "4242";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const MUTATIONS: Record<string, unknown> = {
    "lib_claim_once:claimKey": claimKey,
    "messenger_functions:findOrCreateMessengerThread": findOrCreateMessengerThread,
    "messenger_functions:markConnectionDirect": markConnectionDirect,
    "messenger_functions:pairConnection": pairConnection,
    "messenger_functions:resetMessengerChat": resetMessengerChat,
    "messenger_functions:saveMessengerMessage": saveMessengerMessage,
    "messenger_functions:touchConnection": touchConnection,
};

const pathOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;

/** An `HttpActionCtx` stand-in running the real internal functions against the harness. */
const httpContext = (keys: Record<string, string>) => {
    const scheduled: { args: Record<string, unknown>; path: string }[] = [];

    jobs.sink = scheduled;

    const context = {
        runMutation: async (reference: unknown, args: unknown) => {
            const registered = MUTATIONS[pathOf(reference)];

            if (!registered) {
                throw new Error(`unexpected mutation ${pathOf(reference)}`);
            }

            return await harness.run(async (ctx: any) => await ctx.runMutation(registered, args));
        },
        runQuery: async (reference: unknown, args: unknown) => {
            switch (pathOf(reference)) {
                case "auth_functions:getDecryptedMessengerKeysQuery": {
                    return keys;
                }
                case "messenger_functions:getConnectionById": {
                    return await harness.run(async (ctx: any) => await ctx.runQuery(getConnectionById, args));
                }
                case "messenger_functions:getOwnerRateLimitTier": {
                    return "free";
                }
                default: {
                    throw new Error(`unexpected query ${pathOf(reference)}`);
                }
            }
        },
        scheduler: {
            runAfter: async (_delay: number, reference: unknown, args: Record<string, unknown>) => {
                scheduled.push({ args, path: pathOf(reference) });
            },
        },
    };

    return {
        context: context as never,
        /** Model replies scheduled — notices (pairing, private bot) are excluded. */
        replies: () => scheduled.filter((entry) => entry.path === "messenger_respond:generateAndSendResponse").map((entry) => entry.args),
        /** Every scheduled action. */
        scheduled: () => scheduled,
        /** Every scheduled action, by path. */
        scheduledPaths: () => scheduled.map((entry) => entry.path),
    };
};

/** A connection, paired to `SENDER` unless `fields` says otherwise. */
const connection = async (platform: string, fields?: Record<string, unknown>): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("messengerConnections", {
                connectedAt: NOW,
                platform,
                status: "active",
                userId: OWNER,
                ...(fields ?? { platformUserId: SENDER }),
            }),
    );

const statusOf = async (pending: Promise<Response>): Promise<number> => {
    const response = await pending;

    return response.status;
};

const jsonOf = async (pending: Promise<Response>): Promise<unknown> => {
    const response = await pending;

    return await response.json();
};

/** Whether the connection has been learned to be paired in a one-to-one chat. */
const isDirect = async (connectionId: string): Promise<boolean> => {
    const stored: { direct?: boolean } = await harness.run(async (ctx: any) => await ctx.db.get("messengerConnections", connectionId));

    return stored.direct === true;
};

const savedTexts = async (): Promise<string[]> =>
    await harness.run(async (ctx: any) => {
        const rows = await ctx.db.query("messages").collect();

        return rows.map((row: { text: string }) => row.text);
    });

/** The only chat thread there is, for a test that adds the bot's answer to it. */
const firstThreadId = async (ctx: any): Promise<string> => {
    const first = await ctx.db.query("threads").first();

    return first._id;
};

const post = (body: string, headers: Record<string, string>): Request => new Request("https://x/messenger/hook", { body, headers, method: "POST" });

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    rateLimit.ok = true;
    rateLimit.operations = [];
    rateLimit.refuse = [];
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    jobs.retry.length = 0;
    jobs.sink = undefined;
    vi.useRealTimers();
});

describe("Telegram through acceptInbound", () => {
    const KEYS = { telegram_bot_token: "bot", telegram_webhook_secret: "tg-secret" };
    const update = (messageId: number, date = NOW_SECONDS, text = "hello") =>
        JSON.stringify({
            message: { chat: { id: 77, type: "private" }, date, from: { first_name: "Ada", id: Number(SENDER), is_bot: false }, message_id: messageId, text },
            update_id: messageId,
        });
    const send = async (context: never, connectionId: string, body: string, secret = KEYS.telegram_webhook_secret) =>
        await handleTelegramWebhook(context, post(body, { "x-telegram-bot-api-secret-token": secret }), connectionId);

    it("answers a paired sender once, however often the update is redelivered", async () => {
        const connectionId = await connection("telegram");
        const { context, replies } = httpContext(KEYS);

        expect(await statusOf(send(context, connectionId, update(1)))).toBe(200);
        expect(await statusOf(send(context, connectionId, update(1)))).toBe(200);

        expect(replies()).toStrictEqual([
            expect.objectContaining({ inboundAt: NOW_SECONDS * 1000, platform: "telegram", platformChatId: "77", userId: OWNER }),
        ]);
        expect(await savedTexts()).toStrictEqual(["hello"]);
    });

    it("saves the text without tag or bidi characters, and drops a message that was only those", async () => {
        const connectionId = await connection("telegram");
        const { context, replies } = httpContext(KEYS);

        expect(await statusOf(send(context, connectionId, update(1, NOW_SECONDS, "hello\u{E0069}\u{E0067}\u{202E}")))).toBe(200);
        expect(await statusOf(send(context, connectionId, update(2, NOW_SECONDS, "\u{E0069}\u{E0067}")))).toBe(200);

        expect(await savedTexts()).toStrictEqual(["hello"]);
        expect(replies()).toHaveLength(1);
    });

    it("saves a photo pending in arrival order, hands it to the reply action, and answers a sticker with the notice", async () => {
        const connectionId = await connection("telegram");
        const { context, replies } = httpContext(KEYS);
        const photo = JSON.stringify({
            message: {
                caption: "what is this?",
                chat: { id: 77, type: "private" },
                date: NOW_SECONDS,
                from: { first_name: "Ada", id: Number(SENDER), is_bot: false },
                message_id: 5,
                photo: [{ file_id: "AgAC-large", file_size: 90_000, file_unique_id: "u", height: 1280, width: 1280 }],
            },
            update_id: 5,
        });
        const sticker = JSON.stringify({
            message: {
                chat: { id: 77, type: "private" },
                date: NOW_SECONDS,
                from: { first_name: "Ada", id: Number(SENDER), is_bot: false },
                message_id: 6,
                sticker: { file_id: "s" },
            },
            update_id: 6,
        });

        expect(await statusOf(send(context, connectionId, photo))).toBe(200);
        expect(await statusOf(send(context, connectionId, sticker))).toBe(200);

        expect(replies()).toStrictEqual([
            expect.objectContaining({
                attachments: [{ kind: "image", mimeType: "image/jpeg", ref: "AgAC-large", size: 90_000 }],
                caption: "what is this?",
                notice: undefined,
            }),
            expect.objectContaining({ notice: expect.stringContaining("stickers") }),
        ]);
        expect(replies()[1]).not.toHaveProperty("attachments");
        // Its place in the thread is taken here; the reply action completes the
        // row once the photo is stored. The sticker saves nothing.
        const rows = await harness.run(async (ctx: any) => await ctx.db.query("messages").collect());

        expect(rows.map((row: { status: string; text: string }) => [row.text, row.status])).toStrictEqual([["what is this?", "pending"]]);
        expect(replies()[0]).toMatchObject({ messageId: rows[0]._id });
    });

    it("answers /memory with the digest only in the paired chat, never through the model or the thread", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, replies, scheduledPaths } = httpContext(KEYS);
        const inGroup = JSON.stringify({
            message: {
                chat: { id: -100, type: "group" },
                date: NOW_SECONDS,
                from: { first_name: "Ada", id: Number(SENDER), is_bot: false },
                message_id: 2,
                text: "/memory@my_bot",
            },
            update_id: 2,
        });

        expect(await statusOf(send(context, connectionId, update(1, NOW_SECONDS, "/memory")))).toBe(200);
        expect(await statusOf(send(context, connectionId, inGroup))).toBe(200);

        expect(scheduledPaths()).toStrictEqual(["messenger_respond:sendMemoryDigest", "messenger_respond:sendNotice"]);
        expect(replies()).toHaveLength(0);
        expect(await savedTexts()).toStrictEqual([]);
    });

    it("hands /help and /status to the command action with what Telegram said of the chat, never to the model or the thread", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, replies, scheduled } = httpContext(KEYS);
        const inGroup = (messageId: number, text: string) =>
            JSON.stringify({
                message: {
                    chat: { id: -100, type: "group" },
                    date: NOW_SECONDS,
                    from: { first_name: "Ada", id: Number(SENDER), is_bot: false },
                    message_id: messageId,
                    text,
                },
                update_id: messageId,
            });

        for (const body of [update(1, NOW_SECONDS, "/help"), update(2, NOW_SECONDS, "/status"), inGroup(3, "/help@my_bot"), inGroup(4, "/status")]) {
            expect(await statusOf(send(context, connectionId, body))).toBe(200);
        }

        // Where `/status` may be answered is decided by the action, from the connection as it reads it.
        expect(scheduled().map((entry) => [entry.path, entry.args.command, entry.args.platformChatId, entry.args.direct])).toStrictEqual([
            ["messenger_respond:sendChatCommandReply", "help", "77", true],
            ["messenger_respond:sendChatCommandReply", "status", "77", true],
            ["messenger_respond:sendChatCommandReply", "help", "-100", false],
            ["messenger_respond:sendChatCommandReply", "status", "-100", false],
        ]);
        expect(scheduled()[0]!.args).toMatchObject({ connectionId, platformUserId: SENDER, userId: OWNER });
        expect(replies()).toHaveLength(0);
        expect(await savedTexts()).toStrictEqual([]);
    });

    it("moves a chat's thread to the connection its messages now arrive on, so a re-paired bot's tool setting applies", async () => {
        const first = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const second = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context } = httpContext(KEYS);

        await send(context, first, update(1));
        await send(context, second, update(2));

        const threads = await harness.run(async (ctx: any) => await ctx.db.query("threads").collect());

        expect(threads.map((thread: { messengerConnectionId: string }) => thread.messengerConnectionId)).toStrictEqual([second]);
    });

    it("answers /new with nothing to clear for a chat with no thread, and creates none", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, replies, scheduled } = httpContext(KEYS);

        expect(await statusOf(send(context, connectionId, update(1, NOW_SECONDS, "/new")))).toBe(200);

        expect(scheduled().map((entry) => [entry.path, entry.args.command, entry.args.text])).toStrictEqual([
            ["messenger_respond:sendChatCommandReply", "new", "Nothing to clear."],
        ]);
        expect(replies()).toHaveLength(0);
        expect(await harness.run(async (ctx: any) => await ctx.db.query("threads").collect())).toStrictEqual([]);
    });

    it("resets a chat that has been answered each time /new is sent, in arrival order with what follows it", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, scheduled } = httpContext(KEYS);
        const answerNewest = async (order: number) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("messages", {
                        message: { content: [{ text: "answer", type: "text" }], role: "assistant" },
                        order,
                        status: "success",
                        stepOrder: 1,
                        threadId: await firstThreadId(ctx),
                        tool: false,
                        userId: OWNER,
                    }),
            );
        const resetRows = async () => {
            const all = await harness.run(async (ctx: any) => await ctx.db.query("messages").collect());

            return all.filter((row: any) => row.providerMetadata !== undefined);
        };

        await send(context, connectionId, update(1, NOW_SECONDS, "hello"));
        await answerNewest(0);
        await send(context, connectionId, update(2, NOW_SECONDS, "/new"));
        await send(context, connectionId, update(3, NOW_SECONDS, "and then"));
        await answerNewest(2);
        await send(context, connectionId, update(4, NOW_SECONDS, "/new"));

        // Each /new is its own message: a second one is not mistaken for a repeat of the first.
        expect(scheduled().flatMap((entry) => (entry.args.command === "new" ? [entry.args.text] : []))).toStrictEqual([
            "Started a new conversation.",
            "Started a new conversation.",
        ]);
        expect(await resetRows()).toHaveLength(2);
        // The answer is scheduled by the reset's own transaction, and a failed send of it is tried again.
        expect(jobs.retry).toStrictEqual([
            { backoff: "exponential", baseMs: 2000, maxAttempts: 4 },
            { backoff: "exponential", baseMs: 2000, maxAttempts: 4 },
        ]);
    });

    it("tells the owner to try again when the reset throws, and logs its cause without its text", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context: working, scheduled } = httpContext(KEYS);
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        const context = {
            ...(working as any),
            runMutation: async (reference: unknown, args: unknown) => {
                if (pathOf(reference) === "messenger_functions:resetMessengerChat") {
                    throw Object.assign(new Error("text of the chat"), { code: "TRANSACTION_LIMIT_EXCEEDED" });
                }

                return await (working as any).runMutation(reference, args);
            },
        } as never;

        expect(await statusOf(send(context, connectionId, update(1, NOW_SECONDS, "/new")))).toBe(200);

        expect(scheduled().flatMap((entry) => (entry.args.command === "new" ? [entry.args.text] : []))).toStrictEqual([
            "Couldn't do that right now. Please try again in a moment.",
        ]);
        expect(JSON.stringify(logged.mock.calls)).not.toContain("text of the chat");
        expect(JSON.stringify(logged.mock.calls)).toContain("TRANSACTION_LIMIT_EXCEEDED");

        logged.mockRestore();
    });

    it("tells the owner to wait while the reply to the newest message is being written", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, scheduled } = httpContext(KEYS);

        await send(context, connectionId, update(1, NOW_SECONDS, "hello"));
        await send(context, connectionId, update(2, NOW_SECONDS, "/new"));

        expect(scheduled().flatMap((entry) => (entry.args.command === "new" ? [entry.args.text] : []))).toStrictEqual([
            "/new works once the last message has been answered. Wait for the reply, or send a message and try again.",
        ]);
    });

    it("never answers /help or /status for another sender in the paired chat", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, replies, scheduled } = httpContext(KEYS);
        const stranger = (messageId: number, text: string) =>
            JSON.stringify({
                message: {
                    chat: { id: 77, type: "private" },
                    date: NOW_SECONDS,
                    from: { first_name: "Eve", id: 999, is_bot: false },
                    message_id: messageId,
                    text,
                },
                update_id: messageId,
            });

        for (const [index, text] of ["/help", "/status"].entries()) {
            expect(await statusOf(send(context, connectionId, stranger(index + 1, text)))).toBe(200);
        }

        // Pairing refuses them with its private-bot notice before any command is looked at.
        expect(scheduled().map((entry) => [entry.path, entry.args.text])).toStrictEqual([
            ["messenger_respond:sendNotice", expect.stringContaining("This bot is private")],
            ["messenger_respond:sendNotice", expect.stringContaining("This bot is private")],
        ]);
        expect(replies()).toHaveLength(0);
    });

    it("sends everything else to the model: a bare word on Telegram, an unknown /word, a command with trailing text", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, replies, scheduledPaths } = httpContext(KEYS);
        const texts = ["help", "status", "new", "/foo", "/new hello", "/help me", "/stop now", "stop"];

        for (const [index, text] of texts.entries()) {
            await send(context, connectionId, update(index + 1, NOW_SECONDS, text));
        }

        expect(scheduledPaths()).toStrictEqual(texts.map(() => "messenger_respond:generateAndSendResponse"));
        expect(replies()).toHaveLength(texts.length);
        // Rows share a timestamp here, so compare as a set.
        const saved = await savedTexts();

        expect(saved).toHaveLength(texts.length);
        expect(new Set(saved)).toStrictEqual(new Set(texts));
    });

    it("learns that the paired chat is one-to-one from a direct /memory message, and from nothing else", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context } = httpContext(KEYS);
        const inGroup = JSON.stringify({
            message: {
                chat: { id: -100, type: "group" },
                date: NOW_SECONDS,
                from: { first_name: "Ada", id: Number(SENDER), is_bot: false },
                message_id: 5,
                text: "/memory",
            },
            update_id: 5,
        });

        // A group, which is not the paired chat, makes nothing deliverable.
        expect(await statusOf(send(context, connectionId, inGroup))).toBe(200);
        expect(await isDirect(connectionId)).toBe(false);

        // A direct `/memory` returns before the rest of the pipeline, yet still teaches it.
        expect(await statusOf(send(context, connectionId, update(6, NOW_SECONDS, "/memory")))).toBe(200);
        expect(await isDirect(connectionId)).toBe(true);
    });

    it("marks the paired chat one-to-one from a direct message the rate limits refuse, and never from a group or another chat", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context } = httpContext(KEYS);
        const inGroup = JSON.stringify({
            message: {
                chat: { id: -100, type: "group" },
                date: NOW_SECONDS,
                from: { first_name: "Ada", id: Number(SENDER), is_bot: false },
                message_id: 7,
                text: "hello",
            },
            update_id: 7,
        });

        rateLimit.ok = false;

        // A group, which is not the paired chat, never makes it deliverable, limited or not.
        expect(await statusOf(send(context, connectionId, inGroup))).toBe(200);
        expect(await isDirect(connectionId)).toBe(false);

        // The direct message is refused by the limit, and still counts: it came from the paired contact in the paired chat.
        expect(await statusOf(send(context, connectionId, update(8, NOW_SECONDS, "hello")))).toBe(200);
        expect(rateLimit.operations).toContain("messenger/connection:free");
        expect(await isDirect(connectionId)).toBe(true);
    });

    it("gives a group that is the paired chat only the notice, never the digest", async () => {
        const connectionId = await connection("telegram", { platformChatId: "-100", platformUserId: SENDER });
        const { context, scheduledPaths } = httpContext(KEYS);
        const inGroup = JSON.stringify({
            message: {
                chat: { id: -100, type: "group" },
                date: NOW_SECONDS,
                from: { first_name: "Ada", id: Number(SENDER), is_bot: false },
                message_id: 3,
                text: "/memory",
            },
            update_id: 3,
        });

        expect(await statusOf(send(context, connectionId, inGroup))).toBe(200);
        expect(scheduledPaths()).toStrictEqual(["messenger_respond:sendNotice"]);
    });

    it("answers no /memory, /help, /status or /new once the sender is over the rate limit", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, scheduledPaths } = httpContext(KEYS);

        rateLimit.ok = false;

        for (const [index, text] of ["/memory", "/help", "/status", "/new"].entries()) {
            expect(await statusOf(send(context, connectionId, update(index + 1, NOW_SECONDS, text)))).toBe(200);
        }

        expect(scheduledPaths()).toStrictEqual([]);
        expect(rateLimit.operations).toContain("messenger/connection:free");
    });

    it("shares the download's limit: past it, /memory gets only the try-later notice", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: SENDER });
        const { context, scheduled } = httpContext(KEYS);

        rateLimit.refuse = ["memory/export"];

        expect(await statusOf(send(context, connectionId, update(1, NOW_SECONDS, "/memory")))).toBe(200);
        expect(scheduled()).toStrictEqual([
            expect.objectContaining({
                args: expect.objectContaining({ text: expect.stringContaining("try again later") }),
                path: "messenger_respond:sendNotice",
            }),
        ]);
        expect(rateLimit.operations).toContain("memory/export:free");
    });

    it("gives a stranger's /memory only the private-bot notice", async () => {
        const connectionId = await connection("telegram", { platformChatId: "77", platformUserId: "someone-else" });
        const { context, scheduledPaths } = httpContext(KEYS);

        expect(await statusOf(send(context, connectionId, update(1, NOW_SECONDS, "/memory")))).toBe(200);
        expect(scheduledPaths()).toStrictEqual(["messenger_respond:sendNotice"]);
    });

    it("refuses a wrong secret with 401 and drops an update older than Telegram retains", async () => {
        const connectionId = await connection("telegram");
        const { context, replies } = httpContext(KEYS);

        expect(await statusOf(send(context, connectionId, update(1), "wrong"))).toBe(401);
        expect(await statusOf(send(context, connectionId, update(2, NOW_SECONDS - 25 * 60 * 60)))).toBe(200);
        expect(replies()).toHaveLength(0);
    });

    it("does not answer an unpaired stranger", async () => {
        const connectionId = await connection("telegram", {});
        const { context, replies } = httpContext(KEYS);

        expect(await statusOf(send(context, connectionId, update(1)))).toBe(200);
        expect(replies()).toHaveLength(0);
        expect(await savedTexts()).toStrictEqual([]);
    });

    it("applies the per-connection limit, answering 200 so the platform does not retry", async () => {
        const connectionId = await connection("telegram");
        const { context, replies } = httpContext(KEYS);

        rateLimit.ok = false;

        expect(await statusOf(send(context, connectionId, update(1)))).toBe(200);
        expect(replies()).toHaveLength(0);
        expect(rateLimit.operations).toContain("messenger/connection:free");
    });
});

describe("Slack through acceptInbound", () => {
    const KEYS = { slack_bot_token: "xoxb", slack_signing_secret: "slack-secret" };
    const signed = async (body: string, timestamp = NOW_SECONDS) => {
        return {
            "x-slack-request-timestamp": String(timestamp),
            "x-slack-signature": `v0=${await hmacSha256Hex(KEYS.slack_signing_secret, `v0:${String(timestamp)}:${body}`)}`,
        };
    };
    const event = (ts: string, threadTs?: string) =>
        JSON.stringify({ event: { channel: "C1", text: "hi", thread_ts: threadTs, ts, type: "message", user: SENDER }, type: "event_callback" });

    it("replies in the message's thread, once per event", async () => {
        const connectionId = await connection("slack");
        const { context, replies } = httpContext(KEYS);
        const body = event(`${String(NOW_SECONDS)}.000100`, "1799999000.000001");

        expect(await statusOf(handleSlackWebhook(context, post(body, await signed(body)), connectionId))).toBe(200);
        expect(await statusOf(handleSlackWebhook(context, post(body, await signed(body)), connectionId))).toBe(200);

        expect(replies()).toStrictEqual([expect.objectContaining({ platform: "slack", platformChatId: "C1", platformThreadTs: "1799999000.000001" })]);

        const threads = await harness.run(async (ctx: any) => await ctx.db.query("threads").collect());

        expect(threads.map((thread: { externalThreadId: string }) => thread.externalThreadId)).toStrictEqual(["slack:C1:1799999000.000001"]);
    });

    it("answers /memory typed after a bot mention in the paired direct message", async () => {
        const connectionId = await connection("slack", { platformChatId: "D1", platformUserId: SENDER });
        const { context, scheduledPaths } = httpContext(KEYS);
        const body = JSON.stringify({
            event: { channel: "D1", channel_type: "im", text: "<@U0BOT> /memory", ts: `${String(NOW_SECONDS)}.000100`, type: "message", user: SENDER },
            type: "event_callback",
        });

        expect(await statusOf(handleSlackWebhook(context, post(body, await signed(body)), connectionId))).toBe(200);
        expect(scheduledPaths()).toStrictEqual(["messenger_respond:sendMemoryDigest"]);
    });

    it("takes `help`, `status`, `new` and `stop` without the slash on Slack", async () => {
        const connectionId = await connection("slack", { platformChatId: "D1", platformUserId: SENDER });
        const { context, replies, scheduledPaths } = httpContext(KEYS);
        const dm = (text: string, ts: number) =>
            JSON.stringify({
                event: { channel: "D1", channel_type: "im", text, ts: `${String(NOW_SECONDS)}.00${String(ts)}`, type: "message", user: SENDER },
                type: "event_callback",
            });

        for (const [index, text] of ["help", "<@U0BOT> status", "new", "stop"].entries()) {
            const body = dm(text, index + 100);

            expect(await statusOf(handleSlackWebhook(context, post(body, await signed(body)), connectionId))).toBe(200);
        }

        expect(scheduledPaths()).toStrictEqual([
            "messenger_respond:sendChatCommandReply",
            "messenger_respond:sendChatCommandReply",
            "messenger_respond:sendChatCommandReply",
            "messenger_respond:sendChatCommandReply",
        ]);
        expect(replies()).toHaveLength(0);
    });

    it("resets the Slack thread /new is sent in, and tells a top-level or unknown thread there is nothing to clear", async () => {
        const connectionId = await connection("slack", { platformChatId: "D1", platformUserId: SENDER });
        const { context, scheduled } = httpContext(KEYS);
        const dm = (ts: string, threadTs?: string) =>
            JSON.stringify({
                event: { channel: "D1", channel_type: "im", text: "new", thread_ts: threadTs, ts, type: "message", user: SENDER },
                type: "event_callback",
            });
        const hello = JSON.stringify({
            event: { channel: "D1", channel_type: "im", text: "hello", ts: "1799999000.000001", type: "message", user: SENDER },
            type: "event_callback",
        });
        const inThread = dm(`${String(NOW_SECONDS)}.000300`, "1799999000.000001");
        const topLevel = dm(`${String(NOW_SECONDS)}.000400`);

        // The thread the bot answered in: "hello" made it, so a reply in it names the same thread.
        await handleSlackWebhook(context, post(hello, await signed(hello)), connectionId);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("messages", {
                    message: { content: [{ text: "answer", type: "text" }], role: "assistant" },
                    order: 1,
                    status: "success",
                    stepOrder: 1,
                    threadId: await firstThreadId(ctx),
                    tool: false,
                    userId: OWNER,
                }),
        );

        expect(await statusOf(handleSlackWebhook(context, post(inThread, await signed(inThread)), connectionId))).toBe(200);
        expect(await statusOf(handleSlackWebhook(context, post(topLevel, await signed(topLevel)), connectionId))).toBe(200);

        expect(scheduled().flatMap((entry) => (entry.args.command === "new" ? [entry.args.text] : []))).toStrictEqual([
            "Started a new conversation.",
            "Nothing to clear here. On Slack each thread is its own conversation: send new inside a thread to restart it.",
        ]);
    });

    it("hands a mentioned `status` to the command action as a chat that is not known to be one-to-one", async () => {
        const connectionId = await connection("slack", { platformChatId: "D1", platformUserId: SENDER });
        const { context, scheduled } = httpContext(KEYS);
        const mention = JSON.stringify({
            event: { channel: "C1", text: "<@U0BOT> status", ts: `${String(NOW_SECONDS)}.000200`, type: "app_mention", user: SENDER },
            type: "event_callback",
        });

        expect(await statusOf(handleSlackWebhook(context, post(mention, await signed(mention)), connectionId))).toBe(200);
        // An `app_mention` names no channel type, so it is not one-to-one; the action turns that into the bare-word notice.
        expect(scheduled().map((entry) => [entry.path, entry.args.command, entry.args.direct])).toStrictEqual([
            ["messenger_respond:sendChatCommandReply", "status", false],
        ]);
    });

    it("answers url_verification only when signed, and refuses a request signed outside the window", async () => {
        const connectionId = await connection("slack");
        const { context } = httpContext(KEYS);
        const challenge = JSON.stringify({ challenge: "abc", type: "url_verification" });

        expect(await jsonOf(handleSlackWebhook(context, post(challenge, await signed(challenge)), connectionId))).toStrictEqual({ challenge: "abc" });
        expect(await statusOf(handleSlackWebhook(context, post(challenge, {}), connectionId))).toBe(401);
        expect(await statusOf(handleSlackWebhook(context, post(challenge, await signed(challenge, NOW_SECONDS - 301)), connectionId))).toBe(401);
    });
});

describe("Discord through acceptInbound", () => {
    const keyPair = async () => (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const signed = async (pair: CryptoKeyPair, body: string, timestamp = NOW_SECONDS) => {
        const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(`${String(timestamp)}${body}`));

        return { "x-signature-ed25519": bytesToHex(new Uint8Array(signature)), "x-signature-timestamp": String(timestamp) };
    };
    const keysFor = async (pair: CryptoKeyPair) => {
        return {
            discord_bot_token: "bot",
            discord_public_key: bytesToHex(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
        };
    };
    const message = JSON.stringify({ d: { author: { id: SENDER, username: "ada" }, channel_id: "D1", content: "yo", id: "m1" }, t: "MESSAGE_CREATE" });

    it("answers a signed PING and a paired message once", async () => {
        const pair = await keyPair();
        const connectionId = await connection("discord");
        const { context, replies } = httpContext(await keysFor(pair));
        const ping = JSON.stringify({ id: "p", token: "t", type: 1 });

        expect(await jsonOf(handleDiscordWebhook(context, post(ping, await signed(pair, ping)), connectionId))).toStrictEqual({ type: 1 });

        await handleDiscordWebhook(context, post(message, await signed(pair, message)), connectionId);
        await handleDiscordWebhook(context, post(message, await signed(pair, message)), connectionId);

        expect(replies()).toStrictEqual([expect.objectContaining({ platform: "discord", platformChatId: "D1" })]);
    });

    it("answers /memory with the digest only in a one-to-one DM, never in a group DM or from the gateway", async () => {
        const pair = await keyPair();
        const connectionId = await connection("discord", { platformChatId: "D1", platformUserId: SENDER });
        const { context, scheduled, scheduledPaths } = httpContext(await keysFor(pair));
        const slash = (id: string, channelType: number) =>
            JSON.stringify({
                channel: { type: channelType },
                channel_id: "D1",
                data: { name: "memory" },
                id,
                token: "t",
                type: 2,
                user: { id: SENDER, username: "ada" },
            });
        const gateway = JSON.stringify({ d: { author: { id: SENDER, username: "ada" }, channel_id: "D1", content: "/memory", id: "m9" }, t: "MESSAGE_CREATE" });

        for (const body of [slash("i1", 1), slash("i2", 3), gateway]) {
            await handleDiscordWebhook(context, post(body, await signed(pair, body)), connectionId);
        }

        expect(scheduledPaths()).toStrictEqual(["messenger_respond:sendMemoryDigest", "messenger_respond:sendNotice", "messenger_respond:sendNotice"]);
        // A group DM is told to use the direct chat; a gateway message, which names no channel type, where else to look.
        expect(
            scheduled()
                .slice(1)
                .map((entry) => entry.args.text),
        ).toStrictEqual([
            "Send /memory in your direct chat with this bot: what it remembers about you is not shown here.",
            "On Discord, /memory isn't available in messages yet; download your memories from Memory settings.",
        ]);
    });

    it("answers /help and /status as application commands and typed messages, /status only in a one-to-one DM", async () => {
        const pair = await keyPair();
        const connectionId = await connection("discord", { platformChatId: "D1", platformUserId: SENDER });
        const { context, scheduled } = httpContext(await keysFor(pair));
        const command = (id: string, name: string, channelType: number) =>
            JSON.stringify({
                channel: { type: channelType },
                channel_id: "D1",
                data: { name },
                id,
                token: "t",
                type: 2,
                user: { id: SENDER, username: "ada" },
            });
        const typed = (id: string, content: string) =>
            JSON.stringify({ d: { author: { id: SENDER, username: "ada" }, channel_id: "D1", content, id }, t: "MESSAGE_CREATE" });
        const bodies = [
            command("i1", "help", 3),
            command("i2", "status", 1),
            command("i3", "status", 3),
            typed("m1", "/help"),
            typed("m2", "status"),
            command("i4", "new", 3),
            typed("m3", "new"),
        ];

        const answers: unknown[] = [];

        for (const body of bodies) {
            answers.push(await jsonOf(handleDiscordWebhook(context, post(body, await signed(pair, body)), connectionId)));
        }

        // A typed Discord message names no chat type (`directUnknown`), so the action never treats it as one-to-one.
        expect(scheduled().map((entry) => [entry.path, entry.args.command, entry.args.direct, entry.args.directUnknown, entry.args.text])).toStrictEqual([
            ["messenger_respond:sendChatCommandReply", "help", false, undefined, undefined],
            ["messenger_respond:sendChatCommandReply", "status", true, undefined, undefined],
            ["messenger_respond:sendChatCommandReply", "status", false, undefined, undefined],
            ["messenger_respond:sendChatCommandReply", "help", false, true, undefined],
            ["messenger_respond:sendChatCommandReply", "status", false, true, undefined],
            ["messenger_respond:sendChatCommandReply", "new", undefined, undefined, "Nothing to clear."],
            ["messenger_respond:sendChatCommandReply", "new", undefined, undefined, "Nothing to clear."],
        ]);
        // Discord shows a command as failed unless the invocation is answered; a typed message needs no answer.
        const acknowledged = { data: { content: "Working on it.", flags: 64 }, type: 4 };

        expect(answers).toStrictEqual([acknowledged, acknowledged, acknowledged, { ok: true }, { ok: true }, acknowledged, { ok: true }]);
    });

    it("answers a command interaction on a paused connection like any other request, not as working on it", async () => {
        const pair = await keyPair();
        const connectionId = await connection("discord", { platformChatId: "D1", platformUserId: SENDER, status: "paused" });
        const { context, scheduled } = httpContext(await keysFor(pair));
        const body = JSON.stringify({
            channel: { type: 1 },
            channel_id: "D1",
            data: { name: "help" },
            id: "i1",
            token: "t",
            type: 2,
            user: { id: SENDER, username: "ada" },
        });

        expect(await jsonOf(handleDiscordWebhook(context, post(body, await signed(pair, body)), connectionId))).toStrictEqual({ ok: true });
        expect(scheduled()).toStrictEqual([]);
    });

    it("refuses a correctly signed request replayed outside the window", async () => {
        const pair = await keyPair();
        const connectionId = await connection("discord");
        const { context, replies } = httpContext(await keysFor(pair));

        expect(await statusOf(handleDiscordWebhook(context, post(message, await signed(pair, message, NOW_SECONDS - 301)), connectionId))).toBe(401);
        expect(replies()).toHaveLength(0);
    });
});

describe("a paused connection", () => {
    const claimCount = async (): Promise<number> =>
        await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("idempotencyClaims").collect();

            return rows.length;
        });
    const pausedConnection = async (platform: string, status = "paused") => await connection(platform, { platformUserId: SENDER, status });

    const TELEGRAM_KEYS = { telegram_bot_token: "bot", telegram_webhook_secret: "tg-secret" };
    const telegramUpdate = JSON.stringify({
        message: {
            chat: { id: 77, type: "private" },
            date: NOW_SECONDS,
            from: { first_name: "Ada", id: Number(SENDER), is_bot: false },
            message_id: 1,
            text: "hello",
        },
        update_id: 1,
    });
    const telegram = async (context: never, connectionId: string, secret = TELEGRAM_KEYS.telegram_webhook_secret) =>
        await handleTelegramWebhook(context, post(telegramUpdate, { "x-telegram-bot-api-secret-token": secret }), connectionId);

    const SLACK_KEYS = { slack_bot_token: "xoxb", slack_signing_secret: "slack-secret" };
    const slackSigned = async (body: string) => {
        return {
            "x-slack-request-timestamp": String(NOW_SECONDS),
            "x-slack-signature": `v0=${await hmacSha256Hex(SLACK_KEYS.slack_signing_secret, `v0:${String(NOW_SECONDS)}:${body}`)}`,
        };
    };
    const slackEvent = JSON.stringify({
        event: { channel: "C1", text: "hi", ts: `${String(NOW_SECONDS)}.000100`, type: "message", user: SENDER },
        type: "event_callback",
    });

    const WHATSAPP_KEYS = { whatsapp_access_token: "tok", whatsapp_app_secret: "wa-secret", whatsapp_phone_number_id: "106540352242922" };
    const whatsappBody = JSON.stringify({
        entry: [
            {
                changes: [
                    {
                        field: "messages",
                        value: {
                            contacts: [{ profile: { name: "Ada" }, wa_id: SENDER }],
                            messages: [{ from: SENDER, id: "wamid.1", text: { body: "hi" }, timestamp: String(NOW_SECONDS), type: "text" }],
                            metadata: { phone_number_id: WHATSAPP_KEYS.whatsapp_phone_number_id },
                        },
                    },
                ],
                id: "WABA",
            },
        ],
        object: "whatsapp_business_account",
    });
    const whatsapp = async (context: never, connectionId: string, signature?: string) =>
        await handleWhatsAppWebhook(
            context,
            post(whatsappBody, {
                "x-hub-signature-256": signature ?? `sha256=${bytesToHex(await hmacSha256(WHATSAPP_KEYS.whatsapp_app_secret, whatsappBody))}`,
            }),
            connectionId,
        );

    it("answers Telegram 200 with a valid secret and drops the update", async () => {
        const connectionId = await pausedConnection("telegram");
        const { context, replies } = httpContext(TELEGRAM_KEYS);

        expect(await statusOf(telegram(context, connectionId))).toBe(200);
        expect(replies()).toHaveLength(0);
        expect(await savedTexts()).toStrictEqual([]);
        expect(await claimCount()).toBe(0);
    });

    it("still refuses a bad Telegram secret and a disconnected connection with 401", async () => {
        const { context } = httpContext(TELEGRAM_KEYS);

        expect(await statusOf(telegram(context, await pausedConnection("telegram"), "wrong"))).toBe(401);
        expect(await statusOf(telegram(context, await pausedConnection("telegram", "disconnected")))).toBe(401);
    });

    it("answers Slack 200 with a valid signature and drops the event", async () => {
        const connectionId = await pausedConnection("slack");
        const { context, replies } = httpContext(SLACK_KEYS);

        expect(await statusOf(handleSlackWebhook(context, post(slackEvent, await slackSigned(slackEvent)), connectionId))).toBe(200);
        expect(replies()).toHaveLength(0);
        expect(await savedTexts()).toStrictEqual([]);
        expect(await claimCount()).toBe(0);
    });

    it("still answers Slack url_verification while paused, and refuses a bad signature and a disconnected connection with 401", async () => {
        const { context } = httpContext(SLACK_KEYS);
        const challenge = JSON.stringify({ challenge: "abc", type: "url_verification" });
        const pausedId = await pausedConnection("slack");

        expect(await jsonOf(handleSlackWebhook(context, post(challenge, await slackSigned(challenge)), pausedId))).toStrictEqual({ challenge: "abc" });
        expect(await statusOf(handleSlackWebhook(context, post(slackEvent, {}), pausedId))).toBe(401);
        expect(
            await statusOf(handleSlackWebhook(context, post(slackEvent, await slackSigned(slackEvent)), await pausedConnection("slack", "disconnected"))),
        ).toBe(401);
    });

    it("answers WhatsApp 200 with a valid signature and drops the message", async () => {
        const connectionId = await pausedConnection("whatsapp");
        const { context, replies } = httpContext(WHATSAPP_KEYS);

        expect(await statusOf(whatsapp(context, connectionId))).toBe(200);
        expect(replies()).toHaveLength(0);
        expect(await savedTexts()).toStrictEqual([]);
        expect(await claimCount()).toBe(0);
    });

    it("still refuses a bad WhatsApp signature and a disconnected connection with 401", async () => {
        const { context } = httpContext(WHATSAPP_KEYS);

        expect(await statusOf(whatsapp(context, await pausedConnection("whatsapp"), "sha256=00"))).toBe(401);
        expect(await statusOf(whatsapp(context, await pausedConnection("whatsapp", "disconnected")))).toBe(401);
    });

    it("drops the message of an owner whose account an organization's rule or a suspension shuts out, after checking its signature", async () => {
        const connectionId = await pausedConnection("telegram", "active");
        const { context, replies } = httpContext(TELEGRAM_KEYS);

        access.status = "refused";
        expect(await statusOf(telegram(context, connectionId, "wrong"))).toBe(401);
        expect(await statusOf(telegram(context, connectionId))).toBe(200);
        expect(replies()).toHaveLength(0);

        access.status = "ok";
        expect(await statusOf(telegram(context, connectionId))).toBe(200);
        expect(replies()).toHaveLength(1);
    });

    it("accepts the same update once the connection is resumed", async () => {
        const connectionId = await pausedConnection("telegram");
        const { context, replies } = httpContext(TELEGRAM_KEYS);

        expect(await statusOf(telegram(context, connectionId))).toBe(200);
        await harness.run(async (ctx: any) => await ctx.db.patch("messengerConnections", connectionId, { status: "active" }));
        expect(await statusOf(telegram(context, connectionId))).toBe(200);
        expect(replies()).toHaveLength(1);
    });
});

describe("a WeChat body", () => {
    const wechat = async (body: string) =>
        await handleWeChatWebhook(
            httpContext({}).context as never,
            new Request("https://x/messenger/hook?encrypt_type=aes", { body, method: "POST" }),
            await connection("wechat"),
        );

    it("over its limit is refused before any field is read", async () => {
        expect(await statusOf(wechat(`<xml><Encrypt>${" ".repeat(MAX_WECHAT_BODY_CHARS)}`))).toBe(413);
    });

    it("within its limit is read, and refused for want of a signature", async () => {
        expect(await statusOf(wechat(`<xml><Encrypt>${" ".repeat(MAX_WECHAT_BODY_CHARS - 100)}`))).toBe(401);
    });
});
