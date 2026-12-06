/**
 * An owner-initiated message to the paired chat: the pairing is re-read before the send, a group chat or a changed
 * pairing sends nothing, and a failure never carries the bot token or the platform's words. The platforms' HTTP is
 * faked; the pairing rules and the outcome mapping are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../test/registered-api";

import type { PairedChat } from "./outbound";

vi.mock("../_generated/api", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));
vi.mock("../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

const { sendToPairedChat } = await import("./outbound");

const TOKEN = "123456:SECRET-bot-token";

const TELEGRAM: PairedChat = { connectionId: "conn-1" as never, platform: "telegram", platformChatId: "555", platformUserId: "555", userId: "user-a" };
const SLACK: PairedChat = { connectionId: "conn-2" as never, platform: "slack", platformChatId: "D123", platformUserId: "U123", userId: "user-a" };

const paired = (target: PairedChat, changes: Record<string, unknown> = {}) => {
    return {
        direct: true,
        platform: target.platform,
        platformChatId: target.platformChatId,
        platformUserId: target.platformUserId,
        status: "active",
        userId: target.userId,
        ...changes,
    };
};

/** The rows `getConnectionById` answers with, one per read; the last one repeats. */
let reads: (Record<string, unknown> | null)[];
let fetchCalls: { body: unknown; url: string }[];
let fetchImpl: () => Promise<Response>;
/** Reads (by query path) that reject once, as a transient failure does. */
let failing: string[];

const ctx = () => {
    let read = 0;

    return {
        runQuery: async (path: string) => {
            const failure = failing.indexOf(path);

            if (failure !== -1) {
                failing.splice(failure, 1);

                throw new Error(`the read failed: https://api.telegram.org/bot${TOKEN}/getMe`);
            }

            if (path === "messenger_functions:getConnectionById") {
                const row = reads[Math.min(read, reads.length - 1)];

                read += 1;

                return row;
            }

            if (path === "auth_functions:getDecryptedMessengerKeysQuery") {
                return { slack_bot_token: "xoxb-SECRET", telegram_bot_token: TOKEN };
            }

            throw new Error(`unexpected query ${path}`);
        },
    } as never;
};

/** Everything the code under test wrote to the console. */
let logged: unknown[][];

beforeEach(() => {
    reads = [paired(TELEGRAM)];
    failing = [];
    fetchCalls = [];
    fetchImpl = async () => new Response('{"ok":true}', { status: 200 });
    logged = [];

    for (const method of ["error", "info", "log", "warn"] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
            logged.push(args);
        });
    }

    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
        fetchCalls.push({ body: JSON.parse(init.body), url });

        return await fetchImpl();
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("sendToPairedChat", () => {
    it("sends plain text to the paired Telegram chat", async () => {
        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ status: "sent" });
        expect(fetchCalls).toEqual([
            { body: { chat_id: "555", link_preview_options: { is_disabled: true }, text: "hello" }, url: `https://api.telegram.org/bot${TOKEN}/sendMessage` },
        ]);
    });

    it("sends to the paired Slack chat, and a Slack refusal is a final failure", async () => {
        reads = [paired(SLACK)];
        await expect(sendToPairedChat(ctx(), SLACK, "hello")).resolves.toEqual({ status: "sent" });
        expect(fetchCalls[0]).toMatchObject({
            body: { channel: "D123", mrkdwn: false, text: "hello", unfurl_links: false, unfurl_media: false },
            url: "https://slack.com/api/chat.postMessage",
        });

        fetchImpl = async () => new Response('{"ok":false,"error":"channel_not_found"}', { status: 200 });
        await expect(sendToPairedChat(ctx(), SLACK, "hello")).resolves.toEqual({ reason: "rejected", status: "failed" });
    });

    it("does not call a Telegram answer of ok: false a delivery, and keeps its words out of the outcome", async () => {
        fetchImpl = async () => new Response(`{"ok":false,"description":"Forbidden: ${TOKEN}"}`, { status: 200 });

        const outcome = await sendToPairedChat(ctx(), TELEGRAM, "hello");

        expect(outcome).toEqual({ reason: "rejected", status: "failed" });
        expect(JSON.stringify([outcome, logged])).not.toContain("SECRET");
    });

    it("sends a hostile name to Slack as entities, so it cannot become a link or a mention", async () => {
        reads = [paired(SLACK)];

        await sendToPairedChat(ctx(), SLACK, '"<https://evil.example|Open> <!here> & co" has a result.\nhttps://app.example/chat/t1');

        expect(fetchCalls[0]?.body).toMatchObject({
            mrkdwn: false,
            text: '"&lt;https://evil.example|Open&gt; &lt;!here&gt; &amp; co" has a result.\nhttps://app.example/chat/t1',
        });
    });

    it.each([
        ["a group chat (not known to be one-to-one)", { direct: undefined }],
        ["a chat of another contact", { platformUserId: "someone-else" }],
        ["another chat", { platformChatId: "999" }],
        ["a paused connection", { status: "paused" }],
        ["a connection still stopping its announcements", { deliveryClearing: true }],
        ["another owner's connection", { userId: "user-b" }],
        ["a platform with no rule for it", { platform: "discord" }],
    ])("refuses %s, and nothing is sent", async (_name, changes) => {
        reads = [paired(TELEGRAM, changes)];

        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toMatchObject({ status: "refused" });
        expect(fetchCalls).toEqual([]);
    });

    it("refuses a connection that is gone", async () => {
        reads = [null];

        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toMatchObject({ status: "refused" });
        expect(fetchCalls).toEqual([]);
    });

    it("refuses when the pairing changed while the keys were read", async () => {
        reads = [paired(TELEGRAM), paired(TELEGRAM, { platformUserId: "new-contact" })];

        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ reason: "pairing_changed", status: "refused" });
        expect(fetchCalls).toEqual([]);
    });

    it("retries only for a rate limit or a server error, and not for a timeout, which may have been delivered", async () => {
        fetchImpl = async () => new Response("", { status: 429 });
        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ reason: "http_429", status: "retry" });

        fetchImpl = async () => new Response("", { status: 502 });
        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ reason: "http_502", status: "retry" });

        fetchImpl = async () => new Response("", { status: 403 });
        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ reason: "http_403", status: "failed" });

        fetchImpl = async () => {
            throw new DOMException("The operation timed out", "TimeoutError");
        };
        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ reason: "timeout", status: "failed" });
    });

    it("keeps the retry a rate limit or a server error asks for when the body of that answer cannot be cancelled, on both platforms", async () => {
        const stuck = (status: number) =>
            new Response(
                new ReadableStream({
                    cancel() {
                        throw new Error("cannot cancel");
                    },
                }),
                { status },
            );

        fetchImpl = async () => stuck(429);
        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ reason: "http_429", status: "retry" });

        reads = [paired(SLACK)];
        fetchImpl = async () => stuck(503);
        await expect(sendToPairedChat(ctx(), SLACK, "hello")).resolves.toEqual({ reason: "http_503", status: "retry" });

        fetchImpl = async () => stuck(403);
        await expect(sendToPairedChat(ctx(), SLACK, "hello")).resolves.toEqual({ reason: "http_403", status: "failed" });
    });

    it("does not retry when the answer's body cannot be read for a timeout or a reset, on both platforms: the message may have been taken", async () => {
        const unreadable = () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.error(new DOMException("The operation timed out", "TimeoutError"));
                    },
                }),
                { status: 200 },
            );

        fetchImpl = async () => unreadable();
        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ reason: "timeout", status: "failed" });

        reads = [paired(SLACK)];
        await expect(sendToPairedChat(ctx(), SLACK, "hello")).resolves.toEqual({ reason: "timeout", status: "failed" });

        // A body that arrives but is not JSON is a final refusal, not a retry.
        fetchImpl = async () => new Response("<html>", { status: 200 });
        await expect(sendToPairedChat(ctx(), SLACK, "hello")).resolves.toEqual({ reason: "rejected", status: "failed" });
    });

    it("composes a text that depends on the world only after the last check, and never for a refused send", async () => {
        const order: string[] = [];
        const compose = async () => {
            order.push(`compose after ${String(fetchCalls.length)} sends`);

            return "composed";
        };

        await sendToPairedChat(ctx(), TELEGRAM, compose);
        expect(order).toEqual(["compose after 0 sends"]);
        expect(fetchCalls[0]?.body).toMatchObject({ text: "composed" });

        reads = [paired(TELEGRAM, { platformUserId: "someone-else" })];
        await sendToPairedChat(ctx(), TELEGRAM, compose);
        expect(order).toHaveLength(1);
    });

    it.each(["messenger_functions:getConnectionById", "auth_functions:getDecryptedMessengerKeysQuery"])(
        "turns a read of %s that rejects into a retryable failure with a fixed reason, and the next attempt sends",
        async (path) => {
            failing = [path];

            const outcome = await sendToPairedChat(ctx(), TELEGRAM, "hello");

            expect(outcome).toEqual({ reason: "read_failed", status: "retry" });
            expect(fetchCalls).toEqual([]);
            expect(JSON.stringify([outcome, logged])).not.toContain("SECRET");

            await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ status: "sent" });
        },
    );

    it("treats a text that cannot be composed as the same retryable failure, and sends nothing", async () => {
        const outcome = await sendToPairedChat(ctx(), TELEGRAM, async () => {
            throw new Error(`the lock read failed: https://x/bot${TOKEN}`);
        });

        expect(outcome).toEqual({ reason: "read_failed", status: "retry" });
        expect(fetchCalls).toEqual([]);
        expect(JSON.stringify([outcome, logged])).not.toContain("SECRET");
    });

    it("keeps a refusal final: a pairing that no longer matches is not a read failure and is not retried", async () => {
        reads = [paired(TELEGRAM, { platformUserId: "someone-else" })];

        await expect(sendToPairedChat(ctx(), TELEGRAM, "hello")).resolves.toEqual({ reason: "pairing_changed", status: "refused" });
    });

    it("leaves the bot token and the platform's words out of the outcome and the logs", async () => {
        fetchImpl = async () => new Response(`{"description":"Forbidden: ${TOKEN} blocked"}`, { status: 403 });
        const refused = await sendToPairedChat(ctx(), TELEGRAM, "hello");

        fetchImpl = async () => {
            throw new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage`);
        };
        const thrown = await sendToPairedChat(ctx(), TELEGRAM, "hello");

        expect(thrown).toEqual({ reason: "network", status: "failed" });
        expect(JSON.stringify([refused, thrown, logged])).not.toContain("SECRET");
        expect(JSON.stringify([refused, thrown, logged])).not.toContain("Forbidden");
    });
});
