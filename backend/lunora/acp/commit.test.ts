/**
 * Committing a host chat's files from the computer it runs on (`commitAndPush`, `getHostCommit`, `cancelHostCommit`): the owner's alone,
 * for an open session on this computer with no turn running, a message and paths the computer would accept, only to a computer that
 * reports protocol 5, queued as a signed `acp_commit` with the session's folder id, one at a time. The status read gives back only the
 * caller's own commit of that thread, with the branch, commit id and address as the computer signed them, or a short fixed reason.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_ASKING_START_PROTOCOL, MIN_COMMIT_PLAN_PROTOCOL, MIN_COMMIT_PROTOCOL } from "../devices/lib/constants";
import { signedIn } from "../../test/signed-in";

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

const linked = vi.hoisted(() => [] as unknown[]);

vi.mock("../source-control/pr-link-retry", () => {
    return {
        recordOpenedPullRequestWithRetry: async (_ctx: unknown, link: unknown) => {
            linked.push(link);
        },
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
const { ACP_CLAIM_WINDOW_MS } = await import("../devices/lib/constants");
const { applyHostEvents } = await import("./ingest");
const calls = await import("./calls");
const commit = await import("./commit");
const { encryptKey } = await import("../lib/encryption");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_commit", commit);
registerModule(registry, "source_control_host_connections_internal", await import("../source-control/host-connections-internal"));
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
const MESSAGE = "fix: a thing\n\nWhy.";
const PATHS = ["src/a.ts", "README.md"];
const DETAIL = `feature\t${"a".repeat(40)}\thttps://github.com/anolilab/neore.git`;
const NOT_FOUND = /not found/u;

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

const pairedDevice = async (userId: string, protocol: number | null = MIN_COMMIT_PROTOCOL): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as Device;
    const payload = JSON.stringify({
        acpOffers: [OFFER],
        deviceId,
        issuedAt: Date.now() + 1,
        kind: "manifest",
        ...(protocol !== null && { protocol }),
        tools: [],
        v: 1,
    });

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

const commitCalls = async () => await rows("deviceCalls", { toolName: "acp_commit" });

const TOO_LONG = /args\.message: .*length <= 4096/u;

const start = async (threadId: string, input: { message?: string; paths?: string[]; planToken?: string } = {}, userId = ownerId) =>
    await as(userId).mutation(commit.commitAndPush as never, { message: MESSAGE, paths: PATHS, ...input, threadId } as never);

const status = async (threadId: string, callId: string, userId = ownerId) =>
    await as(userId).query(commit.getHostCommit as never, { callId, threadId } as never);

const cancel = async (threadId: string, callId: string, userId = ownerId) =>
    await as(userId).mutation(commit.cancelHostCommit as never, { callId, threadId } as never);

const readySession = async (protocol: number | null = MIN_COMMIT_PROTOCOL) => {
    const device = await pairedDevice(ownerId, protocol);
    const opened = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...OFFER, kind: "session_open" }], sessionId: "host-s1" }),
    );

    return { device, threadId: opened.threadId as string };
};

/** The computer's answer to a commit call: claims it, then reports `fields` over the call's signed result. */
const answer = async (device: Device, callId: string, fields: Record<string, unknown>) => {
    await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never);

    const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", v: 1, ...fields });

    await as(ownerId).mutation(
        devices.completeDeviceCall as never,
        { callId, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
    );
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    vi.unstubAllGlobals();
    linked.length = 0;
    harness.close();
});

describe("commitAndPush", () => {
    it("queues a signed acp_commit with the session's folder id, the message and the paths, and nothing that picks a branch or a remote", async () => {
        const { device, threadId } = await readySession();
        const result = (await start(threadId, { message: `${MESSAGE}\n\n`, paths: [...PATHS, "README.md"] })) as Row;

        expect(result).toMatchObject({ sent: true });

        const [call] = await commitCalls();
        const envelope = JSON.parse(call?.envelope as string) as Row;

        expect(call?._id).toBe(result.callId);
        expect(call?.threadId).toBe(threadId);
        expect(envelope).toMatchObject({ deviceId: device.deviceId, tool: "acp_commit" });
        expect(envelope.input).toEqual({ folderId: "f1", message: MESSAGE, paths: PATHS });
    });

    it("is the owner's alone: a stranger's thread id is not found, and nothing is queued", async () => {
        const { threadId } = await readySession();
        const stranger = await insertUser();

        await expect(start(threadId, {}, stranger)).rejects.toThrow(NOT_FOUND);
        expect(await commitCalls()).toHaveLength(0);
    });

    it("refuses a locked chat, a thread that is not a host thread and an ended session, and queues nothing", async () => {
        const locked = await readySession();

        await run(async (ctx) => await ctx.db.patch("threads", locked.threadId, { lockedAt: 1 }));
        await expect(start(locked.threadId)).rejects.toThrow("Unlock this chat");

        const plain = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Chat", userId: ownerId }));

        await expect(start(plain)).rejects.toThrow(NOT_FOUND);

        const ended = await readySession();
        const [session] = await rows("acpSessions", { threadId: ended.threadId });

        await run(async (ctx) => await ctx.db.patch("acpSessions", session?._id as never, { status: "ended" }));
        await expect(start(ended.threadId)).resolves.toEqual({ reason: "ended", sent: false });
        expect(await commitCalls()).toHaveLength(0);
    });

    it.each([
        ["a blank message", { message: "  \n" }],
        ["a control character in the message", { message: "a\u{7}b" }],
        ["a path that climbs out", { paths: ["../x"] }],
        ["an absolute path", { paths: ["/etc/passwd"] }],
        ["a path inside .git", { paths: [".git/config"] }],
        ["pathspec syntax", { paths: [":(top)x"] }],
        ["a path that starts with a dash", { paths: ["-rf"] }],
        ["a backslash", { paths: [String.raw`a\b`] }],
    ])("refuses %s before any call is made", async (_name, input) => {
        const { threadId } = await readySession();

        await expect(start(threadId, input)).resolves.toEqual({ reason: "invalid", sent: false });
        expect(await commitCalls()).toHaveLength(0);
    });

    it("refuses a session an admin is impersonating, and queues nothing", async () => {
        const { threadId } = await readySession();

        impersonation.by = "admin-1";

        try {
            await expect(start(threadId)).rejects.toThrow("A commit cannot be made while impersonating");
        } finally {
            impersonation.by = null;
        }

        expect(await commitCalls()).toHaveLength(0);
    });

    it("refuses to stop a commit from a session an admin is impersonating", async () => {
        const { threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        impersonation.by = "admin-1";

        try {
            await expect(cancel(threadId, callId)).rejects.toThrow("A commit cannot be stopped while impersonating");
        } finally {
            impersonation.by = null;
        }
    });

    it("asks again later while the agent has not opened yet, and queues nothing", async () => {
        const { threadId } = await readySession();

        await run(async (ctx) => {
            const session = await ctx.db.acpSessions.findFirst({ where: { threadId: threadId as never } });

            await ctx.db.patch("acpSessions", session?._id as never, { status: "starting" });
        });

        await expect(start(threadId)).resolves.toEqual({ reason: "busy", sent: false });
        expect(await commitCalls()).toHaveLength(0);
    });

    it("refuses no paths, too many paths and a message over the bound at the input", async () => {
        const { threadId } = await readySession();

        await expect(start(threadId, { paths: [] })).rejects.toThrow("Name 1 to 200 files");
        await expect(start(threadId, { paths: Array.from({ length: 201 }, (_, index) => `f${String(index)}.ts`) })).rejects.toThrow("Name 1 to 200 files");
        await expect(start(threadId, { message: "a".repeat(4097) })).rejects.toThrow(TOO_LONG);
        expect(await commitCalls()).toHaveLength(0);
    });

    it("refuses a request whose call would be too large", async () => {
        const { threadId } = await readySession();
        const long = (index: number) => `${"d".repeat(400)}/${String(index)}.ts`;

        await expect(start(threadId, { paths: Array.from({ length: 150 }, (_, index) => long(index)) })).resolves.toEqual({ reason: "invalid", sent: false });
    });

    it("waits for the agent's turn to end: it may be writing the files", async () => {
        const { device, threadId } = await readySession();
        const [session] = await rows("acpSessions", { threadId });

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ kind: "turn_start", text: "fix it" }],
                    firstSeq: 0,
                    sessionId: session?.hostSessionId as string,
                    threadId,
                    turnId: "turn-1",
                }),
        );

        await expect(start(threadId)).resolves.toEqual({ reason: "running", sent: false });
        expect(await commitCalls()).toHaveLength(0);
    });

    it("goes only to a computer that reports protocol 5: an older one, and one that reports none, are told to update", async () => {
        const older = await readySession(MIN_COMMIT_PROTOCOL - 1);

        await expect(start(older.threadId)).resolves.toEqual({ reason: "outdated", sent: false });

        const silent = await readySession(null);

        await expect(start(silent.threadId)).resolves.toEqual({ reason: "outdated", sent: false });
        expect(await commitCalls()).toHaveLength(0);
    });

    it("reports an unpaired computer, a server and an offline one with a reason", async () => {
        const unpaired = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", unpaired.device.deviceId, { encryptedSecret: "" }));
        await expect(start(unpaired.threadId)).resolves.toEqual({ reason: "unpaired", sent: false });

        const server = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", server.device.deviceId, { transport: "ssh" }));
        await expect(start(server.threadId)).resolves.toEqual({ reason: "unpaired", sent: false });

        const offline = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", offline.device.deviceId, { lastSeenAt: 0 }));
        await expect(start(offline.threadId)).resolves.toEqual({ reason: "offline", sent: false });
        expect(await commitCalls()).toHaveLength(0);
    });

    it("refuses a chat outside the projects its computer is limited to, and sends no call", async () => {
        const { device, threadId } = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { projectIds: ["other-project"] as never }));
        await expect(start(threadId)).rejects.toThrow("not allowed in this project");
        expect(await commitCalls()).toHaveLength(0);

        const open = await readySession();

        await expect(start(open.threadId)).resolves.toMatchObject({ sent: true });
    });

    it("refuses a second commit while the first is on its way, and takes one again once it ended", async () => {
        const { device, threadId } = await readySession();
        const first = (await start(threadId)) as { callId: string };

        await expect(start(threadId)).resolves.toEqual({ reason: "busy", sent: false });
        expect(await commitCalls()).toHaveLength(1);

        await answer(device, first.callId, { output: DETAIL, status: "completed" });
        await expect(start(threadId)).resolves.toMatchObject({ sent: true });
    });

    it("does not count a lapsed commit past its deadline, so a new one can be asked for", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "window-1", deviceId: device.deviceId } as never);
        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { deadline: Date.now() - 1, status: "pending" }));

        const second = await start(threadId);

        expect(second).toMatchObject({ sent: true });
        expect((second as { callId: string }).callId).not.toBe(callId);
        expect(await commitCalls()).toHaveLength(2);
    });

    it("does not count a commit nobody claimed within the claim window", async () => {
        const { threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { createdAt: Date.now() - ACP_CLAIM_WINDOW_MS - 1 }));
        const second = await start(threadId);

        expect(second).toMatchObject({ sent: true });
        expect((second as { callId: string }).callId).not.toBe(callId);
        expect(await commitCalls()).toHaveLength(2);
    });
});

describe("planCommit", () => {
    const TOKEN = "0123456789abcdef".repeat(2);
    const planOf = async (threadId: string, paths: string[] = PATHS) => await as(ownerId).mutation(commit.planCommit as never, { paths, threadId } as never);

    it("queues an acp_commit that only plans, and a commit of the plan names its token", async () => {
        const { threadId } = await readySession(MIN_COMMIT_PLAN_PROTOCOL);

        await expect(planOf(threadId)).resolves.toMatchObject({ sent: true });

        const [planned] = await commitCalls();

        expect(JSON.parse(planned?.input as string)).toStrictEqual({ folderId: "f1", paths: PATHS, plan: true });

        await run(async (ctx) => await ctx.db.patch("deviceCalls", planned?._id as never, { status: "completed" }));
        await expect(start(threadId, { planToken: TOKEN })).resolves.toMatchObject({ sent: true });

        const queued = await commitCalls();

        expect(queued.map((call) => JSON.parse((call.input as string) || "{}") as Row).find((input) => input.planToken !== undefined)).toStrictEqual({
            folderId: "f1",
            message: MESSAGE,
            paths: PATHS,
            planToken: TOKEN,
        });
    });

    it("sends neither a plan nor a commit of one to a computer that would ignore the token, one with the asking start included", async () => {
        const { threadId } = await readySession(MIN_ASKING_START_PROTOCOL);

        await expect(planOf(threadId)).resolves.toStrictEqual({ reason: "outdated", sent: false });
        await expect(start(threadId, { planToken: TOKEN })).resolves.toStrictEqual({ reason: "outdated", sent: false });
        expect(await commitCalls()).toHaveLength(0);
    });

    it("refuses a path named twice, a path the computer would refuse and a token it did not mint", async () => {
        const { threadId } = await readySession(MIN_COMMIT_PLAN_PROTOCOL);

        await expect(planOf(threadId, ["a.ts", "a.ts"])).resolves.toStrictEqual({ reason: "invalid", sent: false });
        await expect(planOf(threadId, ["../a.ts"])).resolves.toStrictEqual({ reason: "invalid", sent: false });
        await expect(start(threadId, { planToken: "not-a-token" })).resolves.toStrictEqual({ reason: "invalid", sent: false });
        expect(await commitCalls()).toHaveLength(0);
    });

    it("reads the longest answer as the computer signs it and the backend takes it in", async () => {
        const { device, threadId } = await readySession(MIN_COMMIT_PLAN_PROTOCOL);
        const paths = Array.from({ length: 200 }, (_, index) => `f${String(index)}`);
        const { callId } = (await planOf(threadId, paths)) as { callId: string };
        const states = paths.map((_, index) => (index === 199 ? "M" : "R199"));

        await answer(device, callId, { output: `plan\t${TOKEN}\t${states.join(",")}`, status: "completed" });

        await expect(as(ownerId).query(commit.getCommitPlan as never, { callId, threadId } as never)).resolves.toStrictEqual({
            state: "done",
            states,
            token: TOKEN,
        });
    });

    it("reads the token and a state for each path, and nothing of another's call or of an answer in another form", async () => {
        const { threadId } = await readySession(MIN_COMMIT_PLAN_PROTOCOL);
        const { callId } = (await planOf(threadId)) as { callId: string };
        const read = async (userId = ownerId) => await as(userId).query(commit.getCommitPlan as never, { callId, threadId } as never);
        const finish = async (output: string) => await run(async (ctx) => await ctx.db.patch("deviceCalls", callId as never, { output, status: "completed" }));

        await expect(read()).resolves.toStrictEqual({ state: "running" });
        await finish(`plan\t${TOKEN}\tM,R0`);
        await expect(read()).resolves.toStrictEqual({ state: "done", states: ["M", "R0"], token: TOKEN });
        await expect(read(await insertUser())).resolves.toStrictEqual({ state: "unknown" });
        // A plan's answer is not a commit: nothing reads it as one.
        await expect(as(ownerId).query(commit.getHostCommit as never, { callId, threadId } as never)).resolves.toMatchObject({ state: "failed" });

        for (const output of [DETAIL, `plan\t${TOKEN}\tM,R1`, `plan\t${TOKEN}\tM,/etc`, "plan\tshort\tM"]) {
            await finish(output);
            await expect(read()).resolves.toMatchObject({ state: "failed" });
        }
    });
});

describe("a queued commit at the claim", () => {
    const claim = async (device: Device, callId: string) =>
        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "window-1", deviceId: device.deviceId } as never);

    it("is not handed out once the chat was locked since it was queued, and says why", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        await expect(claim(device, callId)).resolves.toEqual({ claimed: false });
        await expect(status(threadId, callId)).resolves.toMatchObject({
            reason: "This chat was locked or removed before the computer took the commit.",
            state: "failed",
        });
    });

    it("is not handed out to a computer that fell below the commit protocol since it was queued", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_COMMIT_PROTOCOL - 1 }));

        await expect(claim(device, callId)).resolves.toEqual({ claimed: false });
        await expect(status(threadId, callId)).resolves.toMatchObject({ state: "failed" });
    });

    it.each([
        ["after its lease lapsed", true],
        ["to the window that asks again with its own claim", false],
    ])("never hands a commit of a plan, %s, to an app that would drop the token, and still takes the result", async (_name, hasLapsed) => {
        const { device, threadId } = await readySession(MIN_COMMIT_PLAN_PROTOCOL);
        const { callId } = (await start(threadId, { planToken: "0123456789abcdef".repeat(2) })) as { callId: string };

        await expect(claim(device, callId)).resolves.toEqual({ claimed: true });

        if (hasLapsed) {
            await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { status: "pending" }));
        }

        // The computer now reports an older app (the asking start, no commit plan): it reads the commit and drops `planToken`.
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_ASKING_START_PROTOCOL }));

        await expect(claim(device, callId)).resolves.toEqual({ claimed: false });
        await expect(status(threadId, callId)).resolves.toEqual({ state: "running" });

        // The commit the first hand-out began ends, and the window that claimed it gives the signed result.
        const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", output: DETAIL, status: "completed", v: 1 });

        await expect(
            as(ownerId).mutation(
                devices.completeDeviceCall as never,
                {
                    callId,
                    claimId: "window-1",
                    deviceId: device.deviceId,
                    payload,
                    signature: await signDevicePayload(device.secret, "result", payload),
                } as never,
            ),
        ).resolves.toEqual({ accepted: true });
        await expect(status(threadId, callId)).resolves.toMatchObject({ branch: "feature", state: "done" });
    });

    it("is not handed out the first time to an app with the asking start and no commit plan, and says why", async () => {
        const { device, threadId } = await readySession(MIN_COMMIT_PLAN_PROTOCOL);
        const { callId } = (await start(threadId, { planToken: "0123456789abcdef".repeat(2) })) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_ASKING_START_PROTOCOL }));

        await expect(claim(device, callId)).resolves.toEqual({ claimed: false });
        await expect(status(threadId, callId)).resolves.toMatchObject({
            reason: "The app on that computer is out of date; update it, then try again.",
            state: "failed",
        });
    });

    it("is handed out again after its lease lapsed even if the chat was locked meanwhile, and keeps the result the computer signs", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await claim(device, callId);
        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { status: "pending" }));
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        await expect(
            as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "window-2", deviceId: device.deviceId } as never),
        ).resolves.toEqual({
            claimed: true,
        });
    });

    it("tells the window that asks again with its own claim that it still holds it, even once the chat was locked", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await claim(device, callId);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        await expect(claim(device, callId)).resolves.toEqual({ claimed: true });
    });

    it("is not handed out while the chat is being erased", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { deletingAt: 2 }));

        await expect(claim(device, callId)).resolves.toEqual({ claimed: false });
    });

    it("is handed out when nothing changed", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await expect(claim(device, callId)).resolves.toEqual({ claimed: true });
    });
});

describe("getHostCommit", () => {
    it("shows nothing of the branch and the repository once the chat is being erased", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await answer(device, callId, { output: DETAIL, status: "completed" });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { deletingAt: 2 }));

        await expect(status(threadId, callId)).resolves.toEqual({ state: "unknown" });
    });

    it("shows nothing of the branch and the repository once the chat is locked", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await answer(device, callId, { output: DETAIL, status: "completed" });
        await expect(status(threadId, callId)).resolves.toMatchObject({ state: "done" });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        await expect(status(threadId, callId)).resolves.toEqual({ state: "unknown" });
    });

    it("reads running, then the branch, commit id and address the computer signed", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await expect(status(threadId, callId)).resolves.toEqual({ state: "running" });
        await answer(device, callId, { output: DETAIL, status: "completed" });
        await expect(status(threadId, callId)).resolves.toEqual({
            branch: "feature",
            canOpenPullRequest: true,
            repository: "https://github.com/anolilab/neore.git",
            sha: "a".repeat(40),
            state: "done",
        });
    });

    it("names the server to connect before a pull request can be opened there, until its owner has connected it", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };
        const connect = async (userId: string) =>
            await run(
                async (ctx) =>
                    await ctx.db.insert("sourceControlConnections", {
                        basePath: "",
                        createdAt: 1,
                        encryptedToken: "x",
                        expiresAt: null,
                        kind: "gitlab",
                        login: "ada",
                        origin: "https://gitlab.com",
                        updatedAt: 1,
                        userId,
                    }),
            );

        await answer(device, callId, { output: `feature\t${"b".repeat(40)}\thttps://gitlab.com/group/app.git`, status: "completed" });
        await connect("somebody-else");
        await expect(status(threadId, callId)).resolves.toMatchObject({ branch: "feature", canOpenPullRequest: false, connectHost: "gitlab.com" });

        await connect(ownerId);

        const ready = await status(threadId, callId);

        expect(ready).toMatchObject({ canOpenPullRequest: true, state: "done" });
        expect(ready).not.toHaveProperty("connectHost");
    });

    it("says a pull request cannot be opened from here for a host nobody can connect, and still gives the branch", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await answer(device, callId, { output: `feature\t${"b".repeat(40)}\thttps://codeberg.org/group/app.git`, status: "completed" });

        const made = await status(threadId, callId);

        expect(made).toMatchObject({ branch: "feature", canOpenPullRequest: false, state: "done" });
        expect(made).not.toHaveProperty("connectHost");
    });

    it.each([
        ["not three parts", "feature\tabc"],
        ["a short commit id", `feature\tabc123\thttps://github.com/a/b.git`],
        ["a branch that starts with a dash", `-x\t${"a".repeat(40)}\thttps://github.com/a/b.git`],
        ["a branch with two dots", `a..b\t${"a".repeat(40)}\thttps://github.com/a/b.git`],
        ["an address on another host", `feature\t${"a".repeat(40)}\thttps://example.com/a/b.git`],
        ["an address with a credential", `feature\t${"a".repeat(40)}\thttps://user@github.com/a/b.git`],
        ["nothing", ""],
    ])("does not trust a signed answer that is %s", async (_name, output) => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await answer(device, callId, { output, status: "completed" });
        await expect(status(threadId, callId)).resolves.toEqual({
            outcome: "unknown",
            reason: "The computer's answer was not one this app can read.",
            state: "failed",
        });
    });

    it("shows a phrase from the fixed list when the computer refused, and a generic one for anything else", async () => {
        const known = await readySession();
        const { callId: knownId } = (await start(known.threadId)) as { callId: string };

        await answer(known.device, knownId, { error: "refused: this is the default branch; start a branch for this work first", status: "failed" });
        await expect(status(known.threadId, knownId)).resolves.toEqual({
            outcome: "not_made",
            reason: "This is the default branch; start a branch for this work first.",
            state: "failed",
        });

        const other = await readySession();
        const { callId: otherId } = (await start(other.threadId)) as { callId: string };

        await answer(other.device, otherId, { error: "fatal: could not read /home/me/secret-project/.git", status: "failed" });
        await expect(status(other.threadId, otherId)).resolves.toEqual({
            outcome: "unknown",
            reason: "The computer could not commit and push.",
            state: "failed",
        });
    });

    it("says the computer did not answer when the call expired", async () => {
        const { threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { status: "expired" }));
        await expect(status(threadId, callId)).resolves.toEqual({ outcome: "unknown", reason: "The computer did not answer.", state: "failed" });
    });

    it("reads only the caller's own commit of that thread", async () => {
        const { threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };
        const stranger = await insertUser();
        const other = await readySession();

        await expect(status(threadId, callId, stranger)).resolves.toEqual({ state: "unknown" });
        await expect(status(other.threadId, callId)).resolves.toEqual({ state: "unknown" });
        await expect(status(threadId, "not-an-id")).resolves.toEqual({ state: "unknown" });
    });
});

describe("a commit that runs longer than the claim lease", () => {
    it("goes back to the queue, yet still takes the answer of the window that claimed it", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "window-1", deviceId: device.deviceId } as never);
        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { claimedAt: Date.now() - 31_000 }));
        await run(async (ctx) => await ctx.runMutation(calls.checkAcpCall, { callId }));

        const [queued] = await commitCalls();

        expect(queued).toMatchObject({ status: "pending" });

        const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", output: DETAIL, status: "completed", v: 1 });

        await expect(
            as(ownerId).mutation(
                devices.completeDeviceCall as never,
                {
                    callId,
                    claimId: "window-1",
                    deviceId: device.deviceId,
                    payload,
                    signature: await signDevicePayload(device.secret, "result", payload),
                } as never,
            ),
        ).resolves.toEqual({ accepted: true });
        await expect(status(threadId, callId)).resolves.toMatchObject({ state: "done" });
    });
});

describe("cancelHostCommit", () => {
    const cancelCalls = async () => await rows("deviceCalls", { toolName: "acp_cancel" });

    it("ends a commit the computer has not taken yet, so no stop is queued and it cannot be taken afterwards", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await expect(cancel(threadId, callId)).resolves.toEqual({ sent: true });
        await expect(status(threadId, callId)).resolves.toMatchObject({ reason: "The commit was cancelled.", state: "failed" });
        expect(await cancelCalls()).toHaveLength(0);
        await expect(
            as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "window-1", deviceId: device.deviceId } as never),
        ).resolves.toEqual({ claimed: false });
    });

    it("queues a stop naming the commit by its call id once the computer has taken it, and a second press queues none", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "window-1", deviceId: device.deviceId } as never);
        await expect(cancel(threadId, callId)).resolves.toEqual({ sent: true });
        await expect(cancel(threadId, callId)).resolves.toEqual({ sent: true });

        const stops = await cancelCalls();

        expect(stops).toHaveLength(1);
        expect(JSON.parse(stops[0]?.input as string)).toMatchObject({ turnId: callId });
    });

    it("reads as done for a commit that ended, another user's, another thread's and an unknown id", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await answer(device, callId, { output: DETAIL, status: "completed" });
        await expect(cancel(threadId, callId)).resolves.toEqual({ reason: "done", sent: false });
        await expect(cancel(threadId, "not-an-id")).resolves.toEqual({ reason: "done", sent: false });
        expect(await cancelCalls()).toHaveLength(0);
    });

    it("is the owner's alone", async () => {
        const { threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };
        const stranger = await insertUser();

        await expect(cancel(threadId, callId, stranger)).rejects.toThrow(NOT_FOUND);
        expect(await cancelCalls()).toHaveLength(0);
    });
});

describe("readCommitForPullRequest", () => {
    const read = async (threadId: string, callId: string, userId = ownerId) =>
        await run(async (ctx) => await ctx.runQuery(commit.readCommitForPullRequest, { callId, threadId, userId }));

    it("gives the branch and address of the caller's own completed commit, and nothing for anything else", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await expect(read(threadId, callId)).resolves.toBeNull();
        await answer(device, callId, { output: DETAIL, status: "completed" });
        await expect(read(threadId, callId)).resolves.toEqual({ branch: "feature", repository: "https://github.com/anolilab/neore.git" });
        await expect(read(threadId, callId, await insertUser())).resolves.toBeNull();
        await expect(read(threadId, "not-an-id")).resolves.toBeNull();
    });

    it("names the branch the chat's project sets for that repository, which the pull request goes into", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await answer(device, callId, { output: DETAIL, status: "completed" });
        await run(async (ctx) => {
            const projectId = await ctx.db.insert("projects", { createdAt: 0, title: "Neore", userId: ownerId });

            await ctx.db.insert("projectRepositories", { createdAt: 0, defaultBranch: "trunk", projectId, url: "https://github.com/anolilab/other" });
            await ctx.db.insert("projectRepositories", { createdAt: 0, defaultBranch: "develop", projectId, url: "https://github.com/Anolilab/neore" });
            await ctx.db.patch("threads", threadId, { projectId });
        });

        await expect(read(threadId, callId)).resolves.toMatchObject({ baseBranch: "develop", branch: "feature" });
    });

    it("gives nothing once the chat is locked or deleted", async () => {
        const locked = await readySession();
        const { callId } = (await start(locked.threadId)) as { callId: string };

        await answer(locked.device, callId, { output: DETAIL, status: "completed" });
        await expect(read(locked.threadId, callId)).resolves.toMatchObject({ branch: "feature" });

        await run(async (ctx) => await ctx.db.patch("threads", locked.threadId, { lockedAt: 1 }));
        await expect(read(locked.threadId, callId)).resolves.toBeNull();

        const gone = await readySession();
        const { callId: goneCall } = (await start(gone.threadId)) as { callId: string };

        await answer(gone.device, goneCall, { output: DETAIL, status: "completed" });
        await run(async (ctx) => await ctx.db.patch("threads", gone.threadId, { deleted: true }));
        await expect(read(gone.threadId, goneCall)).resolves.toBeNull();
    });

    it("gives nothing for a commit on a host nobody can connect", async () => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await answer(device, callId, { output: `feature\t${"b".repeat(40)}\thttps://codeberg.org/group/app.git`, status: "completed" });
        await expect(read(threadId, callId)).resolves.toBeNull();
    });
});

describe("openCommitPullRequest", () => {
    const pushedTo = async (repo: string) => {
        const { device, threadId } = await readySession();
        const { callId } = (await start(threadId)) as { callId: string };

        await answer(device, callId, { output: `feature\t${"b".repeat(40)}\t${repo}`, status: "completed" });

        return {
            open: async () => await as(ownerId).action(commit.openCommitPullRequest as never, { body: "Why.", callId, threadId, title: "Fix it" } as never),
            threadId,
        };
    };

    it("opens a merge request on the server the branch was pushed to, with the person's own token for it, and links it to the chat", async () => {
        const encryptedToken = await encryptKey("own-token", "source-control-tokens");

        await run(
            async (ctx) =>
                await ctx.db.insert("sourceControlConnections", {
                    basePath: "",
                    createdAt: 1,
                    encryptedToken,
                    expiresAt: null,
                    kind: "gitlab",
                    login: "ada",
                    origin: "https://gitlab.com",
                    updatedAt: 1,
                    userId: ownerId,
                }),
        );

        const asked: { authorization: string | null; method: string; url: string }[] = [];

        vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : input);
            const method = init?.method ?? "GET";

            asked.push({ authorization: new Headers(init?.headers).get("authorization"), method, url: `${url.origin}${url.pathname}` });

            if (url.pathname.endsWith("/merge_requests")) {
                return Response.json(method === "POST" ? { iid: 4, web_url: "https://gitlab.com/group/app/-/merge_requests/4" } : []);
            }

            return Response.json({ default_branch: "trunk" });
        });

        const { open, threadId } = await pushedTo("https://gitlab.com/group/app.git");

        await expect(open()).resolves.toEqual({ url: "https://gitlab.com/group/app/-/merge_requests/4" });
        expect(asked.at(-1)).toMatchObject({ method: "POST", url: "https://gitlab.com/api/v4/projects/group%2Fapp/merge_requests" });
        expect(asked.every(({ authorization, url }) => authorization === "Bearer own-token" && url.startsWith("https://gitlab.com/"))).toBe(true);
        expect(linked).toEqual([{ prUrl: "https://gitlab.com/group/app/-/merge_requests/4", threadId, userId: ownerId }]);
    });

    it("names the server to connect, and asks no host anything", async () => {
        const fetched = vi.fn();

        vi.stubGlobal("fetch", fetched);

        const { open } = await pushedTo("https://gitlab.com/group/app.git");

        await expect(open()).resolves.toEqual({
            error: "Connect gitlab.com in Settings to open the pull request. The branch is pushed.",
            host: "gitlab.com",
            problem: "not_connected",
        });
        expect(fetched).not.toHaveBeenCalled();
    });
});
