/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * Words added to the turn that runs in a host thread (`/hosts/send` with `steer`, `lib/steer-turn.ts`): one signed `acp_send` that names the running
 * turn, and nothing else written (no message, no stream), only to a computer that reads the key, only while a turn the computer has been told of runs.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedIn } from "../../test/signed-in";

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
const devices = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const { applyHostEvents } = await import("./ingest");
const { onAcpCallEnded } = await import("./lib/calls");
const { liveHostStream } = await import("./lib/waiting-requests");
const calls = await import("./calls");
const send = await import("./send");
const remote = await import("./remote");
const { finishHostTurn, stopHostTurn } = await import("./lib/finish");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_projects", await import("../agent/projects"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const CLAUDE = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page as Row[];
    });

const insertUser = async () =>
    (await run(
        async (ctx) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

interface Device {
    deviceId: string;
    secret: string;
}

const pairedDevice = async (userId: string, protocol: number): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as Device;
    const payload = JSON.stringify({ acpOffers: [CLAUDE], deviceId, issuedAt: Date.now(), kind: "manifest", protocol, tools: [], v: 1 });

    await as(userId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return { deviceId, secret };
};

/** What the desktop reports for a session whose agent takes words into a running turn (`reportFromHandshake`). */
const STEERS = { groups: { turns: { followUp: { kind: "steer" } } }, reportedAt: 1, version: 1 };

const hostThread = async (device: Device, capabilities: Row | null = STEERS): Promise<string> => {
    const result = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, {
                deviceId: device.deviceId,
                events: [{ ...CLAUDE, kind: "session_open", ...(capabilities !== null && { capabilities }) }],
                sessionId: "host-s1",
            }),
    );

    return result.threadId as string;
};

const sendAs = async (userId: string, threadId: string, text: string, extra: Row = {}) =>
    await run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId: crypto.randomUUID(), text, threadId, userId, ...extra }));

const sentCalls = async (): Promise<Row[]> =>
    (await rows("deviceCalls", { toolName: "acp_send" })).toSorted((a, b) => a.createdAt - b.createdAt || a._creationTime - b._creationTime);

const inputOf = (call: Row): Row => JSON.parse(call.input) as Row;

/** The computer reports the first send's turn: its events, from sequence 0. */
const report = async (device: Device, threadId: string, events: Row[]) => {
    const { sessionId, turnId } = inputOf((await sentCalls())[0] as Row) as { sessionId: string; turnId: string };

    await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, firstSeq: 0, sessionId, threadId, turnId }));
};

const messageCount = async (threadId: string): Promise<number> => (await rows("messages", { threadId })).length;
const streamCount = async (threadId: string): Promise<number> => (await rows("persistentStreams", { threadId })).length;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

/** A running turn: the prompt went out, and the computer has told the backend it started. */
const runningTurn = async (protocol = 15) => {
    const device = await pairedDevice(ownerId, protocol);
    const threadId = await hostThread(device);

    expect((await sendAs(ownerId, threadId, "go right")).outcome).toBe("sent");
    await report(device, threadId, [
        { kind: "turn_start", text: "go right" },
        { kind: "text", text: "on it" },
    ]);

    return { device, threadId };
};

describe("text that strangers wrote in", () => {
    const taintOfLastCall = async () => ((await sentCalls()).at(-1) as Row).taintedBy;
    const sessionTaint = async (threadId: string) => (await rows("acpSessions", { threadId }))[0]?.taintedBy;
    const endTurn = async (threadId: string) => {
        const running = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        await run(async (ctx) => await finishHostTurn(ctx, running as never, { reason: "finished" }, Date.now()));
    };
    const lastPrompt = async (threadId: string) => (await rows("messages", { threadId })).findLast((row) => row.message?.role === "user") as Row;

    it("is signed so, taken as it is written, and never the person's own, whatever else their client says", async () => {
        const device = await pairedDevice(ownerId, 15);
        const threadId = await hostThread(device);

        expect((await sendAs(ownerId, threadId, "see these lines", { own: true, taint: "web", typed: true })).outcome).toBe("sent");

        expect(await taintOfLastCall()).toEqual(["web"]);
        expect(inputOf((await sentCalls())[0] as Row)).toMatchObject({ asWritten: true });
        expect(await sessionTaint(threadId)).toEqual(["web"]);

        const prompt = await lastPrompt(threadId);

        expect(prompt.typedHere).not.toBe(true);
        expect(prompt.ownHere).not.toBe(true);
    });

    it("marks words added to a running turn too", async () => {
        const { threadId } = await runningTurn();

        expect((await sendAs(ownerId, threadId, "see these lines", { steer: true, taint: "web" })).outcome).toBe("steered");
        expect(await taintOfLastCall()).toEqual(["web"]);
        expect(await sessionTaint(threadId)).toEqual(["web"]);
    });

    it("stays on the chat for what is sent after it, and for an edit that leaves the lines out", async () => {
        const device = await pairedDevice(ownerId, 15);
        const threadId = await hostThread(device);

        await sendAs(ownerId, threadId, "see these lines", { taint: "web" });
        await report(device, threadId, [{ kind: "turn_start", text: "see these lines" }]);
        await endTurn(threadId);

        const first = await lastPrompt(threadId);

        expect((await sendAs(ownerId, threadId, "only my words", { fromMessageId: first._id, typed: true })).outcome).toBe("sent");
        expect(await taintOfLastCall()).toEqual(["web"]);
        expect((await lastPrompt(threadId)).typedHere).not.toBe(true);
    });

    it("adds to what the chat was marked with before, and its absence takes nothing away", async () => {
        const { threadId } = await runningTurn();
        const [session] = await rows("acpSessions", { threadId });

        await run(async (ctx) => await ctx.db.patch("acpSessions", session!._id, { taintedBy: ["files"] } as never));
        await sendAs(ownerId, threadId, "go left", { steer: true });
        expect(await taintOfLastCall()).toEqual(["files"]);

        await sendAs(ownerId, threadId, "see these lines", { steer: true, taint: "web" });
        expect(new Set(await taintOfLastCall())).toEqual(new Set(["files", "web"]));
        expect(new Set(await sessionTaint(threadId))).toEqual(new Set(["files", "web"]));
    });
});

describe("words added to the turn that runs", () => {
    it("is one signed send that names the running turn, and nothing else is written", async () => {
        const { threadId } = await runningTurn();
        const before = { messages: await messageCount(threadId), streams: await streamCount(threadId) };
        const prompt = inputOf((await sentCalls())[0] as Row);
        const steered = await sendAs(ownerId, threadId, "go left instead", { steer: true });

        expect(steered.outcome).toBe("steered");

        const all = await sentCalls();

        expect(all).toHaveLength(2);

        const call = inputOf(all[1] as Row);

        expect(call).toMatchObject({ sessionId: prompt.sessionId, steer: { turnId: prompt.turnId }, text: "go left instead" });
        // Its own id, never the turn's: it owns no turn.
        expect(call.turnId).not.toBe(prompt.turnId);
        expect(call).not.toHaveProperty("context");
        expect(await messageCount(threadId)).toBe(before.messages);
        expect(await streamCount(threadId)).toBe(before.streams);
        // The one live stream is still the turn's.
        expect((await run(async (ctx) => await liveHostStream(ctx, threadId as never)))?.hostTurnId).toBe(prompt.turnId);
    });

    it("leaves the untrusted content the words carry on the session, which is all that is known of it once the app restarted", async () => {
        const { threadId } = await runningTurn();

        await run(
            async (ctx) =>
                await send.sendToHostFor(ctx, {
                    origin: undefined,
                    plan: "free",
                    requestId: crypto.randomUUID(),
                    steer: true,
                    taintedBy: ["files"],
                    text: "see this",
                    threadId,
                    userId: ownerId,
                }),
        );

        expect(((await sentCalls()).at(-1) as Row).taintedBy).toEqual(["files"]);
        expect((await rows("acpSessions", { threadId }))[0]?.taintedBy).toEqual(["files"]);
    });

    it("is refused when no turn runs, or the computer has not been told of the one that was queued", async () => {
        const device = await pairedDevice(ownerId, 15);
        const threadId = await hostThread(device);

        expect((await sendAs(ownerId, threadId, "hello", { steer: true })).outcome).toBe("turn_not_running");

        // Queued for the computer and not started there: not yet a turn to steer.
        expect((await sendAs(ownerId, threadId, "go right")).outcome).toBe("sent");
        expect((await sendAs(ownerId, threadId, "go left", { steer: true })).outcome).toBe("turn_not_running");
        expect(await sentCalls()).toHaveLength(1);
    });

    it("is refused, and the text goes the ordinary way, for an agent its computer did not report as taking words", async () => {
        for (const capabilities of [null, { groups: { turns: { followUp: { kind: "queue" } } }, reportedAt: 1, version: 1 }]) {
            harness.close();
            harness = lunoraTest(schema as never);
            ownerId = await insertUser();

            const device = await pairedDevice(ownerId, 15);
            const threadId = await hostThread(device, capabilities);

            expect((await sendAs(ownerId, threadId, "go right")).outcome).toBe("sent");
            await report(device, threadId, [{ kind: "turn_start", text: "go right" }]);
            expect((await sendAs(ownerId, threadId, "go left", { steer: true })).outcome).toBe("turn_not_running");
            expect(await sentCalls()).toHaveLength(1);
        }
    });

    it("is refused for an admin acting as the person and for text the person did not type, and writes nothing", async () => {
        const { threadId } = await runningTurn();

        expect((await sendAs(ownerId, threadId, "go left", { impersonated: true, steer: true })).outcome).toBe("not_allowed");
        expect((await sendAs(ownerId, threadId, "go left", { notTyped: { draft: "extension" }, steer: true })).outcome).toBe("not_allowed");
        expect(await sentCalls()).toHaveLength(1);

        // The same words, typed, are taken.
        expect((await sendAs(ownerId, threadId, "go left", { steer: true })).outcome).toBe("steered");
    });

    it("goes only to a computer whose protocol reads the key", async () => {
        const { threadId } = await runningTurn(14);

        expect((await sendAs(ownerId, threadId, "go left", { steer: true })).outcome).toBe("outdated");
        expect(await sentCalls()).toHaveLength(1);
    });

    it("is judged once for a request id, and only for the owner's own thread", async () => {
        const { threadId } = await runningTurn();
        const requestId = crypto.randomUUID();
        const first = await run(
            async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId, steer: true, text: "go left", threadId, userId: ownerId }),
        );
        const again = await run(
            async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId, steer: true, text: "go left", threadId, userId: ownerId }),
        );

        expect(first.outcome).toBe("steered");
        expect(again.outcome).toBe("duplicate");
        // A retry after a lost answer is told which call the first one made, so its words are still followed.
        expect((again as Row).callId).toBe((first as Row).callId);
        expect(await sentCalls()).toHaveLength(2);

        const other = await insertUser();

        expect((await sendAs(other, threadId, "go left", { steer: true })).outcome).toBe("not_found");
        expect(await sentCalls()).toHaveLength(2);
    });

    it("is not delivered after the person's Stop met it, and is after a natural end, when it would be handed back and sent", async () => {
        const stopped = await runningTurn();

        await sendAs(ownerId, stopped.threadId, "go left", { steer: true });

        const live = await run(async (ctx) => await liveHostStream(ctx, stopped.threadId as never));

        await run(async (ctx) => await stopHostTurn(ctx, live as never, Date.now()));
        expect(((await sentCalls())[1] as Row).status).toBe("expired");

        harness.close();
        harness = lunoraTest(schema as never);
        ownerId = await insertUser();

        const ended = await runningTurn();

        await sendAs(ownerId, ended.threadId, "go left", { steer: true });

        const running = await run(async (ctx) => await liveHostStream(ctx, ended.threadId as never));

        await run(async (ctx) => await finishHostTurn(ctx, running as never, { reason: "finished" }, Date.now()));
        expect(((await sentCalls())[1] as Row).status).toBe("pending");
    });

    it("is not delivered after the person's Stop even when it named an earlier turn", async () => {
        const { threadId } = await runningTurn();

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const call = (await sentCalls())[1] as Row;
        const input = inputOf(call) as { steer: { turnId: string } };

        await run(
            async (ctx) => await ctx.db.patch("deviceCalls", call._id, { input: JSON.stringify({ ...input, steer: { turnId: "an-earlier-turn" } }) } as never),
        );

        const live = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        await run(async (ctx) => await stopHostTurn(ctx, live as never, Date.now()));
        expect(((await sentCalls())[1] as Row).status).toBe("expired");
    });

    it("is not delivered for a chat that was deleted, with no turn live", async () => {
        const { threadId } = await runningTurn();

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const running = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        await run(async (ctx) => await finishHostTurn(ctx, running as never, { reason: "finished" }, Date.now()));
        expect(((await sentCalls())[1] as Row).status).toBe("pending");

        const { endHostThread } = await import("./lib/thread-removed");

        await run(async (ctx) => await endHostThread(ctx, await ctx.db.get("threads", threadId), Date.now()));
        expect(((await sentCalls())[1] as Row).status).toBe("expired");
    });

    it("is not delivered after a Stop that found no turn to stop, because the turn ended first", async () => {
        const { threadId } = await runningTurn();

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const running = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        await run(async (ctx) => await finishHostTurn(ctx, running as never, { reason: "finished" }, Date.now()));
        expect(((await sentCalls())[1] as Row).status).toBe("pending");

        const answer = await as(ownerId).mutation(remote.cancelHostTurn as never, { threadId } as never);

        expect(answer).toMatchObject({ cancelled: false, reason: "no_turn" });
        expect(((await sentCalls())[1] as Row).status).toBe("expired");
    });

    it("still withdraws a prompt the computer has not acknowledged when the chat is deleted or Stop is pressed", async () => {
        const promptSent = async () => {
            const threadId = await hostThread(await pairedDevice(ownerId, 15));

            expect((await sendAs(ownerId, threadId, "go right")).outcome).toBe("sent");

            return threadId;
        };
        const stopped = await promptSent();
        const live = await run(async (ctx) => await liveHostStream(ctx, stopped as never));

        await run(async (ctx) => await stopHostTurn(ctx, live as never, Date.now()));
        expect(((await sentCalls())[0] as Row).status).toBe("expired");

        harness.close();
        harness = lunoraTest(schema as never);
        ownerId = await insertUser();

        const deleted = await promptSent();
        const { endHostThread } = await import("./lib/thread-removed");

        await run(async (ctx) => await endHostThread(ctx, await ctx.db.get("threads", deleted), Date.now()));
        expect(((await sentCalls())[0] as Row).status).toBe("expired");
    });

    it("tells the composer whether the computer took the call, to its owner only", async () => {
        const { threadId } = await runningTurn();

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const call = (await sentCalls())[1] as Row;
        const ask = async (userId: string) => await as(userId).query(remote.getHostSteerDelivery as never, { callId: call._id, threadId } as never);

        expect(await ask(ownerId)).toBe("pending");

        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { status: "completed" } as never));
        expect(await ask(ownerId)).toBe("delivered");

        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { status: "expired" } as never));
        expect(await ask(ownerId)).toBe("failed");

        // One the computer took and then lost may have been applied there: it is not reported as failed.
        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { claimedAt: Date.now(), status: "expired" } as never));
        expect(await ask(ownerId)).toBe("unknown");
        // The computer's own signed answer that it did not take the words: given back. One that says a restart cut it short: the agent may have them.
        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { error: "refused: not allowed", status: "failed" } as never));
        expect(await ask(ownerId)).toBe("failed");
        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { error: "refused: no", status: "denied" } as never));
        expect(await ask(ownerId)).toBe("failed");
        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { error: "interrupted: the app restarted", status: "failed" } as never));
        expect(await ask(ownerId)).toBe("unknown");
        // A call of another person's reads as failed: nothing of it is told.
        expect(await ask(await insertUser())).toBe("failed");
    });

    it("leaves the turn alone when its call fails: the failure finds no stream of its own to end", async () => {
        const { threadId } = await runningTurn();

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const call = (await sentCalls())[1] as Row;

        await run(async (ctx) => await onAcpCallEnded(ctx, call as never, { error: "refused: nope", status: "failed" }, Date.now()));

        const live = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        expect(live).not.toBeNull();
        expect(live?.status).not.toBe("failed");
    });
});

/** Posts more events of the first send's turn, from the sequence the backend expects next (two chunks after `runningTurn`). */
const postMore = async (device: Device, threadId: string, events: Row[], firstSeq = 2) => {
    const { sessionId, turnId } = inputOf((await sentCalls())[0] as Row) as { sessionId: string; turnId: string };

    return await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, firstSeq, sessionId, threadId, turnId }));
};

/** A turn-less post of one event, as the computer sends `steer_outcome`. */
const postTurnless = async (device: Device, sessionId: string, event: Row) =>
    await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [event], sessionId }));

const delivery = async (userId: string, threadId: string, callId: string) =>
    await as(userId).query(remote.getHostSteerDelivery as never, { callId, threadId } as never);

describe("the report of what became of words added to a turn", () => {
    it("is asked for only of a computer at protocol 16, so an older one gets the steer it knows", async () => {
        const old = await runningTurn(15);

        await sendAs(ownerId, old.threadId, "go left", { steer: true });
        expect(inputOf((await sentCalls())[1] as Row).steer).toEqual({ turnId: expect.any(String) });
        expect(inputOf((await sentCalls())[1] as Row).steer).not.toHaveProperty("report");

        harness.close();
        harness = lunoraTest(schema as never);
        ownerId = await insertUser();

        const current = await runningTurn(16);

        await sendAs(ownerId, current.threadId, "go left", { steer: true });
        expect(inputOf((await sentCalls())[1] as Row).steer).toEqual({ report: true, turnId: expect.any(String) });
    });

    it("records on the call, once, that the agent applied the words, and the owner alone reads it", async () => {
        const { device, threadId } = await runningTurn(16);

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const call = (await sentCalls())[1] as Row;

        expect(call.steerOutcome).toBe("sent");
        expect((await postMore(device, threadId, [{ callId: call._id, kind: "steer", text: "go left" }])).outcome).toBe("applied");
        expect(((await sentCalls())[1] as Row).steerOutcome).toBe("applied");
        expect(await delivery(ownerId, threadId, call._id)).toBe("applied");
        // Another person's read, and another thread's, are told nothing: they read as a call that is not there.
        expect(await delivery(await insertUser(), threadId, call._id)).toBe("failed");
    });

    it("takes no outcome from a call of another computer, another thread or a call that is not a steer, and still takes the post", async () => {
        const { device, threadId } = await runningTurn(16);

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const [prompt, steer] = (await sentCalls()) as [Row, Row];
        const other = await pairedDevice(ownerId, 16);

        // The first prompt's own call is not a steer; an id that matches nothing is no failure of the post.
        expect((await postMore(device, threadId, [{ callId: prompt._id, kind: "steer", text: "x" }])).outcome).toBe("applied");
        expect(((await sentCalls())[0] as Row).steerOutcome).toBeUndefined();
        expect((await postTurnless(other, "host-s1", { callId: steer._id, kind: "steer_outcome", outcome: "dropped" })).outcome).toBe("applied");
        expect(((await sentCalls())[1] as Row).steerOutcome).toBe("sent");
        expect((await postTurnless(device, "host-s1", { callId: "nothing", kind: "steer_outcome", outcome: "dropped" })).outcome).toBe("applied");
    });

    it("records words handed back, which can still be dropped later, and nothing else changes an outcome", async () => {
        const { device, threadId } = await runningTurn(16);

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const call = (await sentCalls())[1] as Row;

        await postTurnless(device, "host-s1", { callId: call._id, kind: "steer_outcome", outcome: "handed_back" });
        expect(await delivery(ownerId, threadId, call._id)).toBe("handed_back");
        await postTurnless(device, "host-s1", { callId: call._id, kind: "steer_outcome", outcome: "dropped" });
        expect(await delivery(ownerId, threadId, call._id)).toBe("dropped");
        // Nothing moves a dropped one.
        await postTurnless(device, "host-s1", { callId: call._id, kind: "steer_outcome", outcome: "handed_back" });
        expect(await delivery(ownerId, threadId, call._id)).toBe("dropped");
    });

    it("takes the outcome event only on its own and turn-less, and never stores it as a chunk", async () => {
        const { device, threadId } = await runningTurn(16);

        await sendAs(ownerId, threadId, "go left", { steer: true });

        const call = (await sentCalls())[1] as Row;
        const event = { callId: call._id, kind: "steer_outcome", outcome: "dropped" };

        expect((await postMore(device, threadId, [event])).outcome).not.toBe("applied");
        expect((await postTurnless(device, "host-s1", event)).outcome).toBe("applied");
        expect((await rows("persistentChunks")).some((chunk) => chunk.event?.kind === "steer_outcome")).toBe(false);
    });

    it("leaves the turn's state and the agent's speaking alone: an applied steer is the computer's step", async () => {
        const { device, threadId } = await runningTurn(16);
        const before = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        await sendAs(ownerId, threadId, "go left", { steer: true });
        await postMore(device, threadId, [{ callId: ((await sentCalls())[1] as Row)._id, kind: "steer", text: "go left" }]);

        const after = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        expect(after?.hostState).toBe(before?.hostState);
    });

    it("stands in the saved reply where the agent took it, and the reply reads the same stored", async () => {
        const { device, threadId } = await runningTurn(16);

        await sendAs(ownerId, threadId, "go left", { steer: true });
        await postMore(device, threadId, [
            { callId: ((await sentCalls())[1] as Row)._id, kind: "steer", text: "go left" },
            { kind: "text", text: " and then" },
        ]);

        const live = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        await run(async (ctx) => await finishHostTurn(ctx, live as never, { reason: "finished" }, Date.now()));

        const reply = (await rows("messages", { threadId })).find((row) => row.message?.role === "assistant");

        expect(reply?.providerMetadata?.neore?.hostSteers).toEqual([{ at: 5, words: "go left" }]);
        // The agent's own text stays as it wrote it: the words are beside it, never in it.
        expect(JSON.stringify(reply?.message)).toContain("on it and then");
        expect(JSON.stringify(reply?.message)).not.toContain("go left");
    });

    /** A turn that only used tools: its first two events are the prompt and a tool call, and no text was written. */
    const toolsOnlyTurn = async () => {
        const device = await pairedDevice(ownerId, 16);
        const threadId = await hostThread(device);

        expect((await sendAs(ownerId, threadId, "go right")).outcome).toBe("sent");
        await report(device, threadId, [
            { kind: "turn_start", text: "go right" },
            { id: "t1", kind: "tool", status: "completed", title: "ls", toolKind: "execute" },
        ]);
        await sendAs(ownerId, threadId, "go left", { steer: true });

        return { call: (await sentCalls())[1] as Row, device, threadId };
    };

    it("is saved with the reply and shown live for a turn that used tools and wrote no text", async () => {
        const { call, device, threadId } = await toolsOnlyTurn();

        await postMore(device, threadId, [{ callId: call._id, kind: "steer", text: "go left" }]);

        const live = await run(async (ctx) => await liveHostStream(ctx, threadId as never));
        const body = await as(ownerId).query((await import("../chat/streaming")).getStreamBody as never, { streamId: live?._id } as never);

        expect((body as Row).hostSteers).toEqual([{ at: 0, words: "go left" }]);

        await run(async (ctx) => await finishHostTurn(ctx, live as never, { reason: "finished" }, Date.now()));

        const reply = (await rows("messages", { threadId })).find((row) => row.message?.role === "assistant");

        expect(reply?.providerMetadata?.neore?.hostSteers).toEqual([{ at: 0, words: "go left" }]);
    });

    it("says in the reply that words were cut or left out, never silently", async () => {
        const { call, device, threadId } = await toolsOnlyTurn();
        const long = "x".repeat(5000);

        await postMore(device, threadId, [
            { callId: call._id, kind: "steer", text: long },
            ...Array.from({ length: 22 }, (_, index) => {
                return { callId: call._id, kind: "steer", text: `more ${String(index)}` };
            }),
        ]);

        const live = await run(async (ctx) => await liveHostStream(ctx, threadId as never));

        await run(async (ctx) => await finishHostTurn(ctx, live as never, { reason: "finished" }, Date.now()));

        const reply = (await rows("messages", { threadId })).find((row) => row.message?.role === "assistant");
        const steers = reply?.providerMetadata?.neore?.hostSteers as { at: number; words: string }[];

        expect(steers[0]?.words).toHaveLength(4000);
        expect(steers[0]?.words.endsWith("…")).toBe(true);
        // The twenty-first place is an ellipsis, and the rest are not kept.
        expect(steers).toHaveLength(21);
        expect(steers.at(-1)?.words).toBe("…");
    });

    it("is shown in the live turn at the same place", async () => {
        const { device, threadId } = await runningTurn(16);

        await sendAs(ownerId, threadId, "go left", { steer: true });
        await postMore(device, threadId, [{ callId: ((await sentCalls())[1] as Row)._id, kind: "steer", text: "go left" }]);

        const live = await run(async (ctx) => await liveHostStream(ctx, threadId as never));
        const body = await as(ownerId).query((await import("../chat/streaming")).getStreamBody as never, { streamId: live?._id } as never);

        expect((body as Row).hostSteers).toEqual([{ at: 5, words: "go left" }]);
    });
});
