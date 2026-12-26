/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * A chat whose session opened and was then stopped without a person's wish (the app stopped, or an unanswered Stop) goes on with the next message
 * (`lib/session-resume.ts`): the same agent, computer, folder and worktree, the agent's saved session or the conversation, and the taint of the stopped
 * session. A session a person closed, a removed computer and a deleted chat stay ended. Driven through the real mutations and the ingest.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_WORKTREE_PROTOCOL } from "../devices/lib/constants";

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
const devices = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const { applyHostEvents } = await import("./ingest");
const { leafRowOf } = await import("../agent/agent-switch");
const { agentSwitchOf } = await import("../agent/agent-switch-logic");
const { hostFixtures } = await import("../../test/acp-host-fixtures");
const calls = await import("./calls");
const functions = await import("./functions");
const remote = await import("./remote");
const send = await import("./send");
const { restoreHostThread } = await import("./lib/thread-removed");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const CLAUDE = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };
const CODEX = { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" };

const fixtures = hostFixtures({ harness: () => harness, ownerId: () => ownerId });
const { as, rows, run } = fixtures;

interface Device {
    deviceId: string;
    secret: string;
}

let manifestAt = 0;

/** A paired, online computer that offers both agents and reports the worktree protocol. */
const pairedDevice = async (): Promise<Device> => {
    const { deviceId, secret } = (await as(ownerId).mutation(devices.registerDevice as never, { name: "Laptop", platform: "linux" } as never)) as Device;

    manifestAt += 1;

    const payload = JSON.stringify({
        acpOffers: [CLAUDE, CODEX],
        deviceId,
        issuedAt: Date.now() + manifestAt,
        kind: "manifest",
        protocol: MIN_WORKTREE_PROTOCOL,
        tools: [],
        v: 1,
    });

    await as(ownerId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return { deviceId, secret };
};

const addTurn = async (threadId: string, order: number, role: "assistant" | "user", text: string, parentMessageId?: string) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: role === "user" ? { content: text, role } : { content: [{ text, type: "text" as const }], role },
                order,
                ...(parentMessageId !== undefined && { parentMessageId }),
                status: "success",
                stepOrder: role === "user" ? 0 : 1,
                text,
                threadId,
                tool: false,
                userId: ownerId,
            }),
    );

/** A host thread whose agent is open and idle, with two turns of history. */
const hostThread = async (device: Device): Promise<string> => {
    const result = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...CLAUDE, kind: "session_open" }], sessionId: "host-s1" }),
    );
    const threadId = result.threadId as string;

    // Linked as a chat's rows are, with the thread's leaf on the last, so a divider follows it and the path reaches the first prompt.
    let parent: string | undefined;

    for (let order = 0; order < 2; order += 1) {
        parent = (await addTurn(threadId, order, "user", `question ${String(order)}`, parent)) as string;
        parent = (await addTurn(threadId, order, "assistant", `answer ${String(order)}`, parent)) as string;
    }

    await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { activeLeafMessageId: parent as never }));

    return threadId;
};

const sessionsOf = async (threadId: string): Promise<Row[]> => (await rows("acpSessions", { threadId })).toSorted((a, b) => a._creationTime - b._creationTime);

const newest = async (threadId: string): Promise<Row> => (await sessionsOf(threadId)).at(-1) as Row;

const startCalls = async (): Promise<Row[]> => (await rows("deviceCalls", { toolName: "acp_start" })).toSorted((a, b) => a._creationTime - b._creationTime);

const acpSends = async (): Promise<Row[]> => (await rows("deviceCalls", { toolName: "acp_send" })).toSorted((a, b) => a._creationTime - b._creationTime);

const sendOutcome = async (threadId: string, text = "carry on", requestId = crypto.randomUUID(), extra: Row = {}) =>
    (await run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId, text, threadId, userId: ownerId, ...extra })))
        .outcome as string;

const readSession = async (threadId: string) => (await as(ownerId).query(functions.getHostSession as never, { threadId } as never)) as Row | null;

const post = async (device: Device, hostSessionId: string, events: Row[], extra: Row = {}) =>
    await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, sessionId: hostSessionId, ...extra }));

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
                await remote.startHostSessionFor(ctx, ownerId, { agentKey: "claude", clientId: "tap-1", deviceId: device.deviceId as never, folderId: "f1" }),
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

    it("sends nothing by itself: the session opens, and no prompt is queued until the person writes one", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");

        expect(await acpSends()).toHaveLength(0);
        expect(await startCalls()).toHaveLength(0);
    });

    it("keeps the taint of the stopped session on the new one and on every prompt", async () => {
        const device = await pairedDevice();
        const threadId = await openThread(device, { taintedBy: ["device"] });

        await closeWith(device, threadId, "app_stopped");
        expect(await sendOutcome(threadId)).toBe("sent");

        const fresh = await newest(threadId);

        expect(fresh.taintedBy).toEqual(expect.arrayContaining(["device"]));
        expect(((await startCalls()).at(-1) as Row).taintedBy).toEqual(fresh.taintedBy);
        expect(((await acpSends()).at(-1) as Row).taintedBy).toEqual(fresh.taintedBy);
    });

    it("keeps the thread's worktree: the new start names the same id", async () => {
        const device = await pairedDevice();
        const threadId = await openThread(device, { worktreeBranch: "neore/0123abcd", worktreeId: "0123abcd", worktreeState: "active" });

        await closeWith(device, threadId, "app_stopped");
        expect(await sendOutcome(threadId)).toBe("sent");

        expect(await newest(threadId)).toMatchObject({ worktreeId: "0123abcd" });
        expect(JSON.parse(((await startCalls()).at(-1) as Row).input as string).worktree).toMatchObject({ id: "0123abcd" });
    });

    it("opens one session for two sends: the second finds the first's session", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");

        expect(await sendOutcome(threadId, "first")).toBe("sent");
        expect(await sendOutcome(threadId, "second")).toBe("turn_running");
        expect(await sessionsOf(threadId)).toHaveLength(2);
        expect(await startCalls()).toHaveLength(1);
    });

    it("keys the new session on the stopped one: a retry of the same send is not a second session", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");

        const requestId = crypto.randomUUID();

        expect(await sendOutcome(threadId, "carry on", requestId)).toBe("sent");
        expect(await sendOutcome(threadId, "carry on", requestId)).toBe("duplicate");
        expect(await sessionsOf(threadId)).toHaveLength(2);
        expect(await acpSends()).toHaveLength(1);
    });

    it("a chat with no message yet starts a plain new session", async () => {
        const device = await pairedDevice();
        const opened = await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...CLAUDE, kind: "session_open" }], sessionId: "host-empty" }),
        );
        const threadId = opened.threadId as string;

        await closeWith(device, threadId, "app_stopped");
        expect(await sendOutcome(threadId, "hello")).toBe("sent");
        expect(await sessionsOf(threadId)).toHaveLength(2);
        expect(await sendTexts()).toEqual(["hello"]);
    });

    it("refuses the send for a project the computer is kept out of, as a reopen does, and writes nothing", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await closeWith(device, threadId, "app_stopped");
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds: ["someone-else"] } as never));

        expect(await sendOutcome(threadId)).toBe("session_ended");
        expect(await sessionsOf(threadId)).toHaveLength(1);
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

        expect(agentSwitchOf(divider as never)).toMatchObject({ catchUp: NOTICES.app_stopped, mode: "native" });
        // The same message sent again while the session opens is still held, not a second session.
        expect(await sendOutcome(threadId, "carry on")).toBe("session_starting");
        expect(await sessionsOf(threadId)).toHaveLength(2);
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
            "Note from the app: the app on this computer was closed or restarted, so your session was started again. A turn that was running was cut off, and any background work you had started was stopped with it. Check what still runs before you rely on it.",
        );
        expect(NOTICES.stop_unanswered).toBe(
            "Note from the app: you did not answer a request to stop in time, so your session was ended and started again. Any background work you had started was stopped with it. Check what still runs before you rely on it.",
        );
    });
});
