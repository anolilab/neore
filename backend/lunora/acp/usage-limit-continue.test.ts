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
const { hostFixtures, SESSION_OPEN } = await import("../../test/acp-host-fixtures");
const continuing = await import("./usage-limit-continue");
const { usageLimitOfferHandler } = await import("./usage-limit-offer");
const { clearHostSessionHandler, writeSwitch } = await import("./switch");
const remote = await import("./remote");
const { sessionOfThread } = await import("./lib/sessions");
const { leafRowOf } = await import("../agent/agent-switch");
const { checkRateLimit } = await import("../lib/rate-limiter");

registerModule(registry, "acp_calls", await import("./calls"));
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "acp_usage_limit_continue", continuing);
const { originTextPart } = await import("../chat/lib/attached-text");

registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

const HOUR = 60 * 60 * 1000;
const NOT_FOUND = /Thread not found/u;
const CAN_LOAD = {
    groups: { sessions: { listNative: { degradation: "none", supported: true }, load: { degradation: "none", supported: true } } },
    reportedAt: 1,
    version: 1,
};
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
    const call = (await acpSends()).findLast((send) => send.threadId === threadId) as Row;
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

/** A send limit counts by the wall-clock minute: a test that reads one starts just inside the next, so none is crossed midway. */
const startJustInsideAMinute = () => {
    const minute = 60 * 1000;

    vi.useFakeTimers({ now: (Math.floor(Date.now() / minute) + 1) * minute + 1000, shouldAdvanceTime: true, toFake: ["Date"] });
};

const patchSession = async (threadId: string, changes: Row) =>
    await run(async (ctx) => await ctx.db.patch("acpSessions", (await sessionOfThread(ctx, threadId as never))?._id, changes));

const omitIds = ({ _creationTime, _id, ...row }: Row): Row => row;

/** The computer took every send it was given, so it has room for the next. */
const computerTookTheSends = async () => {
    const sends = await acpSends();

    for (const call of sends) {
        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { status: "completed" }));
    }
};

/** The computer holds `count` more sends it has not answered. */
const holdSends = async (count: number) =>
    await run(async (ctx) => {
        const call = (await ctx.db.deviceCalls.findFirst({ where: { toolName: "acp_send" } })) as Row;

        for (let index = 0; index < count; index += 1) {
            await ctx.db.insert("deviceCalls", { ...omitIds(call), createdAt: Date.now(), status: "pending" } as never);
        }
    });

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
    vi.useRealTimers();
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
        // A job sent it, not the person.
        expect((await rows("messages", { threadId })).filter((message) => message.typedHere !== undefined)).toEqual([]);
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

        const far = await stoppedThread(Date.now() + 36 * 24 * HOUR);

        await expect(optIn(far.threadId)).rejects.toThrow(CANNOT_CONTINUE);
        await expect(offer(far.threadId)).resolves.not.toHaveProperty("autoContinue");
    });

    it("sends the person's own words, and notes no turn of theirs: nobody is there for what an agent would do unasked", async () => {
        const { threadId } = await stoppedThread();

        await optIn(threadId);

        const waiting = await session(threadId);
        const prompt = (await rows("messages", { threadId })).find((row) => row.message?.role === "user") as Row;

        await run(async (ctx) => await ctx.db.patch("messages", prompt._id, { ownHere: true }));
        await runJob(waiting as never);

        const [first, again] = await acpSends();

        expect(first).toBeDefined();
        // Theirs to the agent, or it would be taken as written.
        expect(JSON.parse(again?.input as string)).not.toHaveProperty("asWritten");
        expect((await rows("persistentStreams", { threadId })).map((stream) => stream.hostOwnWords)).toEqual([undefined, undefined]);
    });

    it("never sends what an API key wrote by itself: it is not offered, cannot be asked for, and a job that finds it sends nothing", async () => {
        const { threadId } = await stoppedThread();

        await optIn(threadId);

        const waiting = await session(threadId);
        const prompt = (await rows("messages", { threadId })).find((row) => row.message?.role === "user") as Row;

        await run(
            async (ctx) =>
                await ctx.db.patch("messages", prompt._id, {
                    message: { content: [originTextPart("fix the build", { id: "k1", kind: "api_key", name: "CI" })], role: "user" },
                }),
        );
        await runJob(waiting as never);

        expect(await acpSends()).toHaveLength(1);
        expect((await session(threadId)).limitContinue).toMatchObject({ reason: "unavailable" });

        await takeBack(threadId);
        await expect(optIn(threadId)).rejects.toThrow(CANNOT_CONTINUE);

        await expect(offer(threadId)).resolves.not.toHaveProperty("autoContinue");
    });

    it("has the computer hold a Continue it sends again to the mode in which the agent asks, when that goes on with what an API key wrote", async () => {
        const { device, threadId } = await stoppedThread();
        const prompt = (await rows("messages", { threadId })).find((row) => row.message?.role === "user") as Row;

        await run(
            async (ctx) =>
                await ctx.db.patch("messages", prompt._id, {
                    message: { content: [originTextPart("fix the build", { id: "k1", kind: "api_key", name: "CI" })], role: "user" },
                }),
        );
        await fixtures.sendText(threadId, "Continue where you left off.");
        await stopOnLimit(device.deviceId, threadId, Date.now() + HOUR);
        await optIn(threadId);
        await runJob((await session(threadId)) as never);

        const sends = await acpSends();

        expect(sends).toHaveLength(3);
        expect(JSON.parse(sends[2]?.input as string)).toMatchObject({ holdToAsking: true, text: "Continue where you left off." });
    });

    it("is the owner's own, on a chat that takes their messages", async () => {
        const { threadId } = await stoppedThread();
        const stranger = harness.withIdentity({ userId: await fixtures.insertUser() } as never);

        await expect(stranger.mutation(continuing.continueAtReset as never, { threadId } as never)).rejects.toThrow(NOT_FOUND);
        await optIn(threadId);
        await expect(stranger.mutation(continuing.cancelContinueAtReset as never, { threadId } as never)).rejects.toThrow(NOT_FOUND);
        expect((await session(threadId)).limitContinue).toBeDefined();

        const worker = await stoppedThread();

        await run(
            async (ctx) =>
                await ctx.db.insert("subAgentRuns", {
                    childThreadId: worker.threadId,
                    createdAt: Date.now(),
                    depth: 1,
                    mode: "worker",
                    parentThreadId: threadId,
                    prompt: "p",
                    status: "queued",
                    title: "t",
                    updatedAt: Date.now(),
                    userId: ownerId,
                }),
        );

        await expect(optIn(worker.threadId)).rejects.toThrow(NOT_FOUND);
    });

    it("holds the send to the organization of the request that asked, after its owner left it", async () => {
        const { threadId } = await stoppedThread();
        const memberId = await run(async (ctx) => {
            await ctx.db.patch("session", signIn as never, { activeOrganizationId: "org-1" });

            return await ctx.db.insert("member", { createdAt: 0, organizationId: "org-1", role: "member", userId: ownerId });
        });

        await optIn(threadId);

        const waiting = await session(threadId);

        expect(waiting.limitContinue.organizationId).toBe("org-1");

        await run(async (ctx) => await ctx.db.delete("member", memberId));
        await runJob(waiting as never);

        expect(await acpSends()).toHaveLength(1);
        expect((await session(threadId)).limitContinue).toMatchObject({ reason: "not_allowed" });
    });

    it.each<[string, (context: { deviceId: string; threadId: string }) => Promise<void>]>([
        // Its start failed: a send by hand would open a new session, a wish does not.
        ["session_ended", async ({ threadId }) => await patchSession(threadId, { openFailed: true, status: "ended" })],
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
        ["paused", async () => await run(async (ctx) => await ctx.db.insert("aiUserPreferences", { pausedAllAt: Date.now(), userId: ownerId }))],
        // The job comes long after its time.
        [
            "unavailable",
            async ({ threadId }) => await patchSession(threadId, { limitContinue: { ...(await session(threadId)).limitContinue, at: Date.now() - HOUR } }),
        ],
    ])("sends nothing and keeps why: %s", async (reason, change) => {
        const { device, threadId } = await stoppedThread();

        await optIn(threadId);

        const waiting = await session(threadId);

        await change({ deviceId: device.deviceId, threadId });
        await runJob(waiting as never);

        expect(await acpSends()).toHaveLength(1);
        // Kept on the chat's newest session, where the offer reads it.
        expect((await session(threadId)).limitContinue).toMatchObject({ reason });
    });

    it.each<[string, (threadId: string) => Promise<void>]>([
        [
            "moving",
            async (threadId) =>
                await patchSession(threadId, {
                    move: { at: Date.now(), callId: "c", requestId: "r", state: "copying", until: Date.now() + HOUR, worktreeId: "0a1b2c3d" },
                }),
        ],
        [
            "rate_limited",
            async () =>
                await run(async (ctx) => {
                    for (let index = 0; index < 30; index += 1) {
                        await checkRateLimit(ctx, "hosts/send:free", { key: ownerId });
                    }
                }),
        ],
        [
            "fork_pending",
            // A fork of the chat whose agent has not said yet whether it forked.
            async (threadId) =>
                await run(async (ctx) => {
                    const { limitContinue, ...row } = omitIds((await sessionOfThread(ctx, threadId as never)) as Row);
                    const forkId = await ctx.db.insert("threads", { model: "claude", status: "active", title: "Fork", userId: ownerId });

                    expect(limitContinue).toBeDefined();
                    await ctx.db.insert("acpSessions", {
                        ...row,
                        awaitingForkResult: true,
                        forkSourceThreadId: threadId,
                        hostSessionId: "host-fork",
                        status: "starting",
                        threadId: forkId,
                    } as never);
                }),
        ],
    ])("tries again later: %s", async (_outcome, hold) => {
        startJustInsideAMinute();

        const { threadId } = await stoppedThread();

        await optIn(threadId);
        await hold(threadId);
        await runJob((await session(threadId)) as never);

        expect(await acpSends()).toHaveLength(1);

        const { limitContinue } = await session(threadId);

        expect(limitContinue.tries).toBe(1);
        expect(limitContinue.reason).toBeUndefined();
    });

    it("waits for two places before it reopens a session, and reports a computer that is gone as that", async () => {
        const { device, threadId } = await stoppedThread();

        await computerTookTheSends();
        await optIn(threadId);
        await patchSession(threadId, { status: "ended", stoppedBy: "app_stopped" });
        // One place left: the reopening start would take it, and the send would find none.
        await holdSends(2);

        const ended = await session(threadId);

        await runJob(ended as never);

        expect((await session(threadId))._id).toBe(ended._id);
        expect((await session(threadId)).limitContinue).toMatchObject({ tries: 1 });

        await holdSends(1);
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt: 0 }));
        await runJob((await session(threadId)) as never);

        expect((await session(threadId)).limitContinue).toMatchObject({ reason: "offline" });
    });

    it("writes nothing onto a session the chat moved to before the job ran", async () => {
        const { threadId } = await stoppedThread();

        await optIn(threadId);

        const waiting = await session(threadId);

        // Replaced by a path that leaves the wish where it was, and the newer session has a wish of its own.
        await run(async (ctx) => {
            const { limitContinue, ...row } = omitIds((await sessionOfThread(ctx, threadId as never)) as Row);

            await ctx.db.insert("acpSessions", {
                ...row,
                createdAt: Date.now() + 1,
                hostSessionId: "host-s2",
                limitContinue: { ...limitContinue, token: "newer" },
            } as never);
        });
        await runJob(waiting as never);

        expect(await acpSends()).toHaveLength(1);
        expect((await session(threadId)).limitContinue).toMatchObject({ token: "newer" });
        expect((await session(threadId)).limitContinue.reason).toBeUndefined();
        expect((await rows("acpSessions", { _id: waiting._id }))[0]?.limitContinue).toMatchObject({ reason: "session_ended" });
    });

    it("drops the wish when the context is cleared, so a later one is not written over", async () => {
        const { device, threadId } = await stoppedThread();

        await optIn(threadId);

        const first = await session(threadId);

        await run(async (ctx) => await clearHostSessionHandler(ctx, { clientId: "clear-1", threadId: threadId as never, userId: ownerId }));

        expect((await rows("acpSessions", { _id: first._id }))[0]?.limitContinue).toBeUndefined();

        // The fresh agent opens, takes a prompt, hits the limit again and is asked to continue.
        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [SESSION_OPEN],
                    sessionId: (await sessionOfThread(ctx, threadId as never))?.hostSessionId as string,
                }),
        );
        await computerTookTheSends();
        await fixtures.sendText(threadId, "and the tests");
        await stopOnLimit(device.deviceId, threadId, Date.now() + HOUR);
        await optIn(threadId);

        const second = await session(threadId);

        await runJob(first as never);

        expect((await session(threadId)).limitContinue).toEqual(second.limitContinue);

        await computerTookTheSends();

        const before = (await acpSends()).length;

        await runJob(second as never);

        expect(await acpSends()).toHaveLength(before + 1);
    });

    it("sends for every chat of one computer, putting off those it has no room for", async () => {
        startJustInsideAMinute();

        const device = await fixtures.pairedDevice(ownerId);
        const threadIds: string[] = [];

        for (let index = 0; index < 5; index += 1) {
            const threadId = await fixtures.openSession(device, `host-s${String(index)}`);

            await fixtures.sendText(threadId, `task ${String(index)}`);
            await stopOnLimit(device.deviceId, threadId, Date.now() + HOUR);
            await computerTookTheSends();
            await optIn(threadId);
            threadIds.push(threadId);
        }

        /** What is left of the person's send limit. */
        const sendsLeft = async () => {
            const limits = await rows("rateLimits");

            return Number(limits.find((row) => String(row.key).startsWith("hosts%2Fsend"))?.value);
        };
        const leftBefore = await sendsLeft();

        for (const threadId of threadIds) {
            await runJob((await session(threadId)) as never);
        }

        // Three sent; the two the computer had no room for were asked of nothing.
        expect(leftBefore - (await sendsLeft())).toBe(3);

        const putOff = await Promise.all(threadIds.slice(3).map(async (threadId) => await session(threadId)));

        expect(await acpSends()).toHaveLength(8);
        expect(putOff.map((row) => row.limitContinue.tries)).toEqual([1, 1]);
        await expect(offer(threadIds[4] as string)).resolves.toMatchObject({ autoContinue: { state: "waiting" } });

        await computerTookTheSends();

        for (const row of putOff) {
            await runJob(row as never);
        }

        expect(await acpSends()).toHaveLength(10);

        // And not for ever: one the computer never has room for gives up.
        const last = threadIds[0] as string;

        await stopOnLimit(device.deviceId, last, Date.now() + HOUR);
        await computerTookTheSends();
        await optIn(last);
        await patchSession(last, { limitContinue: { ...(await session(last)).limitContinue, tries: continuing.LIMIT_CONTINUE_RETRIES } });

        await holdSends(3);
        await runJob((await session(last)) as never);

        expect((await session(last)).limitContinue).toMatchObject({ reason: "unavailable" });
    });

    /** A chat set to continue whose session the app's stop ended, and whose agent can load it again. */
    const loadableWish = async () => {
        const device = await fixtures.pairedDevice(ownerId);
        const opened = await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ ...SESSION_OPEN, capabilities: CAN_LOAD, nativeSessionId: "native-1" }],
                    sessionId: "host-s1",
                }),
        );
        const threadId = opened.threadId as string;

        await fixtures.sendText(threadId, "fix the build");
        await stopOnLimit(device.deviceId, threadId, Date.now() + HOUR);
        await optIn(threadId);
        await patchSession(threadId, { status: "ended", stoppedBy: "app_stopped" });

        return { device, threadId };
    };

    it("is taken back when the person stops the load it began", async () => {
        const { threadId } = await loadableWish();

        await runJob((await session(threadId)) as never);
        await asOwner().mutation(remote.cancelHostTurn as never, { start: true, threadId } as never);

        expect(await session(threadId)).toMatchObject({ openFailed: true, status: "ended" });
        expect((await session(threadId)).limitContinue).toBeUndefined();
    });

    it("reopens a session the app's stop ended, waiting until its agent has loaded", async () => {
        const { device, threadId } = await loadableWish();

        await expect(offer(threadId)).resolves.toMatchObject({ autoContinue: { state: "waiting" } });

        const ended = await session(threadId);

        await runJob(ended as never);

        const reopened = await session(threadId);

        expect(reopened._id).not.toBe(ended._id);
        expect(reopened.limitContinue).toMatchObject({ tries: 0 });
        expect(await acpSends()).toHaveLength(1);

        // A long chat takes longer to load than all the tries together, and none of that counts as one.
        for (let tried = 0; tried <= continuing.LIMIT_CONTINUE_RETRIES; tried += 1) {
            await runJob((await session(threadId)) as never);
        }

        expect((await session(threadId)).limitContinue).toMatchObject({ tries: 0 });
        expect((await session(threadId)).limitContinue).not.toHaveProperty("reason");

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ ...SESSION_OPEN, reattach: { loaded: true } }],
                    sessionId: reopened.hostSessionId,
                }),
        );
        await runJob((await session(threadId)) as never);

        const sends = await acpSends();

        expect(sends).toHaveLength(2);
        expect((JSON.parse(sends[1]?.input as string) as Row).text).toContain("fix the build");
    });

    it("stops showing a wish as waiting once it cannot send, and keeps it open to be taken back", async () => {
        const { threadId } = await stoppedThread();

        await optIn(threadId);
        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { status: "archived" }));
        await expect(offer(threadId)).resolves.toMatchObject({
            autoContinue: { pending: true, reason: "archived", state: "failed" },
            rerun: { text: "fix the build" },
        });

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { status: "active" }));
        await expect(offer(threadId)).resolves.toMatchObject({ autoContinue: { state: "waiting" } });

        // Its job never ran.
        await patchSession(threadId, { limitContinue: { ...(await session(threadId)).limitContinue, at: Date.now() - HOUR } });
        await expect(offer(threadId)).resolves.toMatchObject({ autoContinue: { pending: true, reason: "unavailable", state: "failed" } });

        // What the job found is the end of it.
        await patchSession(threadId, { limitContinue: { ...(await session(threadId)).limitContinue, reason: "offline" } });
        await expect(offer(threadId)).resolves.not.toHaveProperty("autoContinue.pending");

        await patchSession(threadId, { status: "ended" });
        await expect(offer(threadId)).resolves.not.toHaveProperty("rerun");
    });

    it("keeps the wish when the computer refuses the start of a switch, and drops it when the switch goes through", async () => {
        const { device, threadId } = await stoppedThread();

        await optIn(threadId);

        const left = await session(threadId);
        const switchInPlace = async () =>
            await run(async (ctx) => {
                const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });
                const offered = { agentKey: left.agentKey, agentLabel: left.agentLabel, folderId: left.folderId, folderLabel: left.folderLabel };
                const agent = { ...offered, hostId: left.deviceId, kind: "host" as const };

                // Caught in here, as a move's job does: its transaction goes on.
                return await writeSwitch(ctx, {
                    clientId: crypto.randomUUID(),
                    current: { agent, session: (await sessionOfThread(ctx, threadId as never)) as never },
                    handoff: { originPrompted: false, text: "" },
                    leaf: await leafRowOf(ctx, thread as never),
                    native: undefined,
                    now: Date.now(),
                    origin: undefined,
                    taintedBy: [],
                    target: { device: (await ctx.db.get("devices", device.deviceId as never)) as never, kind: "host", offer: offered },
                    thread: thread as never,
                    to: agent,
                    userId: ownerId,
                })
                    .then(() => true)
                    .catch(() => false);
            });
        const lastSeenAt = (await rows("devices", { _id: device.deviceId }))[0]?.lastSeenAt;

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt: 0 }));
        expect(await switchInPlace()).toBe(false);
        expect((await session(threadId)).limitContinue).toMatchObject({ replyId: left.limitContinue.replyId });

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt }));
        expect(await switchInPlace()).toBe(true);

        expect((await session(threadId)).limitContinue).toBeUndefined();
        expect((await rows("acpSessions", { _id: left._id }))[0]?.limitContinue).toBeUndefined();
        await expect(offer(threadId)).resolves.toMatchObject({ autoContinue: { state: "available" }, kind: "switch" });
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
                handoff: { originPrompted: false, text: "" },
                leaf: null,
                native: undefined,
                now: Date.now(),
                origin: undefined,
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
