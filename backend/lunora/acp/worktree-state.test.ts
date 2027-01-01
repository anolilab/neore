/**
 * What a computer is told about the chats of its worktrees, and what it reports back (`worktree-state.ts`, `POST /hosts/worktree-state`).
 * The computer removes a worktree only on `archived` or `deleted`, so every state that is not certain must read `unknown` (never removed on),
 * and the answer must come only from rows this device reported for its own owner.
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
const { recordWorktreesGone, WORKTREE_GONE_TTL_MS } = await import("./lib/worktree-gone");
const state = await import("./worktree-state");
const { hostWorktreeStateHttpAction, resetFloodGuard, resetOwnerCache } = await import("./http");

registerModule(registry, "acp_worktree_state", state);
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "devices_internal", await import("../devices/internal"));

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };
const DAY = 24 * 60 * 60 * 1000;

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

const pairedDevice = async (owner = ownerId): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, owner).mutation(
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

    await as(owner).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return { deviceId, secret };
};

let counter = 0;

/** A host chat with one session in a worktree of this device. `thread` patches the chat row, `session` the session row. */
const worktreeChat = async (device: Device, id: string, options: { owner?: string; session?: Row; thread?: Row } = {}) => {
    counter += 1;

    const owner = options.owner ?? ownerId;

    return await run(async (ctx) => {
        const threadId = await ctx.db.insert("threads", { runner: "host", status: "active", title: "Claude Code · neore", userId: owner, ...options.thread });
        const sessionId = await ctx.db.insert("acpSessions", {
            agentKey: "claude",
            agentLabel: "Claude Code",
            createdAt: Date.now() + counter,
            deviceId: device.deviceId,
            folderId: "f1",
            folderLabel: "neore",
            hostSessionId: `host-${String(counter)}`,
            status: "ended",
            threadId,
            updatedAt: Date.now(),
            userId: owner,
            worktreeBranch: `neore/${id}`,
            worktreeId: id,
            worktreeState: "active",
            ...options.session,
        });

        return { sessionId: sessionId as string, threadId: threadId as string };
    });
};

/** More sessions in a chat that already has one (a switch or `/clear` each time), the newest last. */
const moreSessions = async (device: Device, threadId: string, id: string, count: number, options: { deviceId?: string; worktreeId?: string } = {}) =>
    await run(async (ctx) => {
        const made: string[] = [];

        for (let index = 0; index < count; index += 1) {
            counter += 1;
            made.push(
                (await ctx.db.insert("acpSessions", {
                    agentKey: "claude",
                    agentLabel: "Claude Code",
                    createdAt: Date.now() + counter,
                    deviceId: options.deviceId ?? device.deviceId,
                    folderId: "f1",
                    folderLabel: "neore",
                    hostSessionId: `host-${String(counter)}`,
                    status: "ended",
                    threadId,
                    updatedAt: Date.now(),
                    userId: ownerId,
                    worktreeBranch: `neore/${id}`,
                    worktreeId: options.worktreeId ?? id,
                    worktreeState: "active",
                })) as string,
            );
        }

        return made;
    });

const ask = async (device: Device, ids: string[]) =>
    (await run(async (ctx) => await ctx.runMutation(state.answerWorktreeState, { deviceId: device.deviceId, ids }))) as Row;

const report = async (device: Device, outcomes: { id: string; state: "kept" | "removed" }[]) =>
    (await run(async (ctx) => await ctx.runMutation(state.recordWorktreeOutcomes, { deviceId: device.deviceId, outcomes }))) as Row;

const answersFor = async (device: Device, ids: string[]): Promise<Row[]> => {
    const asked = await ask(device, ids);

    return asked.answers as Row[];
};

const stateOf = async (sessionId: string): Promise<string | undefined> => {
    const [session] = await rows("acpSessions", { _id: sessionId });

    return session?.worktreeState;
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
    resetFloodGuard();
    resetOwnerCache();
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("where the chat of a worktree stands", () => {
    it("is active for a live chat, archived or deleted with the time it got there, and never anything but unknown otherwise", async () => {
        const device = await pairedDevice();

        await worktreeChat(device, "aaaaaaaa");
        await worktreeChat(device, "bbbbbbbb", { thread: { archivedAt: 1000, status: "archived" } });
        await worktreeChat(device, "cccccccc", { thread: { deleted: true, deletedAt: 2000 } });
        await worktreeChat(device, "dddddddd", { thread: { deletingAt: 3000 } });

        const answered = await ask(device, ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd", "eeeeeeee", "not-an-id"]);

        expect(answered).toEqual({
            answers: [
                { id: "aaaaaaaa", state: "active" },
                { id: "bbbbbbbb", since: 1000, state: "archived" },
                { id: "cccccccc", since: 2000, state: "deleted" },
                { id: "dddddddd", since: 3000, state: "deleted" },
                { id: "eeeeeeee", state: "unknown" },
                { id: "not-an-id", state: "unknown" },
            ],
            outcome: "answered",
        });
    });

    it("reads a reopened chat as active although it keeps the time it was archived (the status decides, not the time)", async () => {
        const device = await pairedDevice();

        await worktreeChat(device, "aaaaaaaa", { thread: { archivedAt: 1000, status: "active" } });

        expect(await answersFor(device, ["aaaaaaaa"])).toEqual([{ id: "aaaaaaaa", state: "active" }]);
    });

    it("is unknown when the chat's own time is missing: it is never guessed", async () => {
        const device = await pairedDevice();

        await worktreeChat(device, "aaaaaaaa", { thread: { status: "archived" } });
        await worktreeChat(device, "bbbbbbbb", { thread: { deleted: true } });

        expect(await answersFor(device, ["aaaaaaaa", "bbbbbbbb"])).toEqual([
            { id: "aaaaaaaa", state: "unknown" },
            { id: "bbbbbbbb", state: "unknown" },
        ]);
    });

    it("is unknown for an id two chats of the device carry, for another account's chat and for another computer's worktree", async () => {
        const device = await pairedDevice();
        const other = await insertUser();
        const otherDevice = await pairedDevice(other);

        await worktreeChat(device, "aaaaaaaa", { thread: { archivedAt: 1, status: "archived" } });
        await worktreeChat(device, "aaaaaaaa", { thread: { archivedAt: 1, status: "archived" } });
        // A row of the same device that names another account's chat.
        await worktreeChat(device, "bbbbbbbb", { owner: other, thread: { archivedAt: 1, status: "archived" } });
        await worktreeChat(otherDevice, "cccccccc", { owner: other, thread: { archivedAt: 1, status: "archived" } });

        expect(await answersFor(device, ["aaaaaaaa", "bbbbbbbb", "cccccccc"])).toEqual([
            { id: "aaaaaaaa", state: "unknown" },
            { id: "bbbbbbbb", state: "unknown" },
            { id: "cccccccc", state: "unknown" },
        ]);
    });

    it("reads the newest sessions of a worktree too: another chat's newest session, past the first twenty, makes it unknown", async () => {
        const device = await pairedDevice();
        const long = await worktreeChat(device, "aaaaaaaa", { thread: { archivedAt: 1000, status: "archived" } });
        const shared = await worktreeChat(device, "bbbbbbbb", { thread: { archivedAt: 1000, status: "archived" } });
        const other = await run(async (ctx) => await ctx.db.insert("threads", { runner: "host", status: "active", title: "x", userId: ownerId }));

        // Past one page of sessions, all of the same chat: certain.
        await moreSessions(device, long.threadId, "aaaaaaaa", 30);
        // Twenty-five sessions of one chat, then the newest of all belongs to another chat under the same id: the oldest page alone would not show it.
        await moreSessions(device, shared.threadId, "bbbbbbbb", 25);
        await moreSessions(device, other as string, "bbbbbbbb", 1);

        expect(await answersFor(device, ["aaaaaaaa", "bbbbbbbb"])).toEqual([
            { id: "aaaaaaaa", since: 1000, state: "archived" },
            { id: "bbbbbbbb", state: "unknown" },
        ]);
    });

    it("is unknown when a worktree has more sessions than one question reads", async () => {
        const device = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa", { thread: { archivedAt: 1000, status: "archived" } });

        await moreSessions(device, chat.threadId, "aaaaaaaa", 110);

        expect(await answersFor(device, ["aaaaaaaa"])).toEqual([{ id: "aaaaaaaa", state: "unknown" }]);
    });

    it("reads a chat deleted for good as deleted since the delete, from the record its first page leaves, and as unknown without one", async () => {
        const device = await pairedDevice();
        const kept = await worktreeChat(device, "aaaaaaaa");
        const failed = await worktreeChat(device, "bbbbbbbb", { session: { worktreeState: "failed" } });
        const noRecord = await worktreeChat(device, "cccccccc");

        await run(async (ctx) => {
            await recordWorktreesGone(ctx, { _id: kept.threadId, runner: "host", userId: ownerId } as never);
            await recordWorktreesGone(ctx, { _id: failed.threadId, runner: "host", userId: ownerId } as never);

            // The delete's last page: the chats and their sessions are gone.
            for (const threadId of [kept.threadId, failed.threadId, noRecord.threadId]) {
                await ctx.db.delete("threads", threadId as never);
            }
        });

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({});

            for (const row of page) {
                await ctx.db.delete("acpSessions", row._id);
            }
        });

        const before = Date.now();
        const { answers } = await ask(device, ["aaaaaaaa", "bbbbbbbb", "cccccccc"]);

        expect(answers[0]).toMatchObject({ id: "aaaaaaaa", state: "deleted" });
        expect(answers[0].since).toBeLessThanOrEqual(before);
        expect(answers[0].since).toBeGreaterThan(before - 60_000);
        // A worktree that never came up has no folder to clean, and a worktree no delete recorded is not linked to any chat.
        expect(answers.slice(1)).toEqual([
            { id: "bbbbbbbb", state: "unknown" },
            { id: "cccccccc", state: "unknown" },
        ]);
    });

    it("is unknown, not the first chat's time, for an id two deleted chats of the computer carried", async () => {
        const device = await pairedDevice();
        const first = await worktreeChat(device, "aaaaaaaa");
        const second = await worktreeChat(device, "aaaaaaaa");
        const firstAt = Date.now() - 20 * DAY;

        await run(async (ctx) => {
            await recordWorktreesGone(ctx, { _id: first.threadId, deletedAt: firstAt, runner: "host", userId: ownerId } as never);
            await recordWorktreesGone(ctx, { _id: second.threadId, runner: "host", userId: ownerId } as never);

            for (const chat of [first, second]) {
                await ctx.db.delete("threads", chat.threadId as never);
                await ctx.db.delete("acpSessions", chat.sessionId as never);
            }
        });

        expect(await answersFor(device, ["aaaaaaaa"])).toEqual([{ id: "aaaaaaaa", state: "unknown" }]);
        // The record is still one row, and stays ambiguous when the first chat's delete is repeated.
        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: first.threadId, runner: "host", userId: ownerId } as never));
        expect(await rows("idempotencyClaims", { scope: "worktree-gone" })).toHaveLength(1);
        expect(await answersFor(device, ["aaaaaaaa"])).toEqual([{ id: "aaaaaaaa", state: "unknown" }]);
    });

    it("records the worktrees of a chat past the first page of its sessions", async () => {
        const device = await pairedDevice();
        const other = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa");

        // 120 sessions of this chat, and the only one of another computer is the last: beyond two pages of 50.
        await moreSessions(device, chat.threadId, "aaaaaaaa", 119);
        await moreSessions(other, chat.threadId, "bbbbbbbb", 1);
        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: chat.threadId, runner: "host", userId: ownerId } as never));

        const claims = await rows("idempotencyClaims", { scope: "worktree-gone" });

        expect(claims.map((claim) => claim.key).toSorted((a, b) => a.localeCompare(b))).toEqual(
            [`${device.deviceId}:aaaaaaaa`, `${other.deviceId}:bbbbbbbb`].toSorted((a, b) => a.localeCompare(b)),
        );
    });

    it("records nothing for a chat that is not a coding agent's", async () => {
        const device = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa");

        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: chat.threadId, runner: "cloud", userId: ownerId } as never));

        expect(await rows("idempotencyClaims", { scope: "worktree-gone" })).toHaveLength(0);
    });

    it("counts a chat that sat in the trash from the day it went there, not from the permanent delete a day later", async () => {
        const device = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa");
        const trashedAt = Date.now() - 2 * DAY;

        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: chat.threadId, deletedAt: trashedAt, runner: "host", userId: ownerId } as never));
        await run(async (ctx) => {
            await ctx.db.delete("threads", chat.threadId as never);
            await ctx.db.delete("acpSessions", chat.sessionId as never);
        });

        expect(await answersFor(device, ["aaaaaaaa"])).toEqual([{ id: "aaaaaaaa", since: trashedAt, state: "deleted" }]);
    });

    it("keeps the record of a chat deleted for good for a computer that is off for weeks, tagged with its owner and lapsing after", async () => {
        const device = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa");

        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: chat.threadId, runner: "host", userId: ownerId } as never));
        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: chat.threadId, runner: "host", userId: ownerId } as never));

        const claims = await rows("idempotencyClaims", { scope: "worktree-gone" });

        // Twice is once, and the claim is the owner's own, so account erasure takes it.
        expect(claims).toHaveLength(1);
        expect(claims[0]).toMatchObject({ key: `${device.deviceId}:aaaaaaaa`, userId: ownerId });
        const [claim] = claims;

        expect((claim?.expiresAt as number) - (claim?.claimedAt as number)).toBe(WORKTREE_GONE_TTL_MS);
    });

    it("answers a live chat's worktree as active and puts a kept mark back, since the chat is in use again", async () => {
        const device = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa", { session: { worktreeState: "kept" } });

        expect(await answersFor(device, ["aaaaaaaa"])).toEqual([{ id: "aaaaaaaa", state: "active" }]);
        expect(await stateOf(chat.sessionId)).toBe("active");
    });

    it("is refused for a device that is not paired, and limited per device once its budget is spent", async () => {
        const device = await pairedDevice();
        const forgotten = { ...device, deviceId: "not-a-device" };

        expect(await ask(forgotten, ["aaaaaaaa"])).toEqual({ outcome: "refused" });

        for (let count = 0; count < 120; count += 1) {
            await ask(device, ["aaaaaaaa"]);
        }

        expect(await ask(device, ["aaaaaaaa"])).toEqual({ outcome: "limited" });
        // Another device's budget is its own.
        const another = await pairedDevice();
        const fresh = await ask(another, ["aaaaaaaa"]);

        expect(fresh.outcome).toBe("answered");
    });
});

describe("what a computer reports it did", () => {
    it("marks the sessions of that worktree kept or removed, and leaves a starting one, a failed one and another computer's alone", async () => {
        const device = await pairedDevice();
        const other = await pairedDevice();
        const ended = await worktreeChat(device, "aaaaaaaa");
        const starting = await worktreeChat(device, "aaaaaaaa", { session: { status: "starting" } });
        const failed = await worktreeChat(device, "aaaaaaaa", { session: { worktreeState: "failed" } });
        const elsewhere = await worktreeChat(other, "aaaaaaaa");

        expect(await report(device, [{ id: "aaaaaaaa", state: "kept" }])).toEqual({ outcome: "recorded" });
        expect(await Promise.all([ended, starting, failed, elsewhere].map(async (chat) => await stateOf(chat.sessionId)))).toEqual([
            "kept",
            "active",
            "failed",
            "active",
        ]);

        await report(device, [{ id: "aaaaaaaa", state: "removed" }]);

        expect(await Promise.all([ended, starting, failed, elsewhere].map(async (chat) => await stateOf(chat.sessionId)))).toEqual([
            "removed",
            "active",
            "failed",
            "active",
        ]);
    });

    it("marks the newest session of a worktree that has more sessions than a page", async () => {
        const device = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa");
        const later = await moreSessions(device, chat.threadId, "aaaaaaaa", 25);
        const newest = later.at(-1) as string;

        await report(device, [{ id: "aaaaaaaa", state: "removed" }]);

        expect(await stateOf(newest)).toBe("removed");
    });

    it("never marks a session of another account, and drops the deleted-chat record once the folder is gone", async () => {
        const device = await pairedDevice();
        const other = await insertUser();
        const foreign = await worktreeChat(device, "bbbbbbbb", { owner: other });
        const gone = await worktreeChat(device, "aaaaaaaa");

        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: gone.threadId, runner: "host", userId: ownerId } as never));
        await report(device, [
            { id: "bbbbbbbb", state: "removed" },
            { id: "aaaaaaaa", state: "removed" },
        ]);

        expect(await stateOf(foreign.sessionId)).toBe("active");
        expect(await rows("idempotencyClaims", { scope: "worktree-gone" })).toHaveLength(0);
    });
});

describe("POST /hosts/worktree-state", () => {
    const httpContext = () => {
        const runners = {
            runAction: async () => {
                throw new Error("no actions here");
            },
            runMutation: async (ref: never, args: never) => await harness.run(async (ctx: any) => await ctx.runMutation(ref, args)),
            runQuery: async (ref: never, args: never) => await harness.run(async (ctx: any) => await ctx.runQuery(ref, args)),
        };

        return { ...runners, auth: { getIdentity: async () => null, userId: null }, forShard: () => runners } as never;
    };

    const post = async (device: Device, fields: Row, options: { deviceId?: string; domain?: "turn" | "worktree_state"; secret?: string } = {}) => {
        const payload = JSON.stringify({ deviceId: options.deviceId ?? device.deviceId, issuedAt: Date.now(), kind: "worktree_state", v: 1, ...fields });
        const signature = await signDevicePayload(options.secret ?? device.secret, options.domain ?? "worktree_state", payload);
        const response = await hostWorktreeStateHttpAction(
            httpContext(),
            new Request("https://example.test/hosts/worktree-state", { body: JSON.stringify({ payload, signature }), method: "POST" }),
        );

        const json = (await response.json()) as Row;

        return { json, status: response.status };
    };

    it("answers a signed question with only the id, the state and the time", async () => {
        const device = await pairedDevice();

        await worktreeChat(device, "aaaaaaaa", { thread: { archivedAt: 1000, status: "archived", title: "A private title" } });

        const answered = await post(device, { ids: ["aaaaaaaa", "ffffffff"] });

        expect(answered).toEqual({
            json: {
                answers: [
                    { id: "aaaaaaaa", since: 1000, state: "archived" },
                    { id: "ffffffff", state: "unknown" },
                ],
            },
            status: 200,
        });
        expect(JSON.stringify(answered.json)).not.toContain("private");
    });

    it("is a sign-in: the first signed question of a device that has sent no heartbeat sets its first-use time", async () => {
        const { deviceId, secret } = (await signedIn(harness, ownerId).mutation(
            devices.registerDevice as never,
            { name: "Laptop", platform: "linux" } as never,
        )) as Device;
        const device = { deviceId, secret };
        const seenAt = async (): Promise<number | undefined> => {
            const [stored] = await rows("devices", { _id: deviceId });

            return stored?.lastSeenAt;
        };

        expect(await seenAt()).toBeUndefined();

        const answered = await post(device, { ids: ["aaaaaaaa"] });

        expect(answered.status).toBe(200);
        expect(await seenAt()).toEqual(expect.any(Number));
    });

    it("records a signed report", async () => {
        const device = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa");

        expect(await post(device, { outcomes: [{ id: "aaaaaaaa", state: "removed" }] })).toEqual({ json: { recorded: true }, status: 200 });

        const place = { branch: "feature/mine", commit: "0123456789abcdef0123456789abcdef01234567" };

        expect(await post(device, { outcomes: [{ id: "aaaaaaaa", state: "removed", ...place }] })).toEqual({ json: { recorded: true }, status: 200 });
        expect(await stateOf(chat.sessionId)).toBe("removed");
    });

    it("answers one 401 for a signature of another domain or secret, another device's id, a stale time and a body that is not signed", async () => {
        const device = await pairedDevice();
        const other = await pairedDevice(await insertUser());

        await worktreeChat(device, "aaaaaaaa");

        const refused = [
            await post(device, { ids: ["aaaaaaaa"] }, { domain: "turn" }),
            await post(device, { ids: ["aaaaaaaa"] }, { secret: other.secret }),
            // A secret that is the other computer's, naming this device or that: neither signs for the other.
            await post(other, { ids: ["aaaaaaaa"] }, { deviceId: device.deviceId }),
            await post(device, { ids: ["aaaaaaaa"], issuedAt: Date.now() - 24 * 60 * 60 * 1000 }),
            await post(device, { ids: ["aaaaaaaa"] }, { deviceId: "nobody" }),
        ];

        for (const answer of refused) {
            expect(answer).toEqual({ json: { error: "unauthorized" }, status: 401 });
        }

        const unsigned = await hostWorktreeStateHttpAction(
            httpContext(),
            new Request("https://example.test/hosts/worktree-state", { body: "not json", method: "POST" }),
        );

        expect(unsigned.status).toBe(401);
    });

    it.each([
        ["a branch with no commit", { branch: "neore/x" }],
        ["a path for a branch", { branch: "/Users/me/x", commit: "0123456789abcdef0123456789abcdef01234567" }],
        ["words that are no text", { branch: 7, commit: null }],
    ])("records a removal without its place when that is %s: the folder is gone all the same", async (_name, place) => {
        const device = await pairedDevice();
        const chat = await worktreeChat(device, "aaaaaaaa");

        expect(await post(device, { outcomes: [{ id: "aaaaaaaa", state: "removed", ...place }] })).toEqual({ json: { recorded: true }, status: 200 });
        expect(await stateOf(chat.sessionId)).toBe("removed");
    });

    it.each([
        ["neither", {}],
        ["both", { ids: ["aaaaaaaa"], outcomes: [{ id: "aaaaaaaa", state: "kept" }] }],
        ["an id that is a path", { ids: ["../../etc"] }],
        ["a repeated id", { ids: ["aaaaaaaa", "aaaaaaaa"] }],
        ["more than fifty ids", { ids: Array.from({ length: 51 }, (_unused, index) => index.toString(16).padStart(8, "0")) }],
        ["an empty list", { ids: [] }],
        ["a state that is not an outcome", { outcomes: [{ id: "aaaaaaaa", state: "active" }] }],
    ])("is a 400 for %s, signed as it is", async (_name, fields) => {
        const device = await pairedDevice();

        const answered = await post(device, fields);

        expect(answered.status).toBe(400);
    });

    it("is a 413 past its small body cap, and a 429 once the device's budget is spent", async () => {
        const device = await pairedDevice();

        // The budget is per wall-clock minute: a run that crossed into the next one would find it fresh.
        vi.useFakeTimers({ toFake: ["Date"] });

        const big = await hostWorktreeStateHttpAction(
            httpContext(),
            new Request("https://example.test/hosts/worktree-state", { body: "x".repeat(20_000), method: "POST" }),
        );

        expect(big.status).toBe(413);

        for (let count = 0; count < 120; count += 1) {
            await post(device, { ids: ["aaaaaaaa"] });
        }

        const limited = await post(device, { ids: ["aaaaaaaa"] });

        expect(limited.status).toBe(429);
    });
});
