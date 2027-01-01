/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * A chat whose session opened and was then stopped without a person's wish (the app stopped, or an unanswered Stop) goes on with the next message
 * (`lib/session-resume.ts`): the same agent, computer, folder and worktree, the agent's saved session or the conversation, and the taint of the stopped
 * session. A session a person closed, a removed computer and a deleted chat stay ended. Driven through the real mutations and the ingest.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Device } from "../../test/acp-host-fixtures";
import { signedIn } from "../../test/signed-in";
import { MIN_DEVICE_PROTOCOL, MIN_RESUMED_ALLOW_PROTOCOL, MIN_START_MODEL_PROTOCOL } from "../devices/lib/constants";
import { checkRateLimit } from "../lib/rate-limiter";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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
const { leafRowOf } = await import("../agent/agent-switch");
const { agentSwitchOf } = await import("../agent/agent-switch-logic");
const { CLAUDE, CODEX, hostChatFixtures, hostFixtures } = await import("../../test/acp-host-fixtures");
const calls = await import("./calls");
const remote = await import("./remote");
const { sendToHost } = await import("./send");
const { SESSION_LOAD_MAX_MS, SESSION_OPEN_MAX_MS, START_GRACE_MS } = await import("./lib/constants");
const LOAD_MINUTES = /export const LOAD_MAX_MS = (\d+) \* 60_000;/u;
const { HOST_HANDOFF_MAX_BYTES } = await import("./lib/pending-handoff");
const { webSessionId } = await import("./lib/start");
const { restoreHostThread } = await import("./lib/thread-removed");
const { usageLimitOfferHandler } = await import("./usage-limit-offer");
const { insertAgentSwitchRow, patchAgentSwitchRow } = await import("../agent/table-writes");

registerModule(registry, "acp_calls", calls);
const ingest = await import("./ingest");

registerModule(registry, "acp_ingest", ingest);
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const fixtures = hostFixtures({ harness: () => harness, ownerId: () => ownerId });
const { addRequest, as, rows, run } = fixtures;
const { acpSends, hostThread, newest, pairedDevice, post, readSession, sendOutcome, sessionsOf, startCalls } = hostChatFixtures(
    { ownerId: () => ownerId },
    fixtures,
);

const CAN_LOAD = {
    groups: { sessions: { listNative: { degradation: "none", supported: true }, load: { degradation: "none", supported: true } } },
    reportedAt: 1,
    version: 1,
};

const NOTICES = (await import("./lib/stopped-notice")).STOPPED_NOTICES;

/** A host thread whose agent opened (reporting `capabilities` and its own session id when given) and is idle, with two turns of history. */
const openThread = async (device: Device, open: Row = {}): Promise<string> => {
    const threadId = await hostThread(device);

    await run(async (ctx) => {
        const { page } = await ctx.db.acpSessions.findMany({ where: { threadId: threadId as never } });

        await ctx.db.patch("acpSessions", (page[0] as Row)._id, open as never);
    });

    return threadId;
};

/** The computer closes the session as the desktop does when the app stopped or a Stop went unanswered. */
const closeWith = async (device: Device, threadId: string, reason?: string) =>
    await post(device, (await newest(threadId)).hostSessionId, [], { close: true, ...(reason !== undefined && { reason }) });

const sendTexts = async (): Promise<string[]> => (await acpSends()).map((call) => (JSON.parse(call.input as string) as { text: string }).text);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await fixtures.insertUser();
});

afterEach(() => {
    harness.close();
});

describe("the close that says the app stopped", () => {
    it.each(["app_stopped", "stop_unanswered"] as const)("marks a session that opened as one the chat goes on from (%s)", async (reason) => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, reason);

        expect(await newest(threadId)).toMatchObject({ status: "ended", stoppedBy: reason });
        expect(await readSession(threadId)).toMatchObject({ canReopen: true, canResumeFork: true, status: "ended" });
    });

    it("leaves a person's own close ended: no reason, no way on", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId);

        expect((await newest(threadId)).stoppedBy).toBeUndefined();
        expect((await readSession(threadId))?.canReopen).toBeUndefined();
        expect(await sendOutcome(threadId)).toBe("session_ended");
        expect(await sessionsOf(threadId)).toHaveLength(1);
    });

    it("does not mark a session that was already ended: a later reason changes nothing", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId);
        await closeWith(device, threadId, "app_stopped");

        expect((await newest(threadId)).stoppedBy).toBeUndefined();
    });

    it("does not mark a session that never opened (that is `openFailed`)", async () => {
        const device = await pairedDevice();
        const { threadId } = (await run(
            async (ctx) =>
                await remote.startHostSessionFor(ctx, ownerId, {
                    agentKey: "claude",
                    clientId: "tap-1",
                    deviceId: device.deviceId as never,
                    folderId: "f1",
                    origin: undefined,
                }),
        )) as { threadId: string };

        await closeWith(device, threadId, "app_stopped");

        expect(await newest(threadId)).toMatchObject({ openFailed: true, status: "ended" });
        expect((await newest(threadId)).stoppedBy).toBeUndefined();
    });

    it("stays ended for a removed computer", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { encryptedSecret: null } as never));

        expect((await readSession(threadId))?.canReopen).toBeUndefined();
        expect(await sendOutcome(threadId)).toBe("session_ended");
    });

    it("stays ended after the chat was deleted and restored", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");
        await run(async (ctx) => await restoreHostThread(ctx, { _id: threadId as never, runner: "host" } as never, Date.now()));

        expect(await newest(threadId)).toMatchObject({ status: "ended", stoppedBy: "app_stopped" });
    });
});

describe("a chat whose session was stopped", () => {
    it("goes on with the next message in a new session of the same agent, computer and folder, and hands the conversation over", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");
        expect(await sendOutcome(threadId, "carry on")).toBe("sent");

        const sessions = await sessionsOf(threadId);

        expect(sessions).toHaveLength(2);
        expect(sessions.at(-1)).toMatchObject({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1", status: "starting" });
        expect(await startCalls()).toHaveLength(1);

        const [sent] = await sendTexts();

        expect(sent).toContain(NOTICES.app_stopped);
        expect(sent).toContain("question 0");
        expect(sent?.endsWith("carry on")).toBe(true);
    });

    it("tells the agent why after an unanswered Stop, in words of its own", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "stop_unanswered");
        expect(await sendOutcome(threadId, "carry on")).toBe("sent");

        const [sent] = await sendTexts();

        expect(sent).toContain(NOTICES.stop_unanswered);
        expect(sent).not.toContain(NOTICES.app_stopped);
    });

    // `mcp` is a source no switch adds by itself: only the stopped session's own mark can bring it along.
    it.each([
        ["hands the conversation over", {}],
        ["loads the agent's saved session", { capabilities: CAN_LOAD, nativeSessionId: "native-1" }],
    ])("keeps the taint of the stopped session, on the start and every prompt, when it %s, and when it is stopped again", async (_case, saved) => {
        const device = await pairedDevice();
        const threadId = await openThread(device, { ...saved, taintedBy: ["mcp"] });

        for (let stop = 0; stop < 2; stop += 1) {
            await closeWith(device, threadId, "app_stopped");
            await sendOutcome(threadId, `go on ${String(stop)}`);

            const fresh = await newest(threadId);

            expect(fresh.taintedBy).toContain("mcp");
            expect(((await startCalls()).at(-1) as Row).taintedBy).toEqual(fresh.taintedBy);

            await post(device, fresh.hostSessionId, [
                { ...CLAUDE, kind: "session_open", ...("nativeSessionId" in saved && { ...saved, reattach: { loaded: true } }) },
            ]);
            await sendOutcome(threadId, `go on ${String(stop)}`);
            expect(((await acpSends()).at(-1) as Row).taintedBy).toEqual(fresh.taintedBy);
        }

        expect(await sessionsOf(threadId)).toHaveLength(3);
    });

    it("keeps the thread's worktree: the new start names the same id", async () => {
        const device = await pairedDevice();
        const threadId = await openThread(device, { worktreeBranch: "neore/0123abcd", worktreeId: "0123abcd", worktreeState: "active" });

        await closeWith(device, threadId, "app_stopped");
        expect(await sendOutcome(threadId)).toBe("sent");

        expect(await newest(threadId)).toMatchObject({ worktreeId: "0123abcd" });
        expect(JSON.parse(((await startCalls()).at(-1) as Row).input as string).worktree).toMatchObject({ id: "0123abcd" });
    });

    it("keys the new session on the stopped one, and takes a second message behind the first one's turn", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");

        expect(await sendOutcome(threadId, "first")).toBe("sent");
        expect(await sendOutcome(threadId, "second")).toBe("turn_running");

        const [stopped, resumed, ...others] = await sessionsOf(threadId);

        expect(others).toHaveLength(0);
        expect(resumed?.hostSessionId).toBe(await webSessionId(ownerId, `resume:${String(stopped?._id)}`, { kind: "switch", threadId }));
        expect(await startCalls()).toHaveLength(1);
    });

    it("answers a retry of a send that was taken as a duplicate, and opens nothing for it", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");

        const requestId = crypto.randomUUID();

        expect(await sendOutcome(threadId, "carry on", requestId)).toBe("sent");
        expect(await sendOutcome(threadId, "carry on", requestId)).toBe("duplicate");
        expect(await sessionsOf(threadId)).toHaveLength(2);
        expect(await acpSends()).toHaveLength(1);
    });

    describe("that took over from a cloud chat", () => {
        /** The chat's first row is the divider that holds the conversation of the chat before it, as a switch across the runner writes it. */
        const takenOver = async (device: Device, handoff: string) => {
            const threadId = await hostThread(device);

            await run(async (ctx) => {
                const to = { ...CLAUDE, hostId: device.deviceId, kind: "host" as const };
                const part = { from: { kind: "model" as const, model: "a-model" }, handoff, mode: "portable" as const, to };
                const id = await insertAgentSwitchRow(ctx.db, {
                    // Before the first prompt, which `hostThread` saved at 0.
                    order: -1,
                    part: { ...part, startMessageId: "first" },
                    threadId: threadId as never,
                    userId: ownerId,
                });

                await patchAgentSwitchRow(ctx.db, id, { ...part, startMessageId: id });
            });
            await closeWith(device, threadId, "app_stopped");

            return threadId;
        };

        it("hands over the conversation of before too, ahead of the turns said here", async () => {
            const threadId = await takenOver(await pairedDevice(), "RECORD OF THE CLOUD CHAT");

            expect(await sendOutcome(threadId, "carry on")).toBe("sent");

            const [sent] = await sendTexts();

            expect(sent?.indexOf(NOTICES.app_stopped)).toBe(0);
            expect(sent?.indexOf("RECORD OF THE CLOUD CHAT")).toBeGreaterThan(0);
            expect(sent?.indexOf("question 0")).toBeGreaterThan(sent?.indexOf("RECORD OF THE CLOUD CHAT") ?? Infinity);
        });

        it("says that earlier turns are missing when that conversation does not fit beside them", async () => {
            const threadId = await takenOver(await pairedDevice(), `RECORD ${"x".repeat(HOST_HANDOFF_MAX_BYTES - 100)}`);

            expect(await sendOutcome(threadId, "carry on")).toBe("sent");

            const [sent] = await sendTexts();

            expect(sent).not.toContain("RECORD x");
            expect(sent).toContain("Earlier turns are not included.");
            expect(sent).toContain("question 0");
        });
    });

    it("throws an error it does not know, and never tells it as an ended session", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");

        // Another chat's session already holds the id the new one would take: no send gets here, so it is a bug, not an answer.
        const stopped = await newest(threadId);
        const hostSessionId = await webSessionId(ownerId, `resume:${String(stopped._id)}`, { kind: "switch", threadId });
        const elsewhere = await hostThread(device);

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId: elsewhere } });

            await ctx.db.patch("acpSessions", page[0]._id, { hostSessionId });
        });

        await expect(sendOutcome(threadId)).rejects.toThrow("That switch was already made");
        expect(await sessionsOf(threadId)).toHaveLength(1);
    });

    it("still offers another agent after a usage-limit stop: nobody switched away, the app only started again", async () => {
        const device = await pairedDevice();
        const threadId = await openThread(device, { capabilities: CAN_LOAD, nativeSessionId: "native-1" });

        await run(async (ctx) => {
            const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });

            await ctx.db.patch("messages", thread.activeLeafMessageId, { providerMetadata: { neore: { runtime: "acp-host", usageLimit: { resetAt: 5 } } } });
        });
        await closeWith(device, threadId, "app_stopped");
        expect(await sendOutcome(threadId)).toBe("session_starting");

        expect(await run(async (ctx) => await usageLimitOfferHandler(ctx, { threadId: threadId as never, userId: ownerId }))).toMatchObject({
            agentKey: "claude",
            kind: "switch",
            resetAt: 5,
        });
    });

    it("a chat with no message yet starts a plain new session, with nothing handed over that would count against it", async () => {
        const device = await pairedDevice();
        const opened = await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ ...CLAUDE, kind: "session_open", nativeSessionId: "native-1" }],
                    sessionId: "host-empty",
                }),
        );
        const threadId = opened.threadId as string;

        await closeWith(device, threadId, "app_stopped");
        expect(await sendOutcome(threadId, "hello")).toBe("sent");
        expect(await sessionsOf(threadId)).toHaveLength(2);
        expect(await sendTexts()).toEqual(["hello"]);
        // Every session that opened has an id of the agent's own: it is no sign that one was to be loaded and was not.
        expect((await newest(threadId)).taintedBy).toBeUndefined();
        expect(((await startCalls()).at(-1) as Row).taintedBy).toEqual([]);
    });

    it("refuses the send for a project the computer is kept out of, as a reopen does, and writes nothing", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds: ["someone-else"] } as never));

        expect(await sendOutcome(threadId)).toBe("session_ended");
        expect(await sessionsOf(threadId)).toHaveLength(1);
    });

    describe("that may not go on now", () => {
        const refusedAs = async (threadId: string, extra: Row = {}) => {
            const outcome = await sendOutcome(threadId, "carry on", crypto.randomUUID(), extra);

            // Nothing is left of the try: the stopped session is still the newest, marked, and no start, prompt or divider was written.
            expect(await sessionsOf(threadId)).toHaveLength(1);
            expect(await newest(threadId)).toMatchObject({ status: "ended", stoppedBy: "app_stopped" });
            expect(await startCalls()).toHaveLength(0);
            expect(await rows("messages", { threadId })).toHaveLength(4);

            return outcome;
        };
        const stopped = async () => {
            const device = await pairedDevice();
            const threadId = await hostThread(device);

            await closeWith(device, threadId, "app_stopped");

            return { device, threadId };
        };
        const patchDevice = async ({ deviceId }: Device, fields: Row) => await run(async (ctx) => await ctx.db.patch("devices", deviceId as never, fields));

        it("is refused once the person withdrew the approval of the agent for the folder", async () => {
            const { device, threadId } = await stopped();

            await patchDevice(device, { acpOffers: [CODEX] });

            expect(await refusedAs(threadId)).toBe("session_ended");
        });

        it("is told that the app is outdated, not that the computer is busy", async () => {
            const { device, threadId } = await stopped();

            await patchDevice(device, { hostProtocol: MIN_DEVICE_PROTOCOL - 1 });

            expect(await refusedAs(threadId)).toBe("outdated");
        });

        it("is refused when the organization no longer allows an agent", async () => {
            const { threadId } = await stopped();

            expect(["left_organization", "not_allowed"]).toContain(await refusedAs(threadId, { organizationId: "org-gone" }));
        });

        it("is refused for a locked chat without a proof of its passcode", async () => {
            const { threadId } = await stopped();

            await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { lockedAt: Date.now() }));

            expect(await refusedAs(threadId)).toBe("locked");
        });

        it("spends the budget of starts, and is refused when it is spent", async () => {
            const { threadId } = await stopped();

            await run(async (ctx) => {
                for (let index = 0; index < 10; index += 1) {
                    await checkRateLimit(ctx, "hosts/start:free", { key: ownerId });
                }
            });

            expect(await refusedAs(threadId)).toBe("rate_limited");
        });

        it("says at once that an earlier prompt cannot be changed, and opens nothing for it", async () => {
            const { threadId } = await stopped();
            const [prompt] = await rows("messages", { text: "question 1", threadId });

            expect(await refusedAs(threadId, { fromMessageId: (prompt as Row)._id })).toBe("earlier_session");
        });
    });
});

describe("a stopped session whose agent can load its saved session", () => {
    const stoppedLoadable = async () => {
        const device = await pairedDevice();
        const threadId = await openThread(device, { capabilities: CAN_LOAD as never, nativeSessionId: "native-1" });

        await closeWith(device, threadId, "app_stopped");

        return { device, threadId };
    };

    it("starts the new session with the saved session's id, and holds the message until the agent says whether it loaded", async () => {
        const { threadId } = await stoppedLoadable();

        expect(await sendOutcome(threadId, "carry on")).toBe("session_starting");

        const sessions = await sessionsOf(threadId);

        expect(sessions).toHaveLength(2);
        expect(sessions.at(-1)).toMatchObject({ agentKey: "claude", nativeSessionId: "native-1", status: "starting" });
        expect(JSON.parse(((await startCalls()).at(-1) as Row).input as string)).toMatchObject({ nativeSessionId: "native-1" });
        expect(await acpSends()).toHaveLength(0);

        const divider = (await rows("messages", { threadId })).find((message) => agentSwitchOf(message));

        expect(agentSwitchOf(divider as never)).toMatchObject({ mode: "native", stoppedBy: "app_stopped" });
        // The same message sent again while the session opens is still held, not a second session.
        expect(await sendOutcome(threadId, "carry on")).toBe("session_starting");
        expect(await sessionsOf(threadId)).toHaveLength(2);
    });

    describe("when the start ended over the chat's model", () => {
        beforeEach(() => {
            vi.useFakeTimers({ toFake: ["Date"] });
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        /** The chat's saved session was asked for again, and the agent is not on the model. */
        const failedOver = async (code: string, { hasLapsed = false } = {}) => {
            const { device, threadId } = await stoppedLoadable();

            const stopped = await newest(threadId);

            await run(async (ctx) => {
                await ctx.db.patch("devices", device.deviceId as never, { hostProtocol: MIN_START_MODEL_PROTOCOL });
                await ctx.db.patch("acpSessions", stopped._id, { model: { name: "Sonnet", optionId: "model", valueId: "sonnet" } });
            });
            expect(await sendOutcome(threadId, "carry on")).toBe("session_starting");

            const { hostSessionId: sessionId } = await newest(threadId);

            if (hasLapsed) {
                vi.setSystemTime(Date.now() + 60 * 60_000);
                await run(async (ctx) => await ctx.runMutation(calls.endUnopenedSession, { deviceId: device.deviceId, hostSessionId: sessionId }));
                expect((await newest(threadId)).status).toBe("ended");
            }

            await run(
                async (ctx) =>
                    await ctx.runMutation(ingest.applyHostEvents, { deviceId: device.deviceId, events: [{ code, kind: "start_failed" }], sessionId }),
            );

            return { device, threadId };
        };

        it.each([
            ["model_gone", "gone"],
            ["model_refused", "refused"],
            ["model_unanswered", "unanswered"],
            ["model_unconfirmed", "unconfirmed"],
            ["model_unlisted", "unlisted"],
        ])("keeps the saved session for the next message, and says why (%s)", async (code, modelNotTaken) => {
            const { threadId } = await failedOver(code);
            const failed = await newest(threadId);

            expect(await readSession(threadId)).toMatchObject({ canReopen: true, modelName: "Sonnet", modelNotTaken, status: "ended" });

            vi.setSystemTime(Date.now() + 60_000);
            await run(async (ctx) => await ctx.db.patch("devices", failed.deviceId as never, { lastSeenAt: Date.now() }));
            expect(await sendOutcome(threadId, "once more")).toBe("session_starting");

            const next = await newest(threadId);

            expect(next._id).not.toBe(failed._id);
            expect(next).toMatchObject({ nativeSessionId: "native-1", status: "starting" });
            expect(next.taintedBy).toEqual(failed.taintedBy);
            expect(JSON.parse(((await startCalls()).at(-1) as Row).input as string)).toMatchObject({
                model: { optionId: "model", valueId: "sonnet" },
                nativeSessionId: "native-1",
            });

            const divider = (await rows("messages", { threadId })).find((message) => agentSwitchOf(message));

            expect(agentSwitchOf(divider as never)).toMatchObject({ mode: "native" });
        });

        it("hands the conversation over once the start had lapsed before the computer said why: it was given up by then", async () => {
            const { device, threadId } = await failedOver("model_refused", { hasLapsed: true });

            await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt: Date.now() }));
            expect(await sendOutcome(threadId, "once more")).toBe("sent");
            expect((await newest(threadId)).nativeSessionId).toBeUndefined();
            expect((await sendTexts()).at(-1)).toContain("once more");
            expect((await sendTexts()).at(-1)).not.toBe("once more");
        });

        it("starts no agent for the message its client sends again by itself right after", async () => {
            const { threadId } = await failedOver("model_unlisted");
            const started = (await startCalls()).length;

            vi.setSystemTime(Date.now() + 3000);
            expect(await sendOutcome(threadId, "carry on")).toBe("busy");
            expect(await startCalls()).toHaveLength(started);
            expect((await newest(threadId)).status).toBe("ended");
        });
    });

    describe("while the agent takes long to load it", () => {
        beforeEach(() => {
            vi.useFakeTimers({ toFake: ["Date"] });
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        const startLoading = async () => {
            const { device, threadId } = await stoppedLoadable();

            await sendOutcome(threadId, "carry on");

            const { hostSessionId } = await newest(threadId);

            return {
                device,
                hostSessionId,
                /** The check at the end of the grace period, `ms` later. */
                lookAgain: async (ms: number) => {
                    vi.setSystemTime(Date.now() + ms);
                    await run(async (ctx) => await ctx.runMutation(calls.endUnopenedSession, { deviceId: device.deviceId, hostSessionId }));
                },
                stillLoading: async () => await post(device, hostSessionId, [], { check: true }),
                threadId,
            };
        };

        it("keeps the session starting while the computer says so, and ends it a grace period after it stopped saying so", async () => {
            const { lookAgain, stillLoading, threadId } = await startLoading();

            for (let minute = 0; minute < 6; minute += 2) {
                await stillLoading();
                await lookAgain(START_GRACE_MS - 1000);

                expect((await newest(threadId)).status).toBe("starting");
            }

            await lookAgain(1000);

            expect(await newest(threadId)).toMatchObject({ openFailed: true, status: "ended" });
        });

        it("ends it after the longest load all the same", async () => {
            const { lookAgain, stillLoading, threadId } = await startLoading();

            vi.setSystemTime(Date.now() + SESSION_OPEN_MAX_MS);
            await stillLoading();
            await lookAgain(0);

            expect((await newest(threadId)).status).toBe("ended");
        });

        it("ends it when the person stops the load, tells the computer so, and hands the conversation over with the next message", async () => {
            const { stillLoading, threadId } = await startLoading();
            const stop = async () => await as(ownerId).mutation(remote.cancelHostTurn as never, { start: true, threadId } as never);

            expect(await readSession(threadId)).not.toHaveProperty("loadsHistory");
            expect(await stillLoading()).toMatchObject({ ended: false });
            expect(await readSession(threadId)).toMatchObject({ loadsHistory: true, status: "starting" });
            expect(await stop()).toEqual({ cancelled: true });
            expect(await stillLoading()).toMatchObject({ ended: true });
            expect(await stop()).toEqual({ cancelled: false, reason: "no_turn" });

            expect(await sendOutcome(threadId, "carry on")).toBe("sent");
            expect((await sendTexts()).at(-1)).toContain("question 0");
        });

        it("waits as long as the computer does", () => {
            const source = readFileSync(join(import.meta.dirname, "../../../apps/desktop/src/acp/load-watch.ts"), "utf8");

            expect(SESSION_LOAD_MAX_MS).toBe(Number(LOAD_MINUTES.exec(source)?.[1]) * 60_000);
        });
    });

    it("sends only the notice and the message once the agent loaded the session", async () => {
        const { device, threadId } = await stoppedLoadable();

        await sendOutcome(threadId, "carry on");

        const fresh = await newest(threadId);

        await post(device, fresh.hostSessionId, [{ ...CLAUDE, kind: "session_open", nativeSessionId: "native-1", reattach: { loaded: true } }]);
        expect(await sendOutcome(threadId, "carry on")).toBe("sent");

        const [sent] = await sendTexts();

        expect(sent).toContain(NOTICES.app_stopped);
        expect(sent).not.toContain("question 0");
        expect(sent?.endsWith("carry on")).toBe(true);
    });

    it("has Continue taken as written by the agent that comes back: it goes with the note, and there is no standing to keep", async () => {
        const { device, threadId } = await stoppedLoadable();
        const sendContinue = async () =>
            await run(
                async (ctx) =>
                    await ctx.runMutation(sendToHost, {
                        own: true,
                        plan: "free",
                        requestId: crypto.randomUUID(),
                        text: "Continue where you left off.",
                        threadId,
                        userId: ownerId,
                    } as never),
            );

        expect(await sendContinue()).toMatchObject({ outcome: "session_starting" });
        await post(device, (await newest(threadId)).hostSessionId, [
            { ...CLAUDE, kind: "session_open", nativeSessionId: "native-1", reattach: { loaded: true } },
        ]);
        expect(await sendContinue()).toMatchObject({ outcome: "sent" });

        const input = JSON.parse((await acpSends()).at(-1)?.input as string);

        expect(input).toMatchObject({ asWritten: true, text: expect.stringContaining(NOTICES.app_stopped) });
        expect(input).not.toHaveProperty("keepStanding");
    });

    it("sends nothing by itself once the session is open: the note waits for a message the person writes", async () => {
        const { device, threadId } = await stoppedLoadable();

        await sendOutcome(threadId, "carry on");
        await post(device, (await newest(threadId)).hostSessionId, [
            { ...CLAUDE, kind: "session_open", nativeSessionId: "native-1", reattach: { loaded: true } },
        ]);

        expect((await newest(threadId)).status).toBe("idle");
        expect(await acpSends()).toHaveLength(0);
    });

    it("loads the saved session again when the app stopped a second time before any message reached it", async () => {
        const { device, threadId } = await stoppedLoadable();

        await sendOutcome(threadId, "carry on");
        await post(device, (await newest(threadId)).hostSessionId, [
            { ...CLAUDE, capabilities: CAN_LOAD, kind: "session_open", nativeSessionId: "native-1", reattach: { loaded: true } },
        ]);
        await closeWith(device, threadId, "app_stopped");

        expect(await sendOutcome(threadId, "carry on")).toBe("session_starting");
        expect(await sessionsOf(threadId)).toHaveLength(3);
        expect(await newest(threadId)).toMatchObject({ nativeSessionId: "native-1", status: "starting" });
    });

    it("hands the whole conversation to an agent whose load failed: the first prompt carries it", async () => {
        const { device, threadId } = await stoppedLoadable();

        await sendOutcome(threadId, "carry on");

        const fresh = await newest(threadId);

        await post(device, fresh.hostSessionId, [
            { ...CLAUDE, kind: "session_open", nativeSessionId: "native-2", reattach: { loaded: false, reason: "load_failed" } },
        ]);
        expect(await sendOutcome(threadId, "carry on")).toBe("sent");

        const divider = (await rows("messages", { threadId })).find((message) => agentSwitchOf(message));

        expect(agentSwitchOf(divider as never)).toMatchObject({ fallbackReason: "load_failed", mode: "portable" });

        const [sent] = await sendTexts();

        expect(sent).toContain(NOTICES.app_stopped);
        expect(sent).toContain("question 0");
        expect(sent).toContain("answer 1");
        expect(sent?.endsWith("carry on")).toBe(true);
    });

    describe("after a last prompt", () => {
        const startedFrom = async () => JSON.parse(((await startCalls()).at(-1) as Row).input as string).nativeSessionId as string | undefined;
        const prompted = async () => {
            const device = await pairedDevice();
            const threadId = await openThread(device, { capabilities: CAN_LOAD as never, nativeSessionId: "native-1" });

            expect(await sendOutcome(threadId, "add the tests")).toBe("sent");

            const [stream] = await rows("persistentStreams", { threadId });

            return { device, threadId, turnId: (stream as Row).hostTurnId as string };
        };

        it("that never reached the agent hands the conversation over, so the next message, or Continue, goes on from that prompt", async () => {
            const { device, threadId } = await prompted();

            // The computer still counted as online, but its app was gone: the next start closes the session, with the prompt never taken.
            await closeWith(device, threadId, "app_stopped");

            expect(await sendOutcome(threadId, "Continue where you left off.")).toBe("sent");
            expect(await startedFrom()).toBeUndefined();

            const sent = (await sendTexts()).at(-1);

            expect(sent).toContain("add the tests");
            expect(sent?.endsWith("Continue where you left off.")).toBe(true);
        });

        it("that the person stopped before the computer took it is handed over too, though no reply says so", async () => {
            const { device, threadId } = await prompted();

            await as(ownerId).mutation(remote.cancelHostTurn as never, { threadId } as never);
            await closeWith(device, threadId, "app_stopped");

            expect(await sendOutcome(threadId, "go on")).toBe("sent");
            expect(await startedFrom()).toBeUndefined();
            expect(JSON.parse((await acpSends()).at(-1)?.input as string).text).toContain("add the tests");
        });

        it("that the computer held when its app stopped is told as one that never reached the agent", async () => {
            const { device, threadId, turnId } = await prompted();
            const { hostSessionId } = await newest(threadId);

            await post(device, hostSessionId, [{ kind: "turn_start", text: "add the tests" }], { firstSeq: 0, threadId, turnId });
            await closeWith(device, threadId, "app_stopped");
            await sendOutcome(threadId, "go on");

            expect(await startedFrom()).toBeUndefined();
        });

        it("that the agent was at work on loads its saved session, which holds the prompt", async () => {
            const { device, threadId, turnId } = await prompted();
            const { hostSessionId } = await newest(threadId);

            await post(
                device,
                hostSessionId,
                [
                    { kind: "turn_start", text: "add the tests" },
                    { kind: "text", text: "Looking" },
                ],
                { firstSeq: 0, threadId, turnId },
            );
            await closeWith(device, threadId, "app_stopped");

            expect(await sendOutcome(threadId, "go on")).toBe("session_starting");
            expect(await startedFrom()).toBe("native-1");
        });
    });

    it("does not load a session saved before a context reset", async () => {
        const device = await pairedDevice();
        const threadId = await openThread(device, { capabilities: CAN_LOAD as never, nativeSessionId: "native-1" });
        const { insertContextResetRow } = await import("../agent/table-writes");

        await run(async (ctx) => {
            const leaf = await leafRowOf(ctx, (await ctx.db.threads.findFirst({ where: { _id: threadId as never } })) as never);
            const reset = await insertContextResetRow(ctx.db, { order: 99, parentMessageId: leaf?._id, threadId: threadId as never, userId: ownerId } as never);

            await ctx.db.patch("threads", threadId as never, {
                activeLeafMessageId: reset as never,
                contextResetMessageId: reset as never,
                hasContextReset: true,
            });
        });
        await closeWith(device, threadId, "app_stopped");

        expect(await sendOutcome(threadId, "carry on")).toBe("sent");
        expect((await startCalls()).every((call) => JSON.parse(call.input as string).nativeSessionId === undefined)).toBe(true);
    });
});

describe("the close's reason on the wire", () => {
    it("reads the two words and takes any other as no reason", async () => {
        const { readStoppedBy } = await import("./validators");

        expect(readStoppedBy("app_stopped")).toBe("app_stopped");
        expect(readStoppedBy("stop_unanswered")).toBe("stop_unanswered");
        expect(readStoppedBy("the_future")).toBeUndefined();
        expect(readStoppedBy(7)).toBeUndefined();
        expect(readStoppedBy(undefined)).toBeUndefined();
    });

    it("pins the notices the agent is told, since they reach a model", () => {
        expect(NOTICES.app_stopped).toBe(
            "Note from the app: your session was stopped, or the app on this computer was closed or restarted, so your session was started again. A turn that was running was cut off, and any background work you had started was stopped with it. Check what still runs before you rely on it.",
        );
        expect(NOTICES.given_up).toBe(
            "Note from the app: the person kept another chat of the same task, so your session was ended. What was not committed was to be committed to your branch, and the folder may have been removed and made again from it. Any background work you had started was stopped. Look at the state of the files before you rely on it.",
        );
        expect(NOTICES.stop_unanswered).toBe(
            "Note from the app: you did not answer a request to stop in time, so your session was ended and started again. Any background work you had started was stopped with it. Check what still runs before you rely on it.",
        );
    });
});

describe("the permission requests of a chat that was resumed after the app restarted", () => {
    const SAID = { resumedShown: true };
    const SAVED = { capabilities: CAN_LOAD, nativeSessionId: "native-1" };
    const LOADED = { ...CLAUDE, ...SAVED, kind: "session_open", reattach: { loaded: true } };

    /** The computer reports events of the newest prompt's turn. */
    const report = async (device: Device, threadId: string, events: Row[], firstSeq: number) => {
        const { sessionId, turnId } = JSON.parse(((await acpSends()).at(-1) as Row).input as string) as { sessionId: string; turnId: string };

        await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, firstSeq, sessionId, threadId, turnId }));
    };

    /** The chat goes on with the next message, its agent reports `open`, and its turn waits on a request. */
    const resume = async (device: Device, threadId: string, open: Row = LOADED, reason = "app_stopped") => {
        await closeWith(device, threadId, reason);
        await sendOutcome(threadId, "go on");
        await post(device, (await newest(threadId)).hostSessionId, [open]);

        // One computer takes a few open calls at a time, and these were carried out.
        const carriedOut = await rows("deviceCalls", {});

        for (const call of carriedOut) {
            await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { status: "completed" }));
        }

        expect(await sendOutcome(threadId, "go on")).toBe("sent");
        await report(device, threadId, [{ kind: "turn_start", text: "go on" }], 0);

        const [live] = (await rows("persistentStreams", { threadId })).toSorted((left, right) => right._creationTime - left._creationTime);

        await addRequest(live?._id as string, 1, "r1");
    };

    const requestOf = async (threadId: string): Promise<Row> => {
        const [request] = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

        return request as Row;
    };
    const kindsOf = (request: Row): string[] => request.options.map((option: Row) => option.kind);
    const allow = async (threadId: string, said: Row = SAID) =>
        await signedIn(harness, ownerId).mutation(
            remote.answerHostPermission as never,
            { optionId: "r1-allow_once", requestId: "r1", threadId, ...said } as never,
        );
    const answers = async () => await rows("deviceCalls", { toolName: "acp_permission_answer" });
    const lastStart = async () => (await startCalls()).at(-1) as Row;

    it("are allowed from another device, by an app that says what a resumed session is, restart after restart", async () => {
        const device = await pairedDevice(MIN_RESUMED_ALLOW_PROTOCOL);
        const threadId = await openThread(device, SAVED);

        for (let restart = 1; restart <= 2; restart += 1) {
            await resume(device, threadId);

            expect(await newest(threadId)).toMatchObject({ resumed: true });
            expect((await newest(threadId)).restored).toBeUndefined();
            // The computer is told the same, and that nothing untrusted is known of.
            expect(JSON.parse((await lastStart()).input as string)).toMatchObject({ nativeSessionId: "native-1", resumed: true });
            expect((await lastStart()).taintedBy).toEqual([]);

            const request = await requestOf(threadId);

            expect(request).toMatchObject({ resumed: true });
            expect(kindsOf(request)).toEqual(["allow_once", "reject_once"]);

            if (restart === 1) {
                await report(
                    device,
                    threadId,
                    [
                        { kind: "text", text: "done" },
                        { kind: "turn_end", reason: "finished" },
                    ],
                    2,
                );
            }
        }

        await expect(allow(threadId, {})).rejects.toThrow("Update or reload the app");
        await expect(allow(threadId, { channel: "push-action", resumedShown: true })).rejects.toThrow("comes from a resumed session");
        expect(await answers()).toHaveLength(0);

        await expect(allow(threadId)).resolves.toEqual({ sent: true });
        expect(await answers()).toHaveLength(1);
    });

    const onlyOnTheComputer = async (threadId: string, reason: "restored" | "tainted") => {
        const request = await requestOf(threadId);

        expect(request).toMatchObject({ [reason]: true });
        expect(request.resumed).toBeUndefined();
        expect(kindsOf(request)).toEqual(["reject_once"]);
        await expect(allow(threadId)).rejects.toThrow("only be allowed on your computer");
        expect(await answers()).toHaveLength(0);
    };

    it("are allowed only on the computer when the session was given untrusted content before the restart, which its start signs", async () => {
        const device = await pairedDevice(MIN_RESUMED_ALLOW_PROTOCOL);
        const threadId = await openThread(device, { ...SAVED, taintedBy: ["mcp"] });

        await resume(device, threadId);

        expect((await lastStart()).taintedBy).toEqual(["mcp"]);
        await onlyOnTheComputer(threadId, "tainted");
    });

    it("are allowed only on a computer whose app is too old to take the allow, and its start says nothing it would not read", async () => {
        const device = await pairedDevice(MIN_RESUMED_ALLOW_PROTOCOL - 1);
        const threadId = await openThread(device, SAVED);

        await resume(device, threadId);

        expect(JSON.parse((await lastStart()).input as string)).not.toHaveProperty("resumed");
        expect(await newest(threadId)).toMatchObject({ restored: true });
        await onlyOnTheComputer(threadId, "tainted");
    });

    it.each([
        ["was forked, or loaded from a saved one by a switch of agent", { ...SAVED, restored: true }],
        ["was imported from outside Neore", { ...SAVED, importState: "done" }],
        ["is from before its row kept what it was given", { ...SAVED, taintVersion: null }],
    ])("are allowed only on the computer when the stopped session %s", async (_case, open) => {
        const device = await pairedDevice(MIN_RESUMED_ALLOW_PROTOCOL);
        const threadId = await openThread(device, open);

        await resume(device, threadId);

        expect(await newest(threadId)).toMatchObject({ restored: true });
        expect((await newest(threadId)).resumed).toBeUndefined();
        await onlyOnTheComputer(threadId, "tainted");
    });

    it("are allowed only on the computer after an unanswered Stop, which is no restart", async () => {
        const device = await pairedDevice(MIN_RESUMED_ALLOW_PROTOCOL);
        const threadId = await openThread(device, SAVED);

        await resume(device, threadId, LOADED, "stop_unanswered");

        expect((await newest(threadId)).resumed).toBeUndefined();
        await onlyOnTheComputer(threadId, "tainted");
    });

    it("are allowed only on the computer once the saved session did not load and the conversation was handed over, on the row and in the next prompt", async () => {
        const device = await pairedDevice(MIN_RESUMED_ALLOW_PROTOCOL);
        const threadId = await openThread(device, SAVED);

        await resume(device, threadId, { ...LOADED, nativeSessionId: "native-2", reattach: { loaded: false, reason: "load_failed" } });

        expect((await newest(threadId)).taintedBy).toEqual(["web", "device"]);
        expect(((await acpSends()).at(-1) as Row).taintedBy).toEqual(["web", "device"]);
        await onlyOnTheComputer(threadId, "tainted");
    });

    it("carry the taint of a handed-over conversation when the start itself failed and the next message opens a fresh session", async () => {
        const device = await pairedDevice(MIN_RESUMED_ALLOW_PROTOCOL);
        const threadId = await openThread(device, SAVED);

        await closeWith(device, threadId, "app_stopped");
        await sendOutcome(threadId, "go on");
        await closeWith(device, threadId);
        expect(await newest(threadId)).toMatchObject({ openFailed: true, resumed: true });

        expect(await sendOutcome(threadId, "go on")).toBe("sent");
        expect((await newest(threadId)).taintedBy).toEqual(["web", "device"]);
        expect((await lastStart()).taintedBy).toEqual(["web", "device"]);
    });
});
