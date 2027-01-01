/**
 * A start that failed because the agent is signed out on the computer: the computer posts the code (`start_failed`), the session ends as one that
 * never opened and keeps the code, and only its owner reads it back, as a hint the web words itself. An older computer posts nothing, so the
 * session ends as before, with no hint.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_WORKTREE_PROTOCOL } from "../devices/lib/constants";
import { signedIn } from "../../test/signed-in";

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
const calls = await import("./calls");
const remote = await import("./remote");
const functions = await import("./functions");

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

const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page as Row[];
    });

const insertUser = async () =>
    (await run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

interface Device {
    deviceId: string;
    secret: string;
}

/** A paired computer that offers one folder and reports the worktree protocol. */
const pairedDevice = async (): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, ownerId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as Device;
    const payload = JSON.stringify({
        acpOffers: [OFFER],
        deviceId,
        issuedAt: Date.now() + 1,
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

/** The computer takes three open calls at a time: a test that starts many makes room between them. */
const clearCalls = async () =>
    await run(async (ctx) => {
        const { page } = await ctx.db.deviceCalls.findMany({});

        for (const call of page) {
            await ctx.db.delete("deviceCalls", call._id);
        }
    });

/** The computer's `session_open` for the session the backend queued. */
const open = async (device: Device, hostSessionId: string) =>
    await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, {
                deviceId: device.deviceId,
                events: [{ ...OFFER, kind: "session_open" }],
                sessionId: hostSessionId,
            }),
    );

const sessionsOf = async (threadId: string): Promise<Row[]> => await rows("acpSessions", { threadId });

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

const failure = async (device: Device, hostSessionId: string, extra: Row = {}, code = "agent_signed_out") =>
    await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, {
                deviceId: device.deviceId,
                events: [{ code, kind: "start_failed" }],
                sessionId: hostSessionId,
                ...extra,
            }),
    );

const startedSession = async (device: Device, clientId = "tap-1") => {
    const started = (await run(
        async (ctx) =>
            await remote.startHostSessionFor(ctx, ownerId, {
                agentKey: "claude",
                clientId,
                deviceId: device.deviceId as never,
                folderId: "f1",
                origin: undefined,
            }),
    )) as { threadId: string };
    const [session] = await sessionsOf(started.threadId);

    return { hostSessionId: session?.hostSessionId as string, threadId: started.threadId };
};

const readSession = async (userId: string, threadId: string) =>
    (await as(userId).query(functions.getHostSession as never, { threadId } as never)) as Row | null;

describe("an agent that is signed out on the computer", () => {
    it("ends the session that never opened and keeps the code, which the owner reads as a hint to sign in", async () => {
        const device = await pairedDevice();
        const { hostSessionId, threadId } = await startedSession(device);

        expect(await failure(device, hostSessionId)).toMatchObject({ ended: true, outcome: "applied" });

        const [row] = await sessionsOf(threadId);

        expect(row).toMatchObject({ startFailure: "agent_signed_out", status: "ended" });
        expect(await readSession(ownerId, threadId)).toMatchObject({ signedOut: "sign_in", status: "ended" });
    });

    it("keeps apart a project whose own agent settings nobody trusts on that computer: the owner reads that, and no hint to sign in", async () => {
        const device = await pairedDevice();
        const { hostSessionId, threadId } = await startedSession(device);

        expect(await failure(device, hostSessionId, {}, "project_untrusted")).toMatchObject({ ended: true, outcome: "applied" });

        const session = await readSession(ownerId, threadId);

        expect(session).toMatchObject({ projectUntrusted: true, status: "ended" });
        expect(session?.signedOut).toBeUndefined();
        // Another account reads nothing of it.
        expect(await readSession(await insertUser(), threadId)).toBeNull();
    });

    it("tells a locked chat's owner nothing more than that it is locked", async () => {
        const device = await pairedDevice();
        const { hostSessionId, threadId } = await startedSession(device);

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { lockedAt: Date.now() }));
        await failure(device, hostSessionId);

        expect(await readSession(ownerId, threadId)).toMatchObject({ signedOut: "locked" });
    });

    it("never reads as null to the owner of a started chat, so the composer's `not available` can only mean someone else's chat", async () => {
        const device = await pairedDevice();
        const { threadId } = await startedSession(device);

        // Before the computer has reported anything, the session is `starting` and readable by its owner; another account reads nothing.
        expect(await readSession(ownerId, threadId)).toMatchObject({ status: "starting" });
        expect(await readSession(await insertUser(), threadId)).toBeNull();
    });

    it("is not read by anyone but the owner: another account gets no session at all", async () => {
        const device = await pairedDevice();
        const { hostSessionId, threadId } = await startedSession(device);

        await failure(device, hostSessionId);

        expect(await readSession(await insertUser(), threadId)).toBeNull();
    });

    it("leaves a session that ended some other way without the hint (an older computer posts no code)", async () => {
        const device = await pairedDevice();
        const { hostSessionId, threadId } = await startedSession(device);

        await run(async (ctx) => await ctx.runMutation(applyHostEvents, { close: true, deviceId: device.deviceId, events: [], sessionId: hostSessionId }));

        const detail = await readSession(ownerId, threadId);

        expect(detail).toMatchObject({ status: "ended" });
        expect(detail?.signedOut).toBeUndefined();
    });

    it("still records the code for a session whose start grace ran out before the computer reported, also with a message held for it", async () => {
        const device = await pairedDevice();
        const { hostSessionId, threadId } = await startedSession(device);
        const [row] = await sessionsOf(threadId);

        // A message sent while the agent starts moves `lastEventAt` although the session stays `starting` (`touchSession`).
        await run(async (ctx) => await ctx.db.patch("acpSessions", row?._id as never, { lastEventAt: Date.now() }));
        await run(async (ctx) => await ctx.runMutation(calls.endUnopenedSession, { deviceId: device.deviceId as never, hostSessionId }));

        const [ended] = await sessionsOf(threadId);

        expect(ended).toMatchObject({ status: "ended" });

        expect(await failure(device, hostSessionId)).toMatchObject({ outcome: "applied" });
        expect(await readSession(ownerId, threadId)).toMatchObject({ signedOut: "sign_in" });
    });

    it("is answered as applied when repeated, and refused for a session that is open, another computer's or posted inside a turn", async () => {
        const device = await pairedDevice();
        const { hostSessionId } = await startedSession(device);

        await failure(device, hostSessionId);
        expect(await failure(device, hostSessionId)).toMatchObject({ outcome: "applied" });

        await clearCalls();

        const live = await startedSession(device, "tap-2");

        await open(device, live.hostSessionId);
        expect(await failure(device, live.hostSessionId)).toMatchObject({ outcome: "refused" });
        const [liveRow] = await sessionsOf(live.threadId);

        expect(liveRow?.startFailure).toBeUndefined();

        await clearCalls();

        const third = await startedSession(device, "tap-3");
        const other = await pairedDevice();

        expect(await failure(other, third.hostSessionId)).toMatchObject({ outcome: "refused" });
        expect(await failure(device, third.hostSessionId, { firstSeq: 0, threadId: third.threadId, turnId: "turn-1" })).toMatchObject({ outcome: "refused" });
        const [thirdRow] = await sessionsOf(third.threadId);

        expect(thirdRow?.startFailure).toBeUndefined();
    });
});
