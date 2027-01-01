/**
 * Cloning a repository onto the computer a host thread runs on (`cloneRepository`, `getHostClone`): the owner's alone, for an open
 * session on this computer, an address the parser accepts, queued as a signed `acp_clone` with the session's folder id, one at a
 * time. The status read gives back only the caller's own clone of that thread, with a short fixed reason when it failed.
 */
import { lunoraTest } from "@lunora/testing";
import { MIN_DEVICE_PROTOCOL } from "../devices/lib/constants";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const { ACP_CLAIM_WINDOW_MS, MAX_OPEN_ACP_CALLS_PER_DEVICE } = await import("../devices/lib/constants");
const { applyHostEvents } = await import("./ingest");
const calls = await import("./calls");
const remote = await import("./remote");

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

const insertUser = async () =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

interface Device {
    deviceId: string;
    secret: string;
}

const pairedDevice = async (userId: string): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as Device;
    const payload = JSON.stringify({ acpOffers: [OFFER], deviceId, issuedAt: Date.now() + 1, kind: "manifest", tools: [], v: 1 });

    await as(userId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return { deviceId, secret };
};

const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page as Row[];
    });

const REPO = "https://github.com/anolilab/neore";
const NOT_FOUND = /not found/u;

const clone = async (threadId: string, repo = REPO, userId = ownerId) =>
    await as(userId).mutation(remote.cloneRepository as never, { repo, threadId } as never);

const cloneStatus = async (threadId: string, callId: string, userId = ownerId) =>
    await as(userId).query(remote.getHostClone as never, { callId, threadId } as never);

const readySession = async () => {
    const device = await pairedDevice(ownerId);
    const opened = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...OFFER, kind: "session_open" }], sessionId: "host-s1" }),
    );

    return { device, threadId: opened.threadId as string };
};

const cancelClone = async (threadId: string, callId: string, userId = ownerId) =>
    await as(userId).mutation(remote.cancelHostClone as never, { callId, threadId } as never);

const cancelCalls = async () => await rows("deviceCalls", { toolName: "acp_cancel" });

const cloneCalls = async () => await rows("deviceCalls", { toolName: "acp_clone" });

/** The computer's answer to a clone call: claims it, then reports `fields` over the call's signed result. */
const answer = async (device: Device, callId: string, fields: Record<string, unknown>) => {
    await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never);

    const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", v: 1, ...fields });

    await as(ownerId).mutation(
        devices.completeDeviceCall as never,
        { callId, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
    );
};

/** Starts a clone and answers it as failed with `error`; returns what the status read shows. */
const failedWith = async (error: string) => {
    const { device, threadId } = await readySession();
    const { callId } = (await clone(threadId)) as { callId: string };

    await answer(device, callId, { error, status: "failed" });

    return await cloneStatus(threadId, callId);
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("cloneRepository", () => {
    it("queues a signed acp_clone with the session's folder id and the parsed address, and names the new folder", async () => {
        const { device, threadId } = await readySession();
        const result = (await clone(threadId, "https://github.com/anolilab/neore/")) as Row;

        expect(result).toMatchObject({ directory: "neore", sent: true });

        const [call] = await cloneCalls();
        const envelope = JSON.parse(call?.envelope as string) as Row;

        expect(call?._id).toBe(result.callId);
        expect(call?.threadId).toBe(threadId);
        expect(envelope).toMatchObject({ deviceId: device.deviceId, tool: "acp_clone" });
        expect(envelope.input).toEqual({ folderId: "f1", repo: "https://github.com/anolilab/neore.git" });
    });

    it("is the owner's alone: a stranger's thread id is not found, and nothing is queued", async () => {
        const { threadId } = await readySession();
        const stranger = await insertUser();

        await expect(clone(threadId, REPO, stranger)).rejects.toThrow(NOT_FOUND);
        expect(await cloneCalls()).toHaveLength(0);
    });

    it("refuses a locked chat, and queues nothing", async () => {
        const { threadId } = await readySession();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        await expect(clone(threadId)).rejects.toThrow("Unlock this chat");
        expect(await cloneCalls()).toHaveLength(0);
    });

    it("does not count a lapsed clone past its deadline, so a new one can be asked for", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "window-1", deviceId: device.deviceId } as never);
        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { deadline: Date.now() - 1, status: "pending" }));

        await expect(clone(threadId)).resolves.toHaveProperty("callId");
    });

    it("refuses a thread that is not a host thread", async () => {
        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Chat", userId: ownerId }));

        await expect(clone(threadId)).rejects.toThrow(NOT_FOUND);
    });

    it("refuses an ended session", async () => {
        const { threadId } = await readySession();
        const [session] = await rows("acpSessions", { threadId });

        await run(async (ctx) => await ctx.db.patch("acpSessions", session?._id as never, { status: "ended" }));
        await expect(clone(threadId)).resolves.toEqual({ reason: "ended", sent: false });
        expect(await cloneCalls()).toHaveLength(0);
    });

    it.each([
        // eslint-disable-next-line unicorn/prefer-https -- the refusal of a plain-http address is the case
        "http://github.com/a/b",
        "git@github.com:a/b.git",
        "https://example.com/a/b",
        "https://someone@github.com/a/b",
        "https://github.com/a/b?x=1",
        "",
        "x",
    ])("refuses the address %j before any call is made", async (repo) => {
        const { threadId } = await readySession();

        await expect(clone(threadId, repo)).resolves.toEqual({ reason: "invalid", sent: false });
        expect(await cloneCalls()).toHaveLength(0);
    });

    it("refuses an address over 300 bytes at the input", async () => {
        const { threadId } = await readySession();

        await expect(clone(threadId, `https://github.com/a/${"b".repeat(300)}`)).rejects.toThrow("An address is at most 300 bytes");
        expect(await cloneCalls()).toHaveLength(0);
    });

    it("reports an unpaired computer, a server, an outdated one and an offline one with a reason", async () => {
        const unpaired = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", unpaired.device.deviceId, { encryptedSecret: "" }));
        await expect(clone(unpaired.threadId)).resolves.toEqual({ reason: "unpaired", sent: false });

        const server = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", server.device.deviceId, { transport: "ssh" }));
        await expect(clone(server.threadId)).resolves.toEqual({ reason: "unpaired", sent: false });

        const outdated = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", outdated.device.deviceId, { hostProtocol: MIN_DEVICE_PROTOCOL - 1 }));
        await expect(clone(outdated.threadId)).resolves.toEqual({ reason: "outdated", sent: false });

        const offline = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", offline.device.deviceId, { lastSeenAt: 0 }));
        await expect(clone(offline.threadId)).resolves.toEqual({ reason: "offline", sent: false });
        expect(await cloneCalls()).toHaveLength(0);
    });

    it("refuses a second clone while the first is on its way, and takes one again once it ended", async () => {
        const { device, threadId } = await readySession();
        const first = (await clone(threadId)) as { callId: string };

        await expect(clone(threadId, "https://github.com/anolilab/other")).resolves.toEqual({ reason: "busy", sent: false });
        expect(await cloneCalls()).toHaveLength(1);

        await answer(device, first.callId, { status: "completed" });
        await expect(clone(threadId, "https://github.com/anolilab/other")).resolves.toMatchObject({ sent: true });
    });

    it("has a budget of its own: sends and answers filling theirs do not block it", async () => {
        const { device, threadId } = await readySession();

        for (let index = 0; index < MAX_OPEN_ACP_CALLS_PER_DEVICE; index += 1) {
            await run(
                async (ctx) =>
                    await ctx.db.insert("deviceCalls", {
                        createdAt: Date.now(),
                        deadline: Date.now() + 600_000,
                        deviceId: device.deviceId,
                        deviceName: "Laptop",
                        envelope: "",
                        input: "{}",
                        signature: "",
                        status: "pending",
                        taintedBy: [],
                        threadId,
                        toolName: "acp_send",
                        userId: ownerId,
                    }),
            );
        }

        await expect(clone(threadId)).resolves.toMatchObject({ sent: true });
    });
});

describe("a clone that runs longer than the claim lease", () => {
    const LEASE_PLUS = 31_000;

    const claimed = async (claimId: string) => {
        const { device, threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId, deviceId: device.deviceId } as never);
        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { claimedAt: Date.now() - LEASE_PLUS }));
        await run(async (ctx) => await ctx.runMutation(calls.checkAcpCall, { callId }));

        return { callId, device, threadId };
    };

    const complete = async (device: Device, callId: string, claimId: string) => {
        const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", status: "completed", v: 1 });

        return await as(ownerId).mutation(
            devices.completeDeviceCall as never,
            { callId, claimId, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
        );
    };

    it("goes back to the queue, yet still takes the answer of the window that claimed it", async () => {
        const { callId, device, threadId } = await claimed("window-1");
        const [queued] = await cloneCalls();

        expect(queued).toMatchObject({ status: "pending" });
        await expect(cloneStatus(threadId, callId)).resolves.toEqual({ state: "running" });
        await expect(complete(device, callId, "window-1")).resolves.toEqual({ accepted: true });
        await expect(cloneStatus(threadId, callId)).resolves.toEqual({ state: "done" });
    });

    it("refuses the first window's answer once another window has claimed it", async () => {
        const { callId, device, threadId } = await claimed("window-1");

        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "window-2", deviceId: device.deviceId } as never);

        await expect(complete(device, callId, "window-1")).resolves.toEqual({ accepted: false });
        await expect(complete(device, callId, "window-2")).resolves.toEqual({ accepted: true });
        await expect(cloneStatus(threadId, callId)).resolves.toEqual({ state: "done" });
    });

    it("blocks a second clone on the computer while the lapsed one is still waiting to be answered", async () => {
        const { callId, device } = await claimed("window-1");
        const other = await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...OFFER, kind: "session_open" }], sessionId: "host-s2" }),
        );

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { createdAt: Date.now() - 120_000 }));
        await expect(clone(other.threadId as string)).resolves.toMatchObject({ reason: "busy", sent: false });
    });

    it("does not take a late answer once its deadline has passed", async () => {
        const { callId, device } = await claimed("window-1");

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { deadline: Date.now() - 1 }));
        await expect(complete(device, callId, "window-1")).resolves.toEqual({ accepted: false });
    });

    it("ends at its deadline when nobody answers", async () => {
        const { callId } = await claimed("window-1");

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { deadline: Date.now() - 1 }));
        await run(async (ctx) => await ctx.runMutation(calls.checkAcpCall, { callId }));

        const [ended] = await cloneCalls();

        expect(ended).toMatchObject({ status: "expired" });
    });
});

describe("getHostClone", () => {
    it("reads running while the call is open and done once the computer completed it", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await expect(cloneStatus(threadId, callId)).resolves.toEqual({ state: "running" });
        await answer(device, callId, { status: "completed" });
        await expect(cloneStatus(threadId, callId)).resolves.toEqual({ state: "done" });
    });

    it("shows a fixed phrase for a refusal the computer signed, with or without the refusal prefix", async () => {
        await expect(failedWith("refused: not approved on this computer")).resolves.toEqual({
            reason: "Not approved on this computer.",
            state: "failed",
        });
        await expect(failedWith("a folder named neore already exists in the shared folder")).resolves.toEqual({
            reason: "A folder named neore already exists in the shared folder.",
            state: "failed",
        });
    });

    it("never shows git's own output or text it does not know", async () => {
        const git = (await failedWith("git could not clone the repository: fatal: unable to access /home/someone/secret")) as Row;
        const other = (await failedWith("ENOENT: /home/someone/.ssh/id_ed25519")) as Row;

        expect(git).toEqual({ reason: "Git could not clone that repository.", state: "failed" });
        expect(other).toEqual({ reason: "The computer could not clone that repository.", state: "failed" });
    });

    it.each([
        [
            "git needs to be signed in on this computer, or the repository does not exist",
            "Git needs to be signed in on this computer, or the repository does not exist.",
        ],
        ["the repository was not found, or this computer's git may not read it", "The repository was not found, or this computer's git may not read it."],
        ["this computer could not reach that host", "This computer could not reach that host."],
    ])("shows what git said as one of its fixed phrases: %s", async (signed, shown) => {
        await expect(failedWith(signed)).resolves.toEqual({ reason: shown, state: "failed" });
        await expect(failedWith(`refused: ${signed}`)).resolves.toEqual({ reason: shown, state: "failed" });
    });

    it("shows the phrase for a clone the app restarted in, which says the folder may be there", async () => {
        await expect(failedWith("refused: the app restarted before the clone finished, so the folder may or may not be there")).resolves.toEqual({
            reason: "The app restarted before the clone finished, so the folder may or may not be there.",
            state: "failed",
        });
    });

    it("shows the phrase for a clone git was cut off in", async () => {
        await expect(failedWith("git did not finish the clone in time")).resolves.toEqual({
            reason: "Git did not finish the clone in time.",
            state: "failed",
        });
    });

    it("shows the phrases for a clone that could not be moved into the shared folder", async () => {
        await expect(failedWith("the clone could not be moved into the shared folder")).resolves.toEqual({
            reason: "The clone could not be moved into the shared folder.",
            state: "failed",
        });
        await expect(failedWith("the app's data folder is inside a shared folder, so the clone cannot be made safely")).resolves.toEqual({
            reason: "The app's data folder is inside a shared folder, so the clone cannot be made safely.",
            state: "failed",
        });
        await expect(failedWith("the clone's staging folder could not be made on this computer")).resolves.toEqual({
            reason: "The clone's staging folder could not be made on this computer.",
            state: "failed",
        });
        await expect(failedWith("the shared folder changed while the clone ran")).resolves.toEqual({
            reason: "The shared folder changed while the clone ran.",
            state: "failed",
        });
    });

    it("reads a call nobody answered as failed with a generic phrase", async () => {
        const { threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { error: "host did not answer", status: "expired" }));
        await expect(cloneStatus(threadId, callId)).resolves.toEqual({ reason: "The computer did not answer.", state: "failed" });
    });

    it("reads another user's call, another thread's call, another kind of call and a made-up id as unknown", async () => {
        const mine = await readySession();
        const { callId } = (await clone(mine.threadId)) as { callId: string };
        const stranger = await insertUser();
        const other = await readySession();
        const sendId = await run(
            async (ctx) =>
                await ctx.db.insert("deviceCalls", {
                    createdAt: Date.now(),
                    deadline: Date.now() + 600_000,
                    deviceId: mine.device.deviceId,
                    deviceName: "Laptop",
                    envelope: "",
                    input: "{}",
                    signature: "",
                    status: "completed",
                    taintedBy: [],
                    threadId: mine.threadId,
                    toolName: "acp_send",
                    userId: ownerId,
                }),
        );

        await expect(cloneStatus(mine.threadId, callId, stranger)).resolves.toEqual({ state: "unknown" });
        await expect(cloneStatus(other.threadId, callId)).resolves.toEqual({ state: "unknown" });
        await expect(cloneStatus(mine.threadId, sendId as string)).resolves.toEqual({ state: "unknown" });
        await expect(cloneStatus(mine.threadId, "not-an-id")).resolves.toEqual({ state: "unknown" });
    });
});

describe("cancelHostClone", () => {
    it("queues a stop for the host session that names the clone's call id where a turn's id goes", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await expect(cancelClone(threadId, callId)).resolves.toEqual({ sent: true });

        const [call] = await cancelCalls();
        const envelope = JSON.parse(call?.envelope as string) as Row;

        expect(envelope).toMatchObject({ deviceId: device.deviceId, tool: "acp_cancel" });
        expect(envelope.input).toEqual({ sessionId: "host-s1", turnId: callId });
        expect(call?.threadId).toBe(threadId);
    });

    it("does not queue a second stop while the first is on its way", async () => {
        const { threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await cancelClone(threadId, callId);
        await expect(cancelClone(threadId, callId)).resolves.toEqual({ sent: true });
        expect(await cancelCalls()).toHaveLength(1);
    });

    it("queues nothing for a clone that has ended, and says so", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await answer(device, callId, { status: "completed" });

        await expect(cancelClone(threadId, callId)).resolves.toEqual({ reason: "done", sent: false });
        expect(await cancelCalls()).toHaveLength(0);
    });

    it("is the owner's alone: a stranger's thread is not found and a stranger's clone reads as done", async () => {
        const mine = await readySession();
        const { callId } = (await clone(mine.threadId)) as { callId: string };
        const stranger = await insertUser();

        await expect(cancelClone(mine.threadId, callId, stranger)).rejects.toThrow(NOT_FOUND);
        expect(await cancelCalls()).toHaveLength(0);
    });

    it("reads another user's clone call on the caller's own thread as done", async () => {
        const { threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };
        const stranger = await insertUser();

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { userId: stranger }));

        await expect(cancelClone(threadId, callId)).resolves.toEqual({ reason: "done", sent: false });
        expect(await cancelCalls()).toHaveLength(0);
    });

    it("signs no chat title into the stop, so a chat locked before it arrives cannot send its title to the computer", async () => {
        const { threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        // Locked after the clone began: the stop still goes, and without the title.
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1, title: "A private plan" }));
        await expect(cancelClone(threadId, callId)).resolves.toEqual({ sent: true });

        const [call] = await cancelCalls();

        expect(JSON.parse(call?.envelope as string).threadTitle).toBe("");
        expect(call?.envelope).not.toContain("A private plan");
    });

    it("counts an earlier stop whose lease lapsed as still on its way: it is claimed again", async () => {
        const { threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await cancelClone(threadId, callId);

        const [first] = await cancelCalls();

        await run(
            async (ctx) =>
                await ctx.db.patch("deviceCalls", first?._id as string, { claimedAt: Date.now() - 40_000, createdAt: Date.now() - ACP_CLAIM_WINDOW_MS - 1000 }),
        );
        await expect(cancelClone(threadId, callId)).resolves.toEqual({ sent: true });
        expect(await cancelCalls()).toHaveLength(1);
    });

    it("takes only a clone call: another chat's clone, a call of another kind and a made-up id read as done", async () => {
        const mine = await readySession();
        const other = await readySession();
        const { callId } = (await clone(other.threadId)) as { callId: string };
        const sendId = await run(
            async (ctx) =>
                await ctx.db.insert("deviceCalls", {
                    createdAt: Date.now(),
                    deadline: Date.now() + 600_000,
                    deviceId: mine.device.deviceId,
                    deviceName: "Laptop",
                    envelope: "",
                    input: "{}",
                    signature: "",
                    status: "claimed",
                    taintedBy: [],
                    threadId: mine.threadId,
                    toolName: "acp_send",
                    userId: ownerId,
                }),
        );

        await expect(cancelClone(mine.threadId, callId)).resolves.toEqual({ reason: "done", sent: false });
        await expect(cancelClone(mine.threadId, sendId as string)).resolves.toEqual({ reason: "done", sent: false });
        await expect(cancelClone(mine.threadId, "nonsense")).resolves.toEqual({ reason: "done", sent: false });
        expect(await cancelCalls()).toHaveLength(0);
    });

    it("names a session on the computer the clone is on, not the chat's newest session after a switch to another computer", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };
        const other = await pairedDevice(ownerId);

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId } });
            const { _creationTime, _id, ...first } = page[0] as Row;

            await ctx.db.insert("acpSessions", { ...first, createdAt: Date.now() + 1000, deviceId: other.deviceId, hostSessionId: "host-s2" });
        });

        await cancelClone(threadId, callId);

        const [call] = await cancelCalls();

        expect(JSON.parse(call?.envelope as string)).toMatchObject({ deviceId: device.deviceId, input: { sessionId: "host-s1", turnId: callId } });
    });

    it("sends nothing when the chat has no session on the computer the clone is on", async () => {
        const { threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };
        const other = await pairedDevice(ownerId);

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId } });

            await ctx.db.patch("acpSessions", (page[0] as Row)._id, { deviceId: other.deviceId });
        });

        await expect(cancelClone(threadId, callId)).resolves.toEqual({ reason: "unpaired", sent: false });
        expect(await cancelCalls()).toHaveLength(0);
    });

    it("queues nothing for a clone nobody claimed in time, which can no longer start", async () => {
        const { threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { createdAt: Date.now() - ACP_CLAIM_WINDOW_MS - 1000 }));

        await expect(cancelClone(threadId, callId)).resolves.toEqual({ reason: "done", sent: false });
        expect(await cancelCalls()).toHaveLength(0);
    });

    it("queues a new stop when the earlier one was never claimed in time, instead of counting it as on its way", async () => {
        const { threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await cancelClone(threadId, callId);

        const [first] = await cancelCalls();

        await run(async (ctx) => await ctx.db.patch("deviceCalls", first?._id as string, { createdAt: Date.now() - ACP_CLAIM_WINDOW_MS - 1000 }));
        await expect(cancelClone(threadId, callId)).resolves.toEqual({ sent: true });
        expect(await cancelCalls()).toHaveLength(2);
    });

    it("goes out even when the computer has not been heard from lately, as Stop does", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await clone(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { lastSeenAt: 1 }));

        await expect(cancelClone(threadId, callId)).resolves.toEqual({ sent: true });
        expect(await cancelCalls()).toHaveLength(1);
    });

    it("shows the cancelled phrase for a clone the computer stopped", async () => {
        await expect(failedWith("the clone was cancelled")).resolves.toEqual({ reason: "The clone was cancelled.", state: "failed" });
    });
});
