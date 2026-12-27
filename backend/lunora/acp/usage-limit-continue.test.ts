/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * "Continue when the limit resets" (`acp/usage-limit-continue.ts`): the owner's opt-in on one stopped reply, the job that sends
 * the stopped prompt once at the reset, what keeps it from sending, and what takes the wish back. Driven through the real
 * mutations and the ingest, as the web and the computer drive them.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: null as string | null };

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

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const { applyHostEvents } = await import("./ingest");
const { hostFixtures } = await import("../../test/acp-host-fixtures");
const continuing = await import("./usage-limit-continue");
const { usageLimitOfferHandler } = await import("./usage-limit-offer");
const { writeSwitch } = await import("./switch");
const { sessionOfThread } = await import("./lib/sessions");

registerModule(registry, "acp_calls", await import("./calls"));
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "acp_usage_limit_continue", continuing);
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

const HOUR = 60 * 60 * 1000;
const IMPERSONATING = /impersonating/u;
const CANNOT_CONTINUE = /cannot be set to continue/u;
const RERUN_KEY = /:rerun-/u;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const fixtures = hostFixtures({ harness: () => harness, ownerId: () => ownerId });
const { rows, run } = fixtures;

/** The owner's web request: its sign-in is what places the caller's organization. */
const asOwner = () => harness.withIdentity({ sessionId: signIn, userId: ownerId } as never);
let signIn: string;

const acpSends = async (): Promise<Row[]> => (await rows("deviceCalls", { toolName: "acp_send" })).toSorted((a, b) => a._creationTime - b._creationTime);

/** The computer's end of the newest turn it was sent: the agent's account is out of quota until `resetAt`. */
const stopOnLimit = async (deviceId: string, threadId: string, resetAt: number | undefined) => {
    const call = (await acpSends()).at(-1) as Row;
    const { sessionId, text, turnId } = JSON.parse(call.input as string) as { sessionId: string; text: string; turnId: string };

    await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, {
                deviceId,
                events: [
                    { kind: "turn_start", text },
                    { kind: "turn_end", reason: "failed", usageLimit: resetAt === undefined ? {} : { resetAt } },
                ],
                firstSeq: 0,
                sessionId,
                threadId,
                turnId,
            }),
    );
};

/** A host thread whose one prompt stopped on the usage limit. */
const stoppedThread = async (resetAt: number | null = Date.now() + HOUR) => {
    const device = await fixtures.pairedDevice(ownerId);
    const threadId = await fixtures.openSession(device);

    await fixtures.sendText(threadId, "fix the build");
    await stopOnLimit(device.deviceId, threadId, resetAt ?? undefined);

    return { device, threadId };
};

const optIn = async (threadId: string) => await asOwner().mutation(continuing.continueAtReset as never, { threadId } as never);
const takeBack = async (threadId: string) => await asOwner().mutation(continuing.cancelContinueAtReset as never, { threadId } as never);
const session = async (threadId: string): Promise<Row> => (await run(async (ctx) => await sessionOfThread(ctx, threadId as never))) as Row;
const offer = async (threadId: string) =>
    (await run(async (ctx) => await usageLimitOfferHandler(ctx, { threadId: threadId as never, userId: ownerId }))) as Row | null;

const runJob = async (job: { _id: string; limitContinue: { token: string } }) =>
    await run(async (ctx) => await ctx.runMutation(continuing.continueAfterReset, { sessionId: job._id, token: job.limitContinue.token }));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await fixtures.insertUser();
    impersonation.by = null;
    signIn = (await run(
        async (ctx) => await ctx.db.insert("session", { createdAt: 0, expiresAt: Date.now() + 24 * HOUR, token: "t", updatedAt: 0, userId: ownerId }),
    )) as string;
});

afterEach(() => {
    harness.close();
});

describe("continuing a chat when its usage limit resets", () => {
    it("records the opt-in, then sends the stopped prompt once under the offer's id", async () => {
        const resetAt = Date.now() + HOUR;
        const { threadId } = await stoppedThread(resetAt);

        await expect(offer(threadId)).resolves.toMatchObject({ autoContinue: { state: "available" }, kind: "switch" });

        await optIn(threadId);
        const waiting = await session(threadId);

        // A second press keeps the one job.
        await optIn(threadId);

        expect((await session(threadId)).limitContinue).toEqual(waiting.limitContinue);
        expect(waiting.limitContinue).toMatchObject({ at: resetAt + continuing.LIMIT_CONTINUE_MARGIN_MS, jobId: expect.any(String), plan: "free" });
        await expect(offer(threadId)).resolves.toMatchObject({ autoContinue: { at: resetAt + continuing.LIMIT_CONTINUE_MARGIN_MS, state: "waiting" } });
        expect(await acpSends()).toHaveLength(1);

        await runJob(waiting as never);
        await runJob(waiting as never);

        const sends = await acpSends();

        expect(sends).toHaveLength(2);
        expect((JSON.parse(sends[1]?.input as string) as Row).text).toBe("fix the build");
        expect((await session(threadId)).limitContinue).toBeUndefined();

        const claims = await rows("idempotencyClaims", { scope: "host-send" });

        expect(claims.map((claim) => claim.key)).toContainEqual(expect.stringMatching(RERUN_KEY));
    });

    it("does not continue again by itself after a second limit: the new reply is offered anew", async () => {
        const { device, threadId } = await stoppedThread();

        await optIn(threadId);
        await runJob((await session(threadId)) as never);
        await stopOnLimit(device.deviceId, threadId, Date.now() + HOUR);

        await expect(offer(threadId)).resolves.toMatchObject({ autoContinue: { state: "available" } });
        expect((await session(threadId)).limitContinue).toBeUndefined();
    });

    it("refuses an admin acting as the person, a reset that has passed and a stop with no reset time", async () => {
        const { threadId } = await stoppedThread();

        impersonation.by = "admin";
        await expect(optIn(threadId)).rejects.toThrow(IMPERSONATING);
        impersonation.by = null;
        expect((await session(threadId)).limitContinue).toBeUndefined();

        const past = await stoppedThread(Date.now() - HOUR);

        await expect(optIn(past.threadId)).rejects.toThrow(CANNOT_CONTINUE);

        const untimed = await stoppedThread(null);

        await expect(optIn(untimed.threadId)).rejects.toThrow(CANNOT_CONTINUE);
        await expect(offer(untimed.threadId)).resolves.not.toHaveProperty("autoContinue");
    });

    it.each<[string, (context: { deviceId: string; threadId: string }) => Promise<void>]>([
        [
            "session_ended",
            async ({ threadId }) =>
                await run(async (ctx) => await ctx.db.patch("acpSessions", (await sessionOfThread(ctx, threadId as never))?._id, { status: "ended" })),
        ],
        ["offline", async ({ deviceId }) => await run(async (ctx) => await ctx.db.patch("devices", deviceId as never, { lastSeenAt: 0 }))],
        ["archived", async ({ threadId }) => await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { status: "archived" }))],
        ["locked", async ({ threadId }) => await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { lockedAt: 1 }))],
        [
            "newer_message",
            async ({ threadId }) => {
                await run(async (ctx) => {
                    const messageId = await ctx.db.insert("messages", {
                        message: { content: "never mind", role: "user" },
                        order: 99,
                        status: "success",
                        stepOrder: 0,
                        text: "never mind",
                        threadId,
                        tool: false,
                        userId: ownerId,
                    });

                    await ctx.db.patch("threads", threadId as never, { activeLeafMessageId: messageId });
                });
            },
        ],
        [
            "turn_running",
            async ({ threadId }) =>
                await run(
                    async (ctx) =>
                        await ctx.db.insert("persistentStreams", {
                            expiresAt: Date.now() + HOUR,
                            hostState: "running",
                            messageId: "m",
                            producer: "host",
                            status: "streaming",
                            streamingConfig: { contentType: "text", model: "host" },
                            threadId,
                            userId: ownerId,
                        }),
                ),
        ],
        ["not_allowed", async () => await run(async (ctx) => await ctx.db.patch("user", ownerId as never, { banned: true }))],
    ])("sends nothing and keeps why: %s", async (reason, change) => {
        const { device, threadId } = await stoppedThread();

        await optIn(threadId);

        const waiting = await session(threadId);

        await change({ deviceId: device.deviceId, threadId });
        await runJob(waiting as never);

        expect(await acpSends()).toHaveLength(1);
        expect((await rows("acpSessions", { _id: waiting._id }))[0]?.limitContinue).toMatchObject({ reason });
    });

    it("sends nothing once taken back, by the owner, a newer turn or a switch", async () => {
        const cancelled = await stoppedThread();

        await optIn(cancelled.threadId);

        const first = await session(cancelled.threadId);

        await takeBack(cancelled.threadId);
        await runJob(first as never);

        expect((await session(cancelled.threadId)).limitContinue).toBeUndefined();
        expect(await acpSends()).toHaveLength(1);

        await optIn(cancelled.threadId);

        const second = await session(cancelled.threadId);

        await fixtures.sendText(cancelled.threadId, "something else");
        await runJob(second as never);

        expect((await session(cancelled.threadId)).limitContinue).toBeUndefined();
        expect(await acpSends()).toHaveLength(2);

        // A switch to a cloud model leaves this thread's session open: the wish still goes with it.
        const switched = await stoppedThread();

        await optIn(switched.threadId);

        const left = await session(switched.threadId);

        await run(async (ctx) => {
            const thread = await ctx.db.threads.findFirst({ where: { _id: switched.threadId } });

            await writeSwitch(ctx, {
                clientId: "c1",
                current: {
                    agent: {
                        agentKey: left.agentKey,
                        agentLabel: left.agentLabel,
                        folderId: left.folderId,
                        folderLabel: left.folderLabel,
                        hostId: left.deviceId,
                        kind: "host",
                    },
                    session: left as never,
                },
                handoff: "",
                leaf: null,
                native: undefined,
                now: Date.now(),
                taintedBy: [],
                target: { kind: "model", model: "openai/gpt-4.1-mini" },
                thread: thread as never,
                to: { kind: "model", model: "openai/gpt-4.1-mini" },
                userId: ownerId,
            });
        });

        expect((await session(switched.threadId)).limitContinue).toBeUndefined();
    });
});
