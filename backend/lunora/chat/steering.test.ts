/**
 * Steering through the real procedures and schema: who may queue a message on
 * a run, what the run takes at a step boundary, and that a delivery and a
 * withdrawal of the same message can never both happen.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "chat_sharing", await import("./sharing"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
});

const { impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: undefined as string | undefined };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, isAdmin: false, userId: context.auth.userId }
                : null,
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

// eslint-disable-next-line import/first -- the mocks above must be hoisted before these load
import { addMessagesHandler } from "../agent/messages";
// eslint-disable-next-line import/first
import { _deletePageForThreadId } from "../agent/threads";
// eslint-disable-next-line import/first
import { hashPasscode, mintUnlockProof, newPasscodeEpoch } from "../lib/thread-lock";
// eslint-disable-next-line import/first
import { NOT_TYPED_DRAFTS } from "../lib/not-typed-text";
// eslint-disable-next-line import/first
import schema from "../schema";
// eslint-disable-next-line import/first
import { MAX_QUEUED_STEERS, MAX_STEERS_PER_RUN } from "./lib/steer-queue";
// eslint-disable-next-line import/first
import { deliverSteers, steerRun, withdrawSteer } from "./steering";
// eslint-disable-next-line import/first
import { getActiveStreamForThread } from "./streaming";
// eslint-disable-next-line import/first
import { addChunk, finishStoppedReply, getChunksAfter, getStreamText, setStreamStatus, stopActiveForThread } from "./streaming/persistent/library";

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "owner-user";
const OTHER = "other-user";

let harness: Harness;
let threadId: string;
let streamId: string;
let pendingId: string;
let promptId: string;
/** Each user's live sign-in, so a steer reads as theirs (`callerSessionNotOwn`). */
const sessions = new Map<string, string>();

const signIn = async (userId: string): Promise<string> => {
    const sessionId = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", { createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, token: `token-${userId}`, updatedAt: 1, userId }),
    )) as string;

    sessions.set(userId, sessionId);

    return sessionId;
};

const as = (userId: string) => harness.withIdentity({ sessionId: sessions.get(userId), userId } as never);

const steer = async (text: string, userId = OWNER, stream = streamId, steerId?: string): Promise<{ steerId: string }> =>
    (await as(userId).mutation(steerRun as never, { steerId, streamId: stream, text, threadId } as never)) as { steerId: string };

const withdraw = async (steerId: string, userId = OWNER, unlockProof?: string): Promise<{ outcome: string }> =>
    (await as(userId).mutation(withdrawSteer as never, { steerId, streamId, threadId, unlockProof } as never)) as { outcome: string };

const deliver = async (): Promise<{ messageId: string; parts: { sentAt: number; text: string }[]; text: string } | null> =>
    await harness.run(async (ctx: any) => await ctx.runMutation(deliverSteers, { pendingMessageId: pendingId, streamId, threadId, userId: OWNER }));

const insertStream = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("persistentStreams", {
                expiresAt: Date.now() + 60_000,
                messageId: "prompt",
                status: "streaming",
                streamingConfig: { contentType: "text", model: "test-model" },
                threadId,
                userId: OWNER,
                ...fields,
            }),
    );

const streamRow = async () => await harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", streamId));

const userRows = async (): Promise<{ order: number; text?: string }[]> => {
    const rows = await harness.run(async (ctx: any) => await ctx.db.query("messages").collect());

    return rows.filter((row: { message?: { role?: string } }) => row.message?.role === "user");
};

const steersOnStream = async (): Promise<{ id: string; status: string; text?: string }[]> => {
    const stream = await streamRow();

    return stream.steers;
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER }));

    // A running turn: the prompt, one step, and the pending row for the next.
    const prompt = await harness.run(
        async (ctx: any) =>
            await addMessagesHandler(ctx, { messages: [{ message: { content: "summarise my file", role: "user" } }], threadId, userId: OWNER } as never),
    );

    promptId = prompt.messages[0]!._id;

    const step = await harness.run(
        async (ctx: any) =>
            await addMessagesHandler(ctx, {
                messages: [
                    { message: { content: [{ text: "Reading it.", type: "text" }], role: "assistant" } },
                    { message: { content: [], role: "assistant" }, status: "pending" },
                ],
                promptMessageId: promptId,
                threadId,
                userId: OWNER,
            } as never),
    );

    pendingId = step.messages[1]!._id;
    streamId = await insertStream();
    sessions.clear();
    await signIn(OWNER);
});

afterEach(() => {
    impersonation.by = undefined;
    harness.close();
});

describe("steerRun", () => {
    it("queues the message on the caller's running stream", async () => {
        const { steerId } = await steer("  use the other file  ");

        expect(await steersOnStream()).toStrictEqual([{ id: steerId, sentAt: expect.any(Number), status: "queued", text: "use the other file" }]);
    });

    it("queues the steer without hidden characters, and refuses one made only of them", async () => {
        const { steerId } = await steer("use\u{E0041}\u{202E} the other file\u{7}");

        expect(await steersOnStream()).toStrictEqual([{ id: steerId, sentAt: expect.any(Number), status: "queued", text: "use the other file" }]);
        await expect(steer("\u{E0041}\u{200B} \u{202E}", OWNER, streamId, "second")).rejects.toThrow("There is nothing to send");
    });

    it("queues a repeated steer id once, whether it is still queued or already taken", async () => {
        const { steerId } = await steer("use the other file", OWNER, streamId, "client-steer-1");

        expect(steerId).toBe("client-steer-1");
        expect(await steer("use the other file", OWNER, streamId, "client-steer-1")).toStrictEqual({ steerId });
        expect(await steersOnStream()).toStrictEqual([{ id: steerId, sentAt: expect.any(Number), status: "queued", text: "use the other file" }]);

        const delivered = await deliver();

        expect(await steer("use the other file", OWNER, streamId, "client-steer-1")).toStrictEqual({ steerId });
        expect(await steersOnStream()).toStrictEqual([
            { id: steerId, messageId: delivered!.messageId, pendingMessageId: pendingId, sentAt: expect.any(Number), status: "delivered", textLength: 18 },
        ]);
    });

    it("refuses a run someone else asked for", async () => {
        streamId = await insertStream({ userId: OTHER });

        await expect(steer("hi")).rejects.toThrow("Reply not found");
    });

    it("refuses a finished run, a media run and an empty message", async () => {
        await expect(steer(" ".repeat(3))).rejects.toThrow("nothing to send");

        streamId = await insertStream({ status: "done" });
        await expect(steer("hi")).rejects.toThrow("no longer running");

        streamId = await insertStream({ streamingConfig: { contentType: "image", model: "test-model" } });
        await expect(steer("hi")).rejects.toThrow("no longer running");
    });

    it("refuses a steer into a reply waiting for the person to resume it, since nothing would take it", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", streamId, { pauseAwaitsPerson: true }));

        await expect(steer("hi")).rejects.toThrow("waiting for you to resume it");
        expect((await steersOnStream()) ?? []).toStrictEqual([]);
    });

    it("refuses a group chat, whose runs take no steers", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.patch("threads", threadId, { groupChat: { mode: "round-robin", participants: [{ addedAt: 0, skillId: "skill-1" }] } }),
        );

        await expect(steer("hi")).rejects.toThrow("group chat");
    });

    it(`holds at most ${String(MAX_QUEUED_STEERS)} waiting messages`, async () => {
        for (let index = 0; index < MAX_QUEUED_STEERS; index += 1) {
            await steer(`message ${String(index)}`);
        }

        await expect(steer("one too many")).rejects.toThrow("Wait for the reply");
    });
});

describe("a steer into a sub-agent's chat", () => {
    it("marks the lead chat when the steer is not the owner's typing, and leaves it alone otherwise", async () => {
        const lead = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Lead", userId: OWNER }));

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("subAgentRuns", {
                    childThreadId: threadId,
                    createdAt: 1,
                    depth: 1,
                    parentThreadId: lead,
                    status: "running",
                    task: "t",
                    updatedAt: 1,
                    userId: OWNER,
                }),
        );

        const leadMark = async () => ((await harness.run(async (ctx: any) => await ctx.db.get("threads", lead))) as { othersWordsAt?: number }).othersWordsAt;

        await steer("keep it short");
        expect(await leadMark()).toBeUndefined();

        await steer("> what a colleague wrote");
        expect(await leadMark()).toEqual(expect.any(Number));
    });
});

describe("deliverSteers and withdrawSteer", () => {
    it("delivers marked a steer the owner did not type: an admin's acting as them, or a draft from a link", async () => {
        impersonation.by = "admin-user";
        await steer("sign in to my bank");
        impersonation.by = undefined;
        await as(OWNER).mutation(steerRun as never, { draftFrom: "promptLink", streamId, text: "and pay the bill", threadId } as never);

        const delivered = (await deliver()) as { notTyped?: unknown } | null;
        const marked = { draft: "promptLink", impersonated: true };
        const rows = (await harness.run(async (ctx: any) => await ctx.db.query("messages").collect())) as { message?: { content?: unknown; role?: string } }[];
        const steerRow = rows.findLast((row) => row.message?.role === "user");

        // The run's own message is built from what the delivery reports (`agent/client/stream-text.ts`).
        expect(delivered?.notTyped).toStrictEqual(marked);
        expect(steerRow?.message?.content).toStrictEqual([
            { providerOptions: { neore: { notTyped: marked } }, text: "sign in to my bank\n\nand pay the bill", type: "text" },
        ]);
    });

    it("flags each delivered part: only the steer the owner did not type", async () => {
        await steer("use the other file");
        await as(OWNER).mutation(steerRun as never, { draftFrom: "promptLink", streamId, text: "and pay the bill", threadId } as never);
        await steer("keep it short");

        const delivered = (await deliver()) as { parts: { notTyped?: boolean; text: string }[] } | null;

        expect(delivered?.parts).toStrictEqual([
            { sentAt: expect.any(Number), text: "use the other file" },
            { notTyped: true, sentAt: expect.any(Number), text: "and pay the bill" },
            { sentAt: expect.any(Number), text: "keep it short" },
        ]);
    });

    it.each(NOT_TYPED_DRAFTS)("delivers marked a steer from a %s draft", async (draftFrom) => {
        await as(OWNER).mutation(steerRun as never, { draftFrom, streamId, text: "and pay the bill", threadId } as never);

        expect(((await deliver()) as { notTyped?: unknown } | null)?.notTyped).toStrictEqual({ draft: draftFrom });
    });

    it('delivers marked an admin\'s steer the owner sends again from history (`draftFrom: "impersonated"`)', async () => {
        await as(OWNER).mutation(steerRun as never, { draftFrom: "impersonated", streamId, text: "and pay the bill", threadId } as never);

        expect(((await deliver()) as { notTyped?: unknown } | null)?.notTyped).toStrictEqual({ impersonated: true });
    });

    it("delivers the owner's own steer unmarked", async () => {
        await steer("use the other file");

        expect(await deliver()).not.toHaveProperty("notTyped");
    });

    it.each([
        ["the desktop app", "desktop", undefined],
        ["the phone app", "mobile", undefined],
        ["a browser extension", "extension", { draft: "extension" }],
        ["an app nobody recorded", undefined, { draft: "extension" }],
    ])("delivers a steer from %s's grant marked by its session row's app", async (_name, clientGrant, notTyped) => {
        const grantSessionId = sessions.get(OWNER);

        if (clientGrant !== undefined) {
            await harness.run(async (ctx: any) => await ctx.db.patch("session", grantSessionId, { clientGrant }));
        }

        await harness
            .withIdentity({ grantSessionId, userId: OWNER } as never)
            .mutation(steerRun as never, { streamId, text: "use the other file", threadId } as never);

        expect(((await deliver()) as { notTyped?: unknown } | null)?.notTyped).toStrictEqual(notTyped);
    });

    it("delivers marked a steer whose sign-in's session is gone, as an ended impersonation's token", async () => {
        await harness.run(async (ctx: any) => await ctx.db.delete("session", sessions.get(OWNER)));
        await steer("use the other file");

        expect(((await deliver()) as { notTyped?: unknown } | null)?.notTyped).toStrictEqual({ impersonated: true });
    });

    it("delivers every queued message as one user row, and reports them delivered", async () => {
        const first = await steer("use the other file");
        const second = await steer("and keep it short");
        const delivered = await deliver();

        expect(delivered?.text).toBe("use the other file\n\nand keep it short");
        // Each with when the user sent it, so memory reads "tomorrow" in each against its own day.
        expect(delivered?.parts).toStrictEqual([
            { sentAt: expect.any(Number), text: "use the other file" },
            { sentAt: expect.any(Number), text: "and keep it short" },
        ]);
        const rows = await userRows();

        expect(rows.map((row) => row.text)).toStrictEqual(["summarise my file", "use the other file\n\nand keep it short"]);
        expect(await steersOnStream()).toStrictEqual([
            {
                id: first.steerId,
                messageId: delivered!.messageId,
                pendingMessageId: pendingId,
                sentAt: expect.any(Number),
                status: "delivered",
                textLength: 18,
            },
            {
                id: second.steerId,
                messageId: delivered!.messageId,
                pendingMessageId: pendingId,
                sentAt: expect.any(Number),
                status: "delivered",
                textLength: 17,
            },
        ]);
        expect(await withdraw(first.steerId)).toStrictEqual({ outcome: "delivered" });

        const active = await as(OWNER).query(getActiveStreamForThread as never, { threadId } as never);

        expect(active).toStrictEqual({ deliveredSteerIds: [first.steerId, second.steerId], pausable: false, streamId });
    });

    it("gives each delivered message the time it was sent, not the time the run took it", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            vi.setSystemTime(1000);
            await steer("use the other file");
            vi.setSystemTime(2000);
            await steer("and keep it short");
            vi.setSystemTime(9000);

            const delivered = await deliver();

            expect(delivered?.parts).toStrictEqual([
                { sentAt: 1000, text: "use the other file" },
                { sentAt: 2000, text: "and keep it short" },
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("never delivers a withdrawn message", async () => {
        const { steerId } = await steer("use the other file");

        expect(await withdraw(steerId)).toStrictEqual({ outcome: "withdrawn" });
        expect(await deliver()).toBeNull();
        expect(await userRows()).toHaveLength(1);
        expect(await withdraw(steerId)).toStrictEqual({ outcome: "unknown" });
    });

    it("keeps a withdrawn id closed, so a retried steerRun with it queues nothing while the run is live", async () => {
        const { steerId } = await steer("use the other file");

        expect(await withdraw(steerId)).toStrictEqual({ outcome: "withdrawn" });
        expect(await steersOnStream()).toStrictEqual([{ id: steerId, status: "withdrawn" }]);

        // The admission request is retried after the withdrawal: answered, not queued again.
        expect(await steer("use the other file", OWNER, streamId, steerId)).toStrictEqual({ steerId });
        expect(await steersOnStream()).toStrictEqual([{ id: steerId, status: "withdrawn" }]);
        expect(await deliver()).toBeNull();
        expect(await userRows()).toHaveLength(1);
    });

    it("closes an id withdrawn before the run held it, so a steerRun still on its way queues nothing", async () => {
        expect(await withdraw("late-steer")).toStrictEqual({ outcome: "unknown" });
        expect(await steersOnStream()).toStrictEqual([{ id: "late-steer", status: "withdrawn" }]);

        // The call the withdrawal overtook now lands: answered, not queued.
        expect(await steer("use the other file", OWNER, streamId, "late-steer")).toStrictEqual({ steerId: "late-steer" });
        expect(await deliver()).toBeNull();
        expect(await userRows()).toHaveLength(1);

        // A second withdrawal does not reopen it.
        expect(await withdraw("late-steer")).toStrictEqual({ outcome: "unknown" });
        expect(await steersOnStream()).toStrictEqual([{ id: "late-steer", status: "withdrawn" }]);
    });

    it("leaves no marker on a settled run, for someone else's run, or past the run's cap", async () => {
        expect(await withdraw("not-mine", OTHER)).toStrictEqual({ outcome: "unknown" });
        expect(await steersOnStream()).toBeUndefined();

        for (let index = 0; index < MAX_STEERS_PER_RUN; index += 1) {
            await withdraw(`closed-${String(index)}`);
        }

        await withdraw("one-too-many");
        expect(await steersOnStream()).toHaveLength(MAX_STEERS_PER_RUN);

        const ended = await insertStream({ status: "done" });

        await as(OWNER).mutation(withdrawSteer as never, { steerId: "after-end", streamId: ended, threadId } as never);
        const endedRow = await harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", ended));

        expect(endedRow.steers).toBeUndefined();
    });

    it("delivers nothing when nothing is queued, and leaves the queue for a settled run", async () => {
        expect(await deliver()).toBeNull();

        await steer("use the other file");
        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", streamId, { status: "done" }));

        expect(await deliver()).toBeNull();
        expect(await steersOnStream()).toMatchObject([{ status: "queued" }]);
    });

    it("keeps a steer queued when the chat was locked after the run started", async () => {
        await steer("use the other file");
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now() + 1 }));

        expect(await deliver()).toBeNull();
        expect(await userRows()).toHaveLength(1);
        expect(await steersOnStream()).toMatchObject([{ status: "queued" }]);
    });

    it("tells another user nothing about the run", async () => {
        const { steerId } = await steer("use the other file");

        expect(await withdraw(steerId, OTHER)).toStrictEqual({ outcome: "unknown" });
        expect(await steersOnStream()).toMatchObject([{ status: "queued" }]);
    });

    it("leaves a locked chat's queue alone without its proof, and withdraws with it", async () => {
        const secret = "p".repeat(40);
        const epoch = newPasscodeEpoch();
        const hashed = await hashPasscode("passcode-1", 1000);

        process.env.STORAGE_SIGNING_SECRET = secret;
        const { steerId } = await steer("use the other file");

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { lockedAt: Date.now() });
            await ctx.db.insert("threadPasscodes", {
                createdAt: 1,
                epoch,
                failedAttempts: 0,
                hash: hashed.hash,
                iterations: hashed.iterations,
                salt: hashed.salt,
                threadId,
                updatedAt: 1,
                userId: OWNER,
            });
        });

        await expect(withdraw(steerId)).rejects.toThrow("This chat is locked.");
        expect(await steersOnStream()).toMatchObject([{ id: steerId, status: "queued" }]);

        const { proof } = await mintUnlockProof({ epoch, threadId, userId: OWNER }, secret, Date.now());

        expect(await withdraw(steerId, OWNER, proof)).toStrictEqual({ outcome: "withdrawn" });
        expect(await steersOnStream()).toStrictEqual([{ id: steerId, status: "withdrawn" }]);
    });
});

describe("a deleted thread", () => {
    it("keeps no steered text, queued or not yet taken", async () => {
        await steer("use the other file");
        await steer("and keep it short");
        await deliver();
        await steer("one more");

        await harness.run(async (ctx: any) => await ctx.runMutation(_deletePageForThreadId, { threadId }));

        expect(await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))).toBeNull();

        const remaining = await steersOnStream();

        expect(remaining.map((entry) => entry.status)).toStrictEqual(["delivered", "delivered"]);
        expect(remaining.every((entry) => entry.text === undefined)).toBe(true);
    });
});

describe("the stream after a steered message", () => {
    it("shows only the text after the restart marker, and relays the marker", async () => {
        for (const chunk of [{ text: "Reading the file." }, { restart: true, text: "" }, { text: "The other one." }]) {
            await harness.run(async (ctx: any) => await ctx.runMutation(addChunk, { final: false, streamId, ...chunk }));
        }

        const body = await harness.run(async (ctx: any) => await ctx.runQuery(getStreamText, { streamId }));
        const relayed = await harness.run(async (ctx: any) => await ctx.runQuery(getChunksAfter, { afterIndex: 0, streamId }));

        expect(body).toMatchObject({ text: "The other one." });
        expect(body.speaker).toBeUndefined();
        expect(relayed.chunks).toStrictEqual([{ text: "Reading the file." }, { restart: true, text: "" }, { text: "The other one." }]);
    });
});

describe("a run that ends with a steer untaken", () => {
    const textsOnStream = async () => {
        const entries = await steersOnStream();

        return entries.map((entry) => entry.text);
    };

    it("keeps the entry but not the text, whichever way the run ends", async () => {
        const ways: Record<string, () => Promise<unknown>> = {
            "an error": async () => await harness.run(async (ctx: any) => await ctx.runMutation(setStreamStatus, { status: "error", streamId })),
            "a stop": async () => await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId })),
            "the final chunk": async () => await harness.run(async (ctx: any) => await ctx.runMutation(addChunk, { final: true, streamId, text: "Done." })),
        };

        for (const end of Object.values(ways)) {
            const { steerId } = await steer("remember I am vegetarian");

            await end();
            expect(await steersOnStream()).toStrictEqual([{ id: steerId, status: "queued" }]);
            expect(await textsOnStream()).toStrictEqual([undefined]);

            // The client still reconciles it by id, and sends its own copy of the text.
            expect(await withdraw(steerId)).toStrictEqual({ outcome: "withdrawn" });

            streamId = await insertStream();
        }
    });

    it("leaves a run that is still going alone", async () => {
        await steer("use the other file");
        await harness.run(async (ctx: any) => await ctx.runMutation(addChunk, { final: false, streamId, text: "Reading." }));

        expect(await textsOnStream()).toStrictEqual(["use the other file"]);
    });
});

describe("a steer delivered before its step started", () => {
    it("leaves no pre-steer text as the stream's body until the marker is written", async () => {
        await harness.run(async (ctx: any) => await ctx.runMutation(addChunk, { final: false, streamId, text: "Reading the file." }));
        await steer("use the other file");
        await deliver();

        expect(await harness.run(async (ctx: any) => await ctx.runQuery(getStreamText, { streamId }))).toMatchObject({ text: "" });

        await harness.run(async (ctx: any) => await ctx.runMutation(addChunk, { final: false, restart: true, streamId, text: "" }));
        await harness.run(async (ctx: any) => await ctx.runMutation(addChunk, { final: false, streamId, text: "The other one." }));

        expect(await harness.run(async (ctx: any) => await ctx.runQuery(getStreamText, { streamId }))).toMatchObject({ text: "The other one." });
    });
});

describe("a stop after a steered message", () => {
    // What `endStoppedRun` passes: the run's FIRST order and prompt, from the agent's result metadata.
    const stop = async (pendingText: string) => {
        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", streamId, { status: "done" }));

        return await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(finishStoppedReply, {
                    continuation: false,
                    order: 0,
                    pendingReasoning: "",
                    pendingText,
                    promptMessageId: promptId,
                    streamId,
                }),
        );
    };

    const rowById = async (id: string) =>
        await harness.run(async (ctx: any) => (await ctx.db.get("messages", id as never)) ?? (await ctx.db.get("threads", id as never)));

    it("saves the owed text below the steered message, into the moved pending row", async () => {
        await steer("use the other file");

        const delivered = await deliver();
        const steerRow = await rowById(delivered!.messageId);
        const result = await stop("Reading the other");

        expect(result.messageId).toBe(pendingId);
        expect(await rowById(pendingId)).toMatchObject({
            order: steerRow.order,
            status: "success",
            stepOrder: steerRow.stepOrder + 1,
            text: "Reading the other",
        });
    });

    it("still finds the moved pending row when the steered message was deleted since", async () => {
        await steer("use the other file");

        const delivered = await deliver();
        const steerRow = await rowById(delivered!.messageId);

        await harness.run(async (ctx: any) => await ctx.db.delete("messages", delivered!.messageId));

        const result = await stop("Reading the other");

        expect(result.messageId).toBe(pendingId);
        expect(await rowById(pendingId)).toMatchObject({ order: steerRow.order, status: "success", text: "Reading the other" });
    });

    it("removes the moved pending row when its steered message was deleted and nothing is owed", async () => {
        await steer("use the other file");

        const delivered = await deliver();

        await harness.run(async (ctx: any) => await ctx.db.delete("messages", delivered!.messageId));
        await stop("");

        expect(await rowById(pendingId)).toBeNull();
    });

    it("leaves another run's pending row alone when the steered message was deleted", async () => {
        await steer("use the other file");

        const delivered = await deliver();
        const { _creationTime, _id, ...pendingRow } = await rowById(pendingId);
        const otherId = await harness.run(async (ctx: any) => await ctx.db.insert("messages", { ...pendingRow, order: pendingRow.order + 5 }));

        await harness.run(async (ctx: any) => await ctx.db.delete("messages", delivered!.messageId));
        await stop("");

        expect(await rowById(pendingId)).toBeNull();
        expect(await rowById(otherId)).toMatchObject({ status: "pending" });
    });

    it("removes the moved pending row when nothing is owed, leaving the reply before the steer alone", async () => {
        await steer("use the other file");
        await deliver();

        const before = await harness.run(async (ctx: any) => await ctx.db.query("messages").collect());

        await stop("");

        const after = await harness.run(async (ctx: any) => await ctx.db.query("messages").collect());

        expect(after.map((row: { _id: string }) => row._id)).toStrictEqual(
            before.map((row: { _id: string }) => row._id).filter((id: string) => id !== pendingId),
        );
    });
});

describe("getActiveStreamForThread's startedBy", () => {
    // The organization reader's side of this rule is in `agent/org-reader-projection.test.ts`, with every other answer an organization reader gets.
    const WRITER = "writer-user";

    beforeEach(async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", streamId, { userId: WRITER }));
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: OTHER }),
        );
    });

    it("names the teammate whose account a live reply runs on to the owner and to a grantee", async () => {
        expect(await as(OWNER).query(getActiveStreamForThread as never, { threadId } as never)).toStrictEqual({ startedBy: WRITER, streamId });
        expect(await as(OTHER).query(getActiveStreamForThread as never, { threadId } as never)).toStrictEqual({ startedBy: WRITER, streamId });
    });

    it("leaves it out of the run's own viewer", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", streamId, { userId: OWNER }));

        expect(await as(OWNER).query(getActiveStreamForThread as never, { threadId } as never)).toStrictEqual({ streamId });
    });
});
