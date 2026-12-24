/**
 * `/stop` against the real schema: what `stopMessengerChat` answers and what it leaves behind for the reply action to read
 * (`stopRequested`). That the reply acts on it is `respond.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claimFence, MESSENGER_RUN_SCOPE, MESSENGER_RUN_TTL_MS, MESSENGER_STOP_SCOPE, releaseClaim } from "../lib/claim-once";
import { patchRow } from "../lib/patch";
import schema from "../schema";
import { findOrCreateMessengerThread, saveMessengerMessage, stopMessengerChat, stopRequested } from "./functions";

// The answer `stopMessengerChat` schedules in its own transaction, as the mutation hands it over.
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

const userSays = async (text: string): Promise<string> => {
    const saved = await run(async (ctx) => await ctx.runMutation(saveMessengerMessage, { text, threadId, userId: OWNER }));

    return saved.messageId;
};

const botSays = async (order: number, status: "pending" | "success" = "success"): Promise<void> => {
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: { content: [{ text: "an answer", type: "text" }], role: "assistant" },
                order,
                status,
                stepOrder: 1,
                threadId,
                tool: false,
                userId: OWNER,
            }),
    );
};

const ANSWER = { inboundAt: 1, platform: "telegram", platformChatId: "77" };

/** `/stop` from the paired contact (`4242`). */
const stop = async (externalThreadId = CHAT, userId = OWNER, platformUserId = "4242") =>
    await run(async (ctx) => await ctx.runMutation(stopMessengerChat, { answer: ANSWER, connectionId, externalThreadId, platformUserId, userId }));

/** A reply that is being written: the marker its action takes before the model is called. */
const startRun = async (): Promise<number> => {
    const claimedAt = await run(async (ctx) => await claimFence(ctx, MESSENGER_RUN_SCOPE, threadId, { ttlMs: MESSENGER_RUN_TTL_MS, userId: OWNER }));

    return claimedAt as number;
};

const stopAsked = async (fields: { newestUserMessageId?: string; runClaimedAt?: number }): Promise<boolean> =>
    await run(async (ctx) => await ctx.runQuery(stopRequested, { threadId, ...fields }));

const answers = (): unknown[] => scheduledAnswers.jobs.map((job) => job.args.text);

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
    const opened = await run(
        async (ctx) =>
            await ctx.runMutation(findOrCreateMessengerThread, {
                externalThreadId: CHAT,
                messengerConnectionId: connectionId,
                source: "telegram",
                userId: OWNER,
            }),
    );

    threadId = opened.threadId;
    await userSays("first question");
    await botSays(0);
});

afterEach(() => {
    scheduledAnswers.jobs.length = 0;
    harness.close();
});

describe("/stop on a messenger chat", () => {
    it("says nothing is running when the last message is answered, and sets nothing", async () => {
        expect(await stop()).toBe("nothing");
        expect(answers()).toStrictEqual(["Nothing is running."]);
        expect(await run(async (ctx) => await ctx.db.query("idempotencyClaims").collect())).toStrictEqual([]);
    });

    it("stops the reply that is running, and names it so a later reply is not stopped", async () => {
        await userSays("second question");

        const first = await startRun();

        expect(await stop()).toBe("stopped");
        expect(answers()).toStrictEqual(["Stopped. The reply in progress is not sent; what it used is still charged."]);
        expect(await stopAsked({ runClaimedAt: first })).toBe(true);

        // The run ended; the next one has a marker of its own and is not covered by that stop.
        await run(async (ctx) => await releaseClaim(ctx, MESSENGER_RUN_SCOPE, threadId, first));
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });

        const second = await startRun();

        expect(second).not.toBe(first);
        expect(await stopAsked({ runClaimedAt: second })).toBe(false);
    });

    it("answers a second /stop for the same run with `stopping`", async () => {
        await startRun();

        expect(await stop()).toBe("stopped");
        expect(await stop()).toBe("stopping");
        expect(answers()).toStrictEqual(["Stopped. The reply in progress is not sent; what it used is still charged.", "Already stopping."]);
    });

    it("stops a reply that has not started: the newest message has no reply and no marker yet", async () => {
        const second = await userSays("second question");

        expect(await stop()).toBe("stopped");
        expect(await stopAsked({ newestUserMessageId: second })).toBe(true);
        // Another message is answered normally.
        const third = await userSays("third question");

        expect(await stopAsked({ newestUserMessageId: third })).toBe(false);
    });

    it("does not call a prompt that has sat unanswered for long a reply on its way", async () => {
        const claimedAtRows = await run(async (ctx) => await ctx.db.query("messages").collect());
        const prompt = claimedAtRows.find((row: any) => row.message?.role === "user");

        // The newest row is the sender's, but it is old: its reply action is long dead.
        await run(async (ctx) => await ctx.db.delete("messages", claimedAtRows.find((row: any) => row.message?.role === "assistant")._id));
        vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });

        try {
            expect(prompt).toBeDefined();
            expect(await stop()).toBe("nothing");
        } finally {
            vi.useRealTimers();
        }
    });

    it("never creates a thread: a chat with none has nothing to stop", async () => {
        expect(await stop("telegram:999")).toBe("nothing");
        expect(await run(async (ctx) => await ctx.db.query("threads").collect())).toHaveLength(1);
    });

    it("answers a locked chat with nothing, and sets nothing, so a locked chat's run state is not told", async () => {
        await userSays("second question");
        await startRun();
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now() }));

        expect(await stop()).toBe("silent");
        expect(answers()).toStrictEqual([]);
        const claims = await run(async (ctx) => await ctx.db.query("idempotencyClaims").collect());

        expect(claims.filter((claim: any) => claim.scope === MESSENGER_STOP_SCOPE)).toStrictEqual([]);
    });

    it("reads the pairing at the write: another contact, no contact, another owner and a deleted connection are not answered", async () => {
        await userSays("second question");
        await startRun();

        expect(await stop(CHAT, OWNER, "someone-who-is-not-paired")).toBe("silent");
        expect(await stop(CHAT, OTHER)).toBe("silent");

        await run(
            async (ctx) =>
                await patchRow(ctx.db, "messengerConnections", await ctx.db.get("messengerConnections", connectionId), { platformUserId: undefined }),
        );

        expect(await stop()).toBe("silent");

        await run(async (ctx) => await ctx.db.delete("messengerConnections", connectionId));

        expect(await stop()).toBe("silent");
        expect(answers()).toStrictEqual([]);
        expect(await run(async (ctx) => await ctx.db.query("idempotencyClaims").collect())).toHaveLength(1);
    });

    it("schedules its answer in the same transaction, on the owner's shard, with the retry", async () => {
        await stop();

        expect(scheduledAnswers.jobs).toHaveLength(1);
        expect(scheduledAnswers.jobs[0]).toMatchObject({
            args: { command: "stop", connectionId, platform: "telegram", platformChatId: "77", platformUserId: "4242", userId: OWNER },
            retry: { backoff: "exponential", baseMs: 2000, maxAttempts: 4 },
            shardKey: OWNER,
        });
    });

    it("lets a stop lapse with the run it was for", async () => {
        await userSays("second question");

        const claimedAt = await startRun();

        await stop();
        vi.useFakeTimers({ now: Date.now() + MESSENGER_RUN_TTL_MS + 1000, toFake: ["Date"] });

        try {
            expect(await stopAsked({ runClaimedAt: claimedAt })).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});
