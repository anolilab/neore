/**
 * A host thread that runs in its own git worktree: a start that asks for one is signed with the thread's worktree id for a computer that
 * knows the key, and refused (nothing written, nothing queued) for any other; every later session of the thread asks again; the computer
 * reports the branch it made, or that it made none; and a commit from such a thread names the worktree, for a computer that reads it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_COMMIT_PROTOCOL, MIN_WORKTREE_COMMIT_PROTOCOL, MIN_WORKTREE_PROTOCOL } from "../devices/lib/constants";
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
const { recordWorktreesGone, worktreeGoneAt } = await import("./lib/worktree-gone");
const { START_GRACE_MS, WORKTREE_SETUP_MS } = await import("./lib/constants");
const commit = await import("./commit");
const remote = await import("./remote");
const { openHostSession } = await import("./lib/start-session");
const { isWorktreeBranch, WORKTREE_NOT_USED_REASON, WORKTREE_OTHER_REASON, WORKTREE_REASONS, WORKTREE_UNAVAILABLE_NOTICE, worktreeIdOf, worktreeStartFor } =
    await import("./lib/worktree");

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
const OTHER_OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f2", folderLabel: "docs" };
const EIGHT_HEX = /^[0-9a-f]{8}$/u;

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

/** A paired computer that offers two folders and reports `protocol` (none when null); `extra` patches the device row afterwards. */
const pairedDevice = async (protocol: number | null = MIN_WORKTREE_PROTOCOL, extra: Row = {}): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, ownerId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as Device;
    const payload = JSON.stringify({
        acpOffers: [OFFER, OTHER_OFFER],
        deviceId,
        issuedAt: Date.now() + 1,
        kind: "manifest",
        ...(protocol !== null && { protocol }),
        tools: [],
        v: 1,
    });

    await as(ownerId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    if (Object.keys(extra).length > 0) {
        await run(async (ctx) => await ctx.db.patch("devices", deviceId as never, extra));
    }

    return { deviceId, secret };
};

/** A start made as the project would make it (a test hook until the option exists), or as a plain client does when `worktree` is false. */
const startFor = async (device: Device, options: { clientId?: string; folderId?: string; worktree?: boolean } = {}) =>
    await run(
        async (ctx) =>
            await remote.startHostSessionFor(ctx, ownerId, {
                agentKey: "claude",
                clientId: options.clientId ?? "tap-1",
                deviceId: device.deviceId as never,
                folderId: options.folderId ?? "f1",
                origin: undefined,
                ...(options.worktree !== false && { worktree: true }),
            }),
    );

/** The computer takes three open calls at a time: a test that starts many makes room between them. */
const clearCalls = async () =>
    await run(async (ctx) => {
        const { page } = await ctx.db.deviceCalls.findMany({});

        for (const call of page) {
            await ctx.db.delete("deviceCalls", call._id);
        }
    });

const startCalls = async (): Promise<Row[]> => await rows("deviceCalls", { toolName: "acp_start" });
const startCallOf = async (sessionId: string): Promise<Row | undefined> => {
    const found = await startCalls();

    return found.find((call) => inputOf(call).sessionId === sessionId);
};

const inputOf = (call: Row | undefined): Row => (JSON.parse(call?.envelope as string) as { input: Row }).input;

/** The computer's `session_open` for the session the backend queued. */
const open = async (device: Device, hostSessionId: string, extra: Row = {}) =>
    await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, {
                deviceId: device.deviceId,
                events: [{ ...OFFER, kind: "session_open", ...extra }],
                sessionId: hostSessionId,
            }),
    );

const sessionsOf = async (threadId: string): Promise<Row[]> => await rows("acpSessions", { threadId });

/** Makes a started thread's session open on the computer with a worktree on `branch`. */
let clicks = 0;

const openedWorktreeThread = async (device: Device, branch = "neore/0a1b2c3d") => {
    clicks += 1;

    const started = (await startFor(device, { clientId: `opened-${String(clicks)}` })) as { threadId: string };
    const [session] = await sessionsOf(started.threadId);

    await open(device, session?.hostSessionId as string, { worktree: { branch } });

    return { hostSessionId: session?.hostSessionId as string, threadId: started.threadId };
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("a start that asks for a worktree", () => {
    it("is signed with the thread's own worktree id for a computer that knows the key, and the row carries the same id", async () => {
        const device = await pairedDevice();
        const started = (await startFor(device)) as { started: boolean; threadId: string };
        const [session] = await sessionsOf(started.threadId);
        const [call] = await startCalls();
        const { worktree } = inputOf(call);

        expect(started.started).toBe(true);
        expect(worktree).toEqual({ id: await worktreeIdOf(started.threadId as never) });
        expect(worktree.id).toMatch(EIGHT_HEX);
        expect(session).toMatchObject({ status: "starting", worktreeId: worktree.id });
        expect(session?.worktreeState).toBeUndefined();
        // No path or branch is made here: the computer makes both.
        expect(call?.envelope).not.toContain("/");
    });

    it.each([
        ["an older computer (the protocol before the key)", () => pairedDevice(MIN_WORKTREE_PROTOCOL - 1)],
        ["a computer that reports no protocol", () => pairedDevice(null)],
        ["a server over SSH", () => pairedDevice(MIN_WORKTREE_PROTOCOL, { transport: "ssh" })],
        ["a machine paired by code", () => pairedDevice(MIN_WORKTREE_PROTOCOL, { transport: "headless" })],
    ])("is refused for %s, and nothing starts: no thread, no session, no call", async (_name, make) => {
        const device = await make();

        await expect(startFor(device)).rejects.toThrow(WORKTREE_UNAVAILABLE_NOTICE);
        expect(await rows("threads")).toHaveLength(0);
        expect(await rows("acpSessions")).toHaveLength(0);
        expect(await startCalls()).toHaveLength(0);
    });

    it("is never started without the key: no way through the refusal leaves a start in the shared folder", async () => {
        const device = await pairedDevice(MIN_WORKTREE_PROTOCOL - 1);

        await expect(startFor(device)).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "That computer cannot run this thread in its own worktree. Update the Neore app on it, or start the thread from a computer that can.",
        });

        // The same start with no worktree asked for goes out unchanged, with no key and no field on the row.
        const plain = (await startFor(device, { clientId: "tap-2", worktree: false })) as { threadId: string };
        const [call] = await startCalls();
        const [session] = await sessionsOf(plain.threadId);

        expect(inputOf(call)).not.toHaveProperty("worktree");
        expect(session?.worktreeId).toBeUndefined();
    });

    it("cannot be asked for by a client: the public start ignores a `worktree` argument", async () => {
        const device = await pairedDevice();

        await as(ownerId).mutation(
            remote.startHostSession as never,
            {
                agentKey: "claude",
                clientId: "tap-9",
                deviceId: device.deviceId,
                folderId: "f1",
                worktree: true,
            } as never,
        );

        const [call] = await startCalls();
        const [session] = await rows("acpSessions");

        expect(inputOf(call)).not.toHaveProperty("worktree");
        expect(session?.worktreeId).toBeUndefined();
    });
});

describe("every later session of the thread", () => {
    it("asks for the same worktree, with the branch the thread already has when it runs on the same computer and folder", async () => {
        const device = await pairedDevice();
        const { threadId } = await openedWorktreeThread(device);
        const [first] = await sessionsOf(threadId);

        // An agent switch, a /clear and a reopen all open the thread's next session through this one function.
        await run(async (ctx) => await ctx.db.patch("acpSessions", first?._id as never, { status: "ended" }));
        await run(async (ctx) => {
            const live = await ctx.db.devices.findFirst({ where: { _id: device.deviceId } });

            return await openHostSession(ctx, { device: live, hostSessionId: "next", offer: OFFER, threadId, userId: ownerId } as never, Date.now());
        });

        const next = await startCallOf("next");
        const both = await sessionsOf(threadId);
        const [, second] = both.toSorted((a, b) => a._creationTime - b._creationTime);

        expect(inputOf(next).worktree).toEqual({ branch: "neore/0a1b2c3d", id: first?.worktreeId });
        expect(second).toMatchObject({ worktreeId: first?.worktreeId });
    });

    it("keeps the branch across a session that failed before it opened, which reports none", async () => {
        const device = await pairedDevice();
        const { threadId } = await openedWorktreeThread(device);
        const [first] = await sessionsOf(threadId);

        await run(async (ctx) => await ctx.db.patch("acpSessions", first?._id as never, { status: "ended" }));
        await clearCalls();
        await run(async (ctx) => {
            const live = await ctx.db.devices.findFirst({ where: { _id: device.deviceId } });

            return await openHostSession(ctx, { device: live, hostSessionId: "failed-start", offer: OFFER, threadId, userId: ownerId } as never, Date.now());
        });

        const both = await sessionsOf(threadId);
        const [, failed] = both.toSorted((a, b) => a._creationTime - b._creationTime);

        // That start never opened: its row has the id and no branch. The one after it still names the branch the first session made.
        expect(failed?.worktreeBranch).toBeUndefined();
        await run(async (ctx) => await ctx.db.patch("acpSessions", failed?._id as never, { status: "ended" }));
        await clearCalls();
        await run(async (ctx) => {
            const live = await ctx.db.devices.findFirst({ where: { _id: device.deviceId } });

            return await openHostSession(ctx, { device: live, hostSessionId: "after-failure", offer: OFFER, threadId, userId: ownerId } as never, Date.now());
        });

        const next = await startCallOf("after-failure");

        expect(inputOf(next).worktree).toEqual({ branch: "neore/0a1b2c3d", id: first?.worktreeId });
    });

    it("keeps asking for the worktree on another folder, without the branch that belongs to the first folder", async () => {
        const device = await pairedDevice();
        const { threadId } = await openedWorktreeThread(device);
        const [first] = await sessionsOf(threadId);

        await run(async (ctx) => {
            const live = await ctx.db.devices.findFirst({ where: { _id: device.deviceId } });

            return await openHostSession(ctx, { device: live, hostSessionId: "elsewhere", offer: OTHER_OFFER, threadId, userId: ownerId } as never, Date.now());
        });

        const next = await startCallOf("elsewhere");

        expect(inputOf(next).worktree).toEqual({ id: first?.worktreeId });
    });

    it("is refused on a computer that cannot make one, and the thread is left as it was: it never falls back to the shared folder", async () => {
        const device = await pairedDevice();
        const { threadId } = await openedWorktreeThread(device);
        const older = await pairedDevice(MIN_WORKTREE_PROTOCOL - 1);
        const { length: before } = await sessionsOf(threadId);
        const { length: callsBefore } = await startCalls();

        await expect(
            run(async (ctx) => {
                const live = await ctx.db.devices.findFirst({ where: { _id: older.deviceId } });

                return await openHostSession(ctx, { device: live, hostSessionId: "old", offer: OFFER, threadId, userId: ownerId } as never, Date.now());
            }),
        ).rejects.toThrow(WORKTREE_UNAVAILABLE_NOTICE);
        expect(await sessionsOf(threadId)).toHaveLength(before);
        expect(await startCalls()).toHaveLength(callsBefore);
    });

    it("keeps asking after the worktree failed, was removed or was kept: the id outlives every state", async () => {
        const device = await pairedDevice();
        const { threadId } = await openedWorktreeThread(device);
        const [first] = await sessionsOf(threadId);

        for (const [n, state] of (["failed", "removed", "kept"] as const).entries()) {
            await clearCalls();
            await run(async (ctx) => await ctx.db.patch("acpSessions", first?._id as never, { status: "ended", worktreeState: state }));
            await run(async (ctx) => {
                const live = await ctx.db.devices.findFirst({ where: { _id: device.deviceId } });

                return await openHostSession(
                    ctx,
                    { device: live, hostSessionId: `again-${String(n)}`, offer: OFFER, threadId, userId: ownerId } as never,
                    Date.now(),
                );
            });

            const next = await startCallOf(`again-${String(n)}`);

            expect(inputOf(next).worktree).toMatchObject({ id: first?.worktreeId });

            // The newest session is the one asked about next: end it, and leave the first's state as the case under test.
            const all = await sessionsOf(threadId);
            const [newest] = all.toSorted((a, b) => b._creationTime - a._creationTime);

            await run(async (ctx) => await ctx.db.delete("acpSessions", newest?._id as never));
        }
    });
});

describe("the base of a new worktree", () => {
    it("names the base branch of a new thread's worktree, with the thread's own id", async () => {
        const device = await pairedDevice();
        const live = await run(async (ctx) => await ctx.db.devices.findFirst({ where: { _id: device.deviceId } }));
        const thread = await run(
            async (ctx) =>
                await ctx.db.threads.insert({
                    createdBy: ownerId,
                    mode: "text",
                    model: "claude",
                    runner: "host",
                    status: "active",
                    tags: [],
                    title: "t",
                    updatedAt: 0,
                    userId: ownerId,
                }),
        );
        const planned = await run(
            async (ctx) => await worktreeStartFor(ctx, { ask: { baseBranch: "neore/0a1b2c3d" }, device: live, folderId: "f1", threadId: thread } as never),
        );

        expect(planned).toEqual({ baseBranch: "neore/0a1b2c3d", id: await worktreeIdOf(thread as never) });
    });
});

describe("what the computer reports when the session opens", () => {
    it("records the branch it made and marks the worktree active", async () => {
        const device = await pairedDevice();
        const { threadId } = await openedWorktreeThread(device, "neore/0a1b2c3d");
        const [session] = await sessionsOf(threadId);

        expect(session).toMatchObject({ status: "idle", worktreeBranch: "neore/0a1b2c3d", worktreeState: "active" });
        expect(session?.worktreeReason).toBeUndefined();
    });

    it.each([["-x"], ["a..b"], ["x".repeat(101)], ["has space"], ["end.lock"]])(
        "does not keep the branch %j, and says the thread works in the folder itself",
        async (branch) => {
            const device = await pairedDevice();
            const started = (await startFor(device)) as { threadId: string };
            const [session] = await sessionsOf(started.threadId);

            // The validator caps the length, so a long one is refused whole; a shorter bad one reaches the row check.
            const post = open(device, session?.hostSessionId as string, { worktree: { branch } });

            await (branch.length > 100
                ? expect(post).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.events") })
                : post);

            const [after] = await sessionsOf(started.threadId);

            expect(after?.worktreeBranch).toBeUndefined();

            if (branch.length <= 100) {
                expect(after).toMatchObject({ status: "idle", worktreeReason: WORKTREE_NOT_USED_REASON, worktreeState: "failed" });
            }
        },
    );

    it("says so when it opened in the shared folder itself (not a repository, no commit): the session still opens", async () => {
        const device = await pairedDevice();
        const started = (await startFor(device)) as { threadId: string };
        const [session] = await sessionsOf(started.threadId);

        await open(device, session?.hostSessionId as string);

        const [after] = await sessionsOf(started.threadId);

        expect(after).toMatchObject({ status: "idle", worktreeReason: WORKTREE_NOT_USED_REASON, worktreeState: "failed" });
        expect(after?.worktreeBranch).toBeUndefined();
    });

    it("ignores a worktree posted for a session that asked for none, and does not change a live worktree on a repeated open", async () => {
        const device = await pairedDevice();
        const plain = (await startFor(device, { clientId: "plain", worktree: false })) as { threadId: string };
        const [plainSession] = await sessionsOf(plain.threadId);

        await open(device, plainSession?.hostSessionId as string, { worktree: { branch: "neore/zzzzzzzz" } });

        const [plainAfter] = await sessionsOf(plain.threadId);

        expect(plainAfter?.worktreeId).toBeUndefined();
        expect(plainAfter?.worktreeBranch).toBeUndefined();
        expect(plainAfter?.worktreeState).toBeUndefined();

        const { hostSessionId, threadId } = await openedWorktreeThread(device, "neore/0a1b2c3d");

        // A later open of the same session (a replay, a report of capabilities) cannot move the branch or the state.
        await open(device, hostSessionId, { worktree: { branch: "neore/other" } });
        await open(device, hostSessionId);

        const [after] = await sessionsOf(threadId);

        expect(after).toMatchObject({ worktreeBranch: "neore/0a1b2c3d", worktreeState: "active" });
    });
});

describe("how long a start has to open", () => {
    const answered = async (device: Device, callId: string) => {
        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never);

        const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", output: "accepted", status: "completed", v: 1 });

        await as(ownerId).mutation(
            devices.completeDeviceCall as never,
            { callId, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
        );
    };

    it.each([
        ["in the shared folder", false, START_GRACE_MS],
        ["in a worktree, whose setup script may run first", true, START_GRACE_MS + WORKTREE_SETUP_MS],
    ])("is counted from the computer's answer for one %s", async (_name, worktree, grace) => {
        const device = await pairedDevice();
        const started = (await startFor(device, { worktree })) as { threadId: string };
        const [session] = await sessionsOf(started.threadId);

        const [call] = await startCalls();

        await answered(device, call?._id as string);

        const due = harness.scheduler
            .list()
            .filter((job: Row) => (job.args as Row).hostSessionId === session?.hostSessionId)
            .map((job: Row) => (job.scheduledFor as number) - (job.enqueuedAt as number));

        expect(due).toEqual([grace]);
    });

    it("covers the computer's own limit for the setup script, and the start after it", () => {
        const source = (file: string) => readFileSync(join(import.meta.dirname, "../../../apps/desktop/src/acp/setup", file), "utf8");
        const minutes = (text: string, name: string) => Number(new RegExp(String.raw`export const ${name} = (\d+) \* 60_000;`, "u").exec(text)?.[1]) * 60_000;

        expect(WORKTREE_SETUP_MS).toBe(minutes(source("run.ts"), "SETUP_TIMEOUT_MS"));
        // A message sent meanwhile waits on the computer no longer than the backend waits for the session.
        expect(minutes(source("worktree-setup.ts"), "SETUP_OPEN_WAIT_MS")).toBeLessThanOrEqual(START_GRACE_MS + WORKTREE_SETUP_MS);
    });
});

describe("a start the computer called off before its agent", () => {
    it("ends as a start that never opened, and the worktree it made can still be cleaned up", async () => {
        const device = await pairedDevice();
        const started = (await startFor(device)) as { threadId: string };
        const [session] = await sessionsOf(started.threadId);

        // The close the computer posts when a Stop came while the repository's setup script ran: no thread, no events.
        const answer = await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    close: true,
                    deviceId: device.deviceId,
                    events: [],
                    reason: "app_stopped",
                    sessionId: session?.hostSessionId,
                }),
        );
        const [after] = await sessionsOf(started.threadId);

        expect(answer).toMatchObject({ ended: true, outcome: "applied" });
        expect(after).toMatchObject({ openFailed: true, status: "ended" });
        // A start that never opened is nothing the app's stop ended: the next send opens it afresh, not as one that goes on.
        expect(after?.stoppedBy).toBeUndefined();
        expect(after?.worktreeState).toBeUndefined();

        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: started.threadId, runner: "host", userId: ownerId } as never));

        expect(await run(async (ctx) => await worktreeGoneAt(ctx, device.deviceId, after?.worktreeId, ownerId))).not.toBeNull();
    });
});

describe("a worktree that could not be made", () => {
    const failure = async (device: Device, hostSessionId: string, reason: string, extra: Row = {}) =>
        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ kind: "worktree_failed", reason }],
                    sessionId: hostSessionId,
                    ...extra,
                }),
        );

    it("is recorded with its phrase and ends the session, which never opens", async () => {
        const device = await pairedDevice();
        const started = (await startFor(device)) as { threadId: string };
        const [session] = await sessionsOf(started.threadId);
        const phrase = "git could not make or read the worktree";
        const answer = await failure(device, session?.hostSessionId as string, phrase);
        const [after] = await sessionsOf(started.threadId);

        expect(answer).toMatchObject({ ended: true, outcome: "applied" });
        expect(after).toMatchObject({ status: "ended", worktreeReason: phrase, worktreeState: "failed" });
        expect(phrase).toSatisfy((text: string) => WORKTREE_REASONS.has(text));
    });

    it("keeps nothing but a phrase from the list: any other text is stored as the generic one", async () => {
        const device = await pairedDevice();
        const started = (await startFor(device)) as { threadId: string };
        const [session] = await sessionsOf(started.threadId);

        await failure(device, session?.hostSessionId as string, "fatal: could not create work tree dir '/home/me/secret-project.neore-worktrees/0a1b2c3d'");

        const [after] = await sessionsOf(started.threadId);

        expect(after?.worktreeReason).toBe(WORKTREE_OTHER_REASON);
        expect(JSON.stringify(after)).not.toContain("/home/");
    });

    it("is answered as applied when repeated, and refused for a session that is open, asked for none, is not this computer's or is posted inside a turn", async () => {
        const device = await pairedDevice();
        const started = (await startFor(device)) as { threadId: string };
        const [session] = await sessionsOf(started.threadId);
        const id = session?.hostSessionId as string;

        await clearCalls();
        await failure(device, id, "worktrees are off for that folder");
        expect(await failure(device, id, "worktrees are off for that folder")).toMatchObject({ outcome: "applied" });

        // An open session cannot be marked failed afterwards.
        await clearCalls();

        const live = await openedWorktreeThread(device);

        expect(await failure(device, live.hostSessionId, "git could not make or read the worktree")).toMatchObject({ outcome: "refused" });
        const [stillOpen] = await sessionsOf(live.threadId);

        expect(stillOpen).toMatchObject({ worktreeState: "active" });

        // A session that asked for no worktree.
        await clearCalls();

        const plain = (await startFor(device, { clientId: "plain", worktree: false })) as { threadId: string };
        const [plainSession] = await sessionsOf(plain.threadId);

        expect(await failure(device, plainSession?.hostSessionId as string, "worktrees are off for that folder")).toMatchObject({ outcome: "refused" });

        // Another computer's post, and a post inside a turn.
        await clearCalls();

        const other = await pairedDevice();
        const second = (await startFor(device, { clientId: "tap-2" })) as { threadId: string };
        const [secondSession] = await sessionsOf(second.threadId);

        expect(await failure(other, secondSession?.hostSessionId as string, "worktrees are off for that folder")).toMatchObject({ outcome: "refused" });
        expect(
            await failure(device, secondSession?.hostSessionId as string, "worktrees are off for that folder", {
                firstSeq: 0,
                threadId: second.threadId,
                turnId: "turn-1",
            }),
        ).toMatchObject({ outcome: "refused" });
        const [untouched] = await sessionsOf(second.threadId);

        expect(untouched?.worktreeState).toBeUndefined();
    });

    it("is also what a refused start becomes: the phrase the computer signed is kept when it is on the list, else the generic one", async () => {
        const device = await pairedDevice();
        const refusedWith = async (clientId: string, error: string) => {
            const started = (await startFor(device, { clientId })) as { threadId: string };
            const queued = await startCalls();
            const call = queued.find((candidate) => candidate.threadId === started.threadId);

            await as(ownerId).mutation(devices.claimDeviceCall as never, { callId: call?._id, deviceId: device.deviceId } as never);

            const payload = JSON.stringify({ callId: call?._id, deviceId: device.deviceId, error, kind: "result", status: "failed", v: 1 });

            await as(ownerId).mutation(
                devices.completeDeviceCall as never,
                { callId: call?._id, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
            );

            const [ended] = await sessionsOf(started.threadId);

            return ended as Row;
        };

        expect(await refusedWith("r1", "refused: worktrees are off for that folder")).toMatchObject({
            status: "ended",
            worktreeReason: "worktrees are off for that folder",
            worktreeState: "failed",
        });
        expect(await refusedWith("r2", "refused: the folder is at /home/me/x and git said fatal")).toMatchObject({
            status: "ended",
            worktreeReason: WORKTREE_OTHER_REASON,
            worktreeState: "failed",
        });
    });
});

describe("committing from a worktree thread", () => {
    const commitFor = async (threadId: string) =>
        await as(ownerId).mutation(commit.commitAndPush as never, { message: "fix: a thing", paths: ["src/a.ts"], threadId } as never);
    const commitInputs = async (): Promise<Row[]> => {
        const queued = await rows("deviceCalls", { toolName: "acp_commit" });

        return queued.map((call) => JSON.parse(call.input as string) as Row);
    };

    it("names the thread's worktree in the call whatever state it reports, and never leaves the key out", async () => {
        const device = await pairedDevice(MIN_WORKTREE_COMMIT_PROTOCOL);
        const { threadId } = await openedWorktreeThread(device);
        const worktreeId = await worktreeIdOf(threadId as never);

        for (const state of ["active", "failed", "removed", "kept"] as const) {
            await run(async (ctx) => {
                const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

                await ctx.db.patch("acpSessions", row._id, { worktreeState: state });
            });
            await clearCalls();

            expect(await commitFor(threadId)).toMatchObject({ sent: true });
            expect(await commitInputs()).toEqual([{ folderId: "f1", message: "fix: a thing", paths: ["src/a.ts"], worktreeId }]);
        }
    });

    it("is not queued for a computer below the protocol that reads the key: it would commit in the shared folder", async () => {
        const device = await pairedDevice(MIN_WORKTREE_COMMIT_PROTOCOL - 1);
        const { threadId } = await openedWorktreeThread(device);

        expect(await commitFor(threadId)).toEqual({ reason: "outdated", sent: false });
        expect(await commitInputs()).toHaveLength(0);
    });

    it("is not handed out to a computer that fell below that protocol since the call was queued", async () => {
        const device = await pairedDevice(MIN_WORKTREE_COMMIT_PROTOCOL);
        const { threadId } = await openedWorktreeThread(device);
        const { callId } = (await commitFor(threadId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { hostProtocol: MIN_WORKTREE_COMMIT_PROTOCOL - 1 }));

        await expect(as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never)).resolves.toEqual({
            claimed: false,
        });
    });

    it.each([
        ["a server over SSH", { transport: "ssh" }, "unpaired"],
        ["a machine paired by code", { transport: "headless" }, "outdated"],
    ])("queues nothing for a worktree thread on %s", async (_name, extra, reason) => {
        const device = await pairedDevice(MIN_WORKTREE_COMMIT_PROTOCOL);
        const { threadId } = await openedWorktreeThread(device);

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, extra));

        expect(await commitFor(threadId)).toEqual({ reason, sent: false });
        expect(await commitInputs()).toHaveLength(0);
    });

    it("names no worktree for a thread that never had one, and still goes to a computer on the commit protocol", async () => {
        const device = await pairedDevice(MIN_COMMIT_PROTOCOL);
        const plain = (await startFor(device, { clientId: "plain", worktree: false })) as { threadId: string };
        const [session] = await sessionsOf(plain.threadId);

        await open(device, session?.hostSessionId as string);

        const result = await as(ownerId).mutation(
            commit.commitAndPush as never,
            { message: "fix: a thing", paths: ["src/a.ts"], threadId: plain.threadId } as never,
        );

        expect(result).toMatchObject({ sent: true });
        expect(await commitInputs()).toEqual([{ folderId: "f1", message: "fix: a thing", paths: ["src/a.ts"] }]);
    });
});

describe("the fixed phrases", () => {
    const read = (path: string): string => readFileSync(join(import.meta.dirname, "../../..", path), "utf8");

    it("include every phrase the computer refuses a start with", () => {
        const source = read("packages/device-core/src/acp_worktree.rs");
        const phrases = [...source.matchAll(/pub\(crate\) const START_[A-Z_]+: &str = "([^"]+)";/gu)].map((match) => match[1] as string);

        expect(phrases).toHaveLength(5);

        for (const phrase of phrases) {
            expect(WORKTREE_REASONS.has(phrase), phrase).toBe(true);
        }
    });

    it("name a branch the way the computer does", () => {
        const names = JSON.parse(read("packages/device-core/tests/common/worktree_branches.json")) as { accepted: string[]; refused: string[] };

        for (const branch of names.accepted) {
            expect(isWorktreeBranch(branch), branch).toBe(true);
        }

        for (const branch of names.refused) {
            expect(isWorktreeBranch(branch), branch).toBe(false);
        }

        expect(isWorktreeBranch("x".repeat(100))).toBe(true);
        expect(isWorktreeBranch("x".repeat(101))).toBe(false);
    });
});
