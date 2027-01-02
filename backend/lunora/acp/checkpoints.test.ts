/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * File checkpoints of a host chat, the backend's half: the `checkpoint` event a computer posts, the restore calls the app queues (`planHostRestore`,
 * `applyHostRestore`), and the one place a list of paths can sit, a dry run's call output. The rules under test: ids and statuses are all a row holds; the
 * list is read by a query and blanked when acknowledged, ten minutes after the answer at the latest, at once for a call that did not complete cleanly, and
 * with a removed computer; a restore never starts, and a send, a commit and a second restore are refused, while one is open; an old or unreported protocol
 * is never sent a call; the agent's next prompt carries the one fixed notice once.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_CHECKPOINT_PROTOCOL } from "../devices/lib/constants";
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
const devicesGdpr = await import("../devices/gdpr");
const { signDevicePayload } = await import("../devices/lib/signing");
const { CHECKPOINT_KEEP_MS, CHECKPOINTS_PER_THREAD, RESTORE_PLAN_KEEP_MS } = await import("./lib/constants");
const { RESTORE_LOCKED_REASON } = await import("./lib/restore-reasons");
const { OUTDATED_NOTICE } = await import("./lib/start");
const { applyHostEvents } = await import("./ingest");
const calls = await import("./calls");
const commit = await import("./commit");
const checkpoints = await import("./checkpoints");
const send = await import("./send");
const gdpr = await import("./gdpr");
const { RESTORE_NOTICE } = await import("./lib/restore-notice");
const { editTargetOf } = await import("./lib/edit-target");
const { workStateOfSession } = await import("./lib/work-checkpoint");
const { deleteSessionsOfThread } = await import("./functions");
const { resolveLeafRow, walkPath } = await import("../agent/branch-rows");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_checkpoints", checkpoints);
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
const NOT_FOUND = /not found/u;
/** A path a dry run lists: the one thing that must never be found anywhere once the list is cleared. */
const PATH = "src/quarterly-ledger-secret.ts";
const TOKEN = "a".repeat(64);
const PLANNED = { paths: [{ conflict: false, edited: true, op: "restore", path: PATH }], phrase: "planned", token: TOKEN };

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

const pairedDevice = async (userId: string, protocol: number | null = MIN_CHECKPOINT_PROTOCOL): Promise<Device> => {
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

const restoreCalls = async () => await rows("deviceCalls", { toolName: "acp_restore" });

const readySession = async (protocol: number | null = MIN_CHECKPOINT_PROTOCOL) => {
    const device = await pairedDevice(ownerId, protocol);
    const opened = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...OFFER, kind: "session_open" }], sessionId: "host-s1" }),
    );

    return { device, threadId: opened.threadId as string };
};

const post = async (device: Device, threadId: string, turnId: string, firstSeq: number, events: Row[], deviceId = device.deviceId, extra: Row = {}) =>
    await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId, events, firstSeq, sessionId: "host-s1", threadId, turnId, ...extra } as never));

const idOf = (n: number): string => `ckpt_${String(n).padStart(2, "0").repeat(20)}`;
const before = (n: number, extra: Row = {}) => {
    return { fileCount: 3, id: idOf(n), kind: "checkpoint", state: "before", status: "recorded", ...extra };
};
const after = (n: number, extra: Row = {}) => {
    return { fileCount: 4, id: idOf(n), kind: "checkpoint", state: "after", status: "recorded", ...extra };
};

/** A whole turn as the computer posts it: the prompt, the checkpoint's `before`, the agent's words, `after`, the end. */
const recordedTurn = async (device: Device, threadId: string, n: number): Promise<{ checkpointId: string; messageId: string }> => {
    const turnId = `turn-${String(n)}`;

    await post(device, threadId, turnId, 0, [
        { kind: "turn_start", text: `prompt ${String(n)}` },
        before(n),
        { kind: "text", text: "done" },
        after(n),
        { kind: "turn_end", reason: "finished" },
    ]);

    const [stream] = await rows("persistentStreams", { hostTurnId: turnId });

    return { checkpointId: idOf(n), messageId: stream?.messageId as string };
};

const plan = async (threadId: string, messageId: string, userId = ownerId) =>
    await as(userId).mutation(checkpoints.planHostRestore as never, { messageId, threadId } as never);

const apply = async (threadId: string, messageId: string, extra: Row = {}, userId = ownerId) =>
    await as(userId).mutation(checkpoints.applyHostRestore as never, { messageId, planToken: TOKEN, selected: [0], threadId, ...extra } as never);

const readPlan = async (threadId: string, callId: string, userId = ownerId) =>
    (await as(userId).query(checkpoints.getRestorePlan as never, { callId, threadId } as never)) as Row;

const acknowledge = async (threadId: string, callId: string, userId = ownerId) =>
    await as(userId).mutation(checkpoints.acknowledgeRestorePlan as never, { callId, threadId } as never);

const claim = async (device: Device, callId: string) =>
    await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never);

/** The computer's signed result of a call it already claimed. */
const complete = async (device: Device, callId: string, fields: Record<string, unknown>) => {
    const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", v: 1, ...fields });

    await as(ownerId).mutation(
        devices.completeDeviceCall as never,
        { callId, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
    );
};

/** The computer's answer to a call: claims it, then reports `fields` over the call's signed result. */
const answer = async (device: Device, callId: string, fields: Record<string, unknown>) => {
    await claim(device, callId);
    await complete(device, callId, fields);
};

const answerPlan = async (device: Device, callId: string, document: unknown = PLANNED) =>
    await answer(device, callId, { output: JSON.stringify(document), status: "completed" });

const callRow = async (callId: string): Promise<Row> => (await rows("deviceCalls", { _id: callId }))[0] as Row;

const session = async (threadId: string): Promise<Row> => (await rows("acpSessions", { threadId }))[0] as Row;

/** Everything the suite's tables hold, as text: what a path would have to hide in. */
const everything = async (): Promise<string> => {
    const tables = ["acpCheckpoints", "acpSessions", "deviceCalls", "persistentChunks", "persistentStreams", "messages", "threads"];
    const all = await Promise.all(tables.map(async (table) => await rows(table)));

    return JSON.stringify(all);
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("the checkpoint event", () => {
    it("writes one row for a turn from its two states, and a post sent again writes nothing more", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);

        // The same events again (the desktop's retry of a post whose answer was lost).
        await post(device, threadId, "turn-1", 0, [{ kind: "turn_start", text: "prompt 1" }, before(1), { kind: "text", text: "done" }, after(1)]);

        const [row] = await rows("acpCheckpoints");

        expect(await rows("acpCheckpoints")).toHaveLength(1);
        expect(row).toMatchObject({
            after: { fileCount: 4, status: "recorded" },
            before: { fileCount: 3, status: "recorded" },
            checkpointId: idOf(1),
            folderId: "f1",
            messageId,
            state: "ready",
            threadId,
            turnId: "turn-1",
            userId: ownerId,
        });
        expect(row?.deviceId).toBe((await session(threadId)).deviceId);
        expect(row?.worktreeId).toBeUndefined();
    });

    it("keeps the fixed reason of a state that was not recorded, and no state beyond a status, a reason and a count", async () => {
        const { device, threadId } = await readySession();

        await post(device, threadId, "turn-1", 0, [
            { kind: "turn_start", text: "p" },
            before(1, { fileCount: undefined, reason: "too_large", status: "not_recorded" }),
        ]);

        const [row] = await rows("acpCheckpoints");

        expect(row?.before).toEqual({ reason: "too_large", status: "not_recorded" });
    });

    it("is no agent output: it does not move the turn to running, and the guidance is not marked as handed over", async () => {
        const { device, threadId } = await readySession();

        await post(device, threadId, "turn-1", 0, [{ kind: "turn_start", text: "p" }, before(1)]);

        const [stream] = await rows("persistentStreams", { hostTurnId: "turn-1" });

        expect(stream?.hostState).toBe("received");
        expect(stream?.status).toBe("pending");

        await post(device, threadId, "turn-1", 2, [{ kind: "text", text: "now" }]);
        expect((await rows("persistentStreams", { hostTurnId: "turn-1" }))[0]?.hostState).toBe("running");
    });

    it("drops an after with no before behind it and one that names another turn's checkpoint, and refuses a post into another account's thread", async () => {
        const { device, threadId } = await readySession();

        await post(device, threadId, "turn-0", 0, [{ kind: "turn_start", text: "p" }, after(9), { kind: "turn_end", reason: "finished" }]);
        expect(await rows("acpCheckpoints")).toHaveLength(0);

        await recordedTurn(device, threadId, 1);
        await post(device, threadId, "turn-2", 0, [{ kind: "turn_start", text: "q" }, after(1, { fileCount: 99 })]);
        expect((await rows("acpCheckpoints"))[0]?.after).toEqual({ fileCount: 4, status: "recorded" });

        const stranger = await insertUser();
        const other = await pairedDevice(stranger);

        await expect(post(other, threadId, "turn-3", 0, [{ kind: "turn_start", text: "r" }, before(3)], other.deviceId)).resolves.toMatchObject({
            outcome: "refused",
        });
        expect((await rows("acpCheckpoints")).map((row) => row.checkpointId)).toEqual([idOf(1)]);
    });

    it("keeps a reason it does not know as unreadable, and does not fail the turn's post for it", async () => {
        const { device, threadId } = await readySession();

        await post(device, threadId, "turn-1", 0, [
            { kind: "turn_start", text: "p" },
            before(1, { fileCount: undefined, reason: "a_reason_from_a_newer_desktop", status: "not_recorded" }),
        ]);

        expect((await rows("acpCheckpoints"))[0]?.before).toEqual({ reason: "unreadable", status: "not_recorded" });
        expect((await rows("persistentStreams", { hostTurnId: "turn-1" }))[0]?.status).toBe("pending");
        // The chunk the stream keeps carries the fixed token too, not the word the computer sent.
        expect((await rows("persistentChunks")).find((chunk) => chunk.event?.kind === "checkpoint")?.event.reason).toBe("unreadable");
    });

    it("keeps the newest hundred checkpoints of a thread: a newer one drops the oldest, with any list of paths its dry run still held", async () => {
        const { device, threadId } = await readySession();
        const [open] = await rows("acpSessions", { threadId });
        const planned = await run(
            async (ctx) =>
                await ctx.db.insert("deviceCalls", {
                    createdAt: 1,
                    deadline: Date.now() + 60_000,
                    deviceId: open?.deviceId,
                    deviceName: "Laptop",
                    envelope: "",
                    input: "",
                    output: JSON.stringify(PLANNED),
                    signature: "",
                    status: "completed",
                    taintedBy: [],
                    threadId,
                    toolName: "acp_restore",
                    userId: ownerId,
                }),
        );

        await run(async (ctx) => {
            for (let index = 1; index <= CHECKPOINTS_PER_THREAD; index += 1) {
                await ctx.db.insert("acpCheckpoints", {
                    before: { status: "recorded" },
                    capturedAt: index,
                    checkpointId: `ckpt_${String(index).padStart(40, "0")}`,
                    deviceId: open?.deviceId,
                    folderId: "f1",
                    messageId: `m${String(index)}`,
                    sessionId: open?._id,
                    state: "ready",
                    threadId,
                    turnId: `old-${String(index)}`,
                    userId: ownerId,
                    ...(index === 1 && { planCallId: planned }),
                });
            }
        });

        await post(device, threadId, "turn-1", 0, [{ kind: "turn_start", text: "p" }, before(1)]);

        const kept = await rows("acpCheckpoints", { threadId });

        expect(kept).toHaveLength(CHECKPOINTS_PER_THREAD);
        expect(kept.some((row) => row.capturedAt === 1)).toBe(false);
        expect(kept.some((row) => row.checkpointId === idOf(1))).toBe(true);
        expect((await callRow(planned as string)).output).toBe("");
    });

    it("names one checkpoint for a prompt: a second id for the same turn writes no row", async () => {
        const { device, threadId } = await readySession();

        await post(device, threadId, "turn-1", 0, [{ kind: "turn_start", text: "p" }, before(1), before(2)]);

        expect((await rows("acpCheckpoints")).map((row) => row.checkpointId)).toEqual([idOf(1)]);
    });

    it("refuses an id that is not a checkpoint id, so a path or a tree id cannot ride in it", async () => {
        const { device, threadId } = await readySession();

        await expect(post(device, threadId, "turn-1", 0, [{ kind: "turn_start", text: "p" }, before(1, { id: "src/secret.ts" })])).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.events"),
        });
        expect(await rows("acpCheckpoints")).toHaveLength(0);
    });
});

describe("listHostCheckpoints", () => {
    const list = async (threadId: string, userId = ownerId) =>
        (await as(userId).query(checkpoints.listHostCheckpoints as never, { threadId } as never)) as { capable: boolean; checkpoints: Row[] };

    it("lists the thread's checkpoints with what the controls may offer, and never the id the computer names one by", async () => {
        const { device, threadId } = await readySession();
        const first = await recordedTurn(device, threadId, 1);

        await recordedTurn(device, threadId, 2);

        const listed = await list(threadId);

        expect(listed.capable).toBe(true);
        expect(listed.checkpoints.map((row) => row.messageId)).toContain(first.messageId);
        expect(listed.checkpoints[0]).toMatchObject({ before: { status: "recorded" }, canEdit: true, restorable: true, state: "ready" });
        expect(JSON.stringify(listed)).not.toContain("ckpt_");
    });

    it("offers no restore from a state that was not recorded, from a checkpoint past its 30 days, or on a computer that cannot restore", async () => {
        const { device, threadId } = await readySession();

        await post(device, threadId, "turn-1", 0, [
            { kind: "turn_start", text: "p" },
            before(1, { reason: "git_missing", status: "not_recorded" }),
            { kind: "turn_end", reason: "finished" },
        ]);
        await recordedTurn(device, threadId, 2);
        await run(async (ctx) => {
            const [old] = (await ctx.db.acpCheckpoints.findMany({ where: { checkpointId: idOf(2) } })).page;

            await ctx.db.patch("acpCheckpoints", old._id, { capturedAt: Date.now() - CHECKPOINT_KEEP_MS - 1000 });
        });

        const listed = await list(threadId);

        expect(listed.checkpoints.every((row) => !row.restorable)).toBe(true);
        expect(listed.checkpoints.find((row) => row.before.status === "recorded")?.state).toBe("expired");

        const old = await readySession(MIN_CHECKPOINT_PROTOCOL - 1);

        await recordedTurn(old.device, old.threadId, 3);
        expect(await list(old.threadId)).toMatchObject({ capable: false });
    });

    it("answers a stranger, a locked chat and an impersonating admin with nothing", async () => {
        const { device, threadId } = await readySession();

        await recordedTurn(device, threadId, 1);
        expect((await list(threadId, await insertUser())).checkpoints).toEqual([]);

        impersonation.by = "admin-1";

        try {
            expect((await list(threadId)).checkpoints).toEqual([]);
        } finally {
            impersonation.by = null;
        }

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        expect((await list(threadId)).checkpoints).toEqual([]);
    });
});

describe("planHostRestore and applyHostRestore", () => {
    it("queue a signed acp_restore that names ids and the ticked rows only, never a path", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);
        const result = (await plan(threadId, messageId)) as Row;

        expect(result).toMatchObject({ sent: true });

        const [dry] = await restoreCalls();
        const envelope = JSON.parse(dry?.envelope as string) as Row;

        expect(envelope).toMatchObject({ deviceId: device.deviceId, threadTitle: "", tool: "acp_restore" });
        expect(envelope.input).toEqual({ checkpointId: idOf(1), dryRun: true, folderId: "f1" });
        expect((await rows("acpCheckpoints"))[0]?.planCallId).toBe(result.callId);

        await answerPlan(device, result.callId);

        const applied = (await apply(threadId, messageId, { selected: [2, 0] })) as Row;
        const [, second] = (await restoreCalls()).toSorted((a, b) => a.createdAt - b.createdAt);

        expect(applied).toMatchObject({ sent: true });
        expect((JSON.parse(second?.envelope as string) as Row).input).toEqual({
            checkpointId: idOf(1),
            dryRun: false,
            folderId: "f1",
            planToken: TOKEN,
            selected: [0, 2],
        });
    });

    it("sends a worktree thread's id, and only when the session has one", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);

        await run(async (ctx) => {
            const [row] = (await ctx.db.acpCheckpoints.findMany({ where: { threadId } })).page;
            const [open] = (await ctx.db.acpSessions.findMany({ where: { threadId } })).page;

            await ctx.db.patch("acpCheckpoints", row._id, { worktreeId: "0a1b2c3d" });
            await ctx.db.patch("acpSessions", open._id, { worktreeId: "0a1b2c3d" });
        });
        await plan(threadId, messageId);

        const [call] = await restoreCalls();

        expect((JSON.parse(call?.envelope as string) as Row).input).toEqual({ checkpointId: idOf(1), dryRun: true, folderId: "f1", worktreeId: "0a1b2c3d" });
    });

    it("is the owner's alone: a stranger's thread, a thread that is no host thread and a locked chat queue nothing", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);

        await expect(plan(threadId, messageId, await insertUser())).rejects.toThrow(NOT_FOUND);

        const plain = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Chat", userId: ownerId }));

        await expect(plan(plain, messageId)).rejects.toThrow(NOT_FOUND);

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        await expect(plan(threadId, messageId)).rejects.toThrow("Unlock this chat");
        expect(await restoreCalls()).toHaveLength(0);
    });

    it("refuses a session an admin is impersonating", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);

        impersonation.by = "admin-1";

        try {
            await expect(plan(threadId, messageId)).rejects.toThrow("while impersonating");
        } finally {
            impersonation.by = null;
        }

        expect(await restoreCalls()).toHaveLength(0);
    });

    it.each([
        ["a computer that reports an older protocol", () => MIN_CHECKPOINT_PROTOCOL - 1, "outdated"],
        ["a computer that reports no protocol", () => null, "outdated"],
    ])("sends nothing to %s", async (_name, protocol, reason) => {
        const { device, threadId } = await readySession(protocol());
        const { messageId } = await recordedTurn(device, threadId, 1);

        await expect(plan(threadId, messageId)).resolves.toEqual({ reason, sent: false });
        expect(await restoreCalls()).toHaveLength(0);
    });

    it.each([
        ["a server over SSH", { viaDeviceId: "any" }],
        ["a machine paired by code", { transport: "headless" }],
    ])("sends nothing to %s", async (_name, fields) => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, fields));
        await expect(plan(threadId, messageId)).resolves.toEqual({ reason: "unpaired", sent: false });
        expect(await restoreCalls()).toHaveLength(0);
    });

    it("refuses a prompt with no checkpoint, one not recorded, one past 30 days, one of another folder and an apply with no plan or a bad token", async () => {
        const { device, threadId } = await readySession();
        const turn = await recordedTurn(device, threadId, 1);

        await expect(plan(threadId, "nothing")).resolves.toEqual({ reason: "no_checkpoint", sent: false });
        await expect(apply(threadId, turn.messageId)).resolves.toEqual({ reason: "invalid", sent: false });

        await post(device, threadId, "turn-2", 0, [
            { kind: "turn_start", text: "p" },
            before(2, { reason: "unreadable", status: "not_recorded" }),
            { kind: "turn_end", reason: "finished" },
        ]);

        const [unrecorded] = await rows("persistentStreams", { hostTurnId: "turn-2" });

        await expect(plan(threadId, unrecorded?.messageId as string)).resolves.toEqual({ reason: "not_recorded", sent: false });

        for (const bad of [{ planToken: "x" }, { selected: [0, 0] }, { selected: [200] }, { selected: [-1] }, { selected: [1.5] }]) {
            await expect(apply(threadId, turn.messageId, bad)).resolves.toEqual({ reason: "invalid", sent: false });
        }

        await run(async (ctx) => {
            const [row] = (await ctx.db.acpCheckpoints.findMany({ where: { checkpointId: idOf(1) } })).page;

            await ctx.db.patch("acpCheckpoints", row._id, { folderId: "other" });
        });
        await expect(plan(threadId, turn.messageId)).resolves.toEqual({ reason: "moved", sent: false });

        await run(async (ctx) => {
            const [row] = (await ctx.db.acpCheckpoints.findMany({ where: { checkpointId: idOf(1) } })).page;

            await ctx.db.patch("acpCheckpoints", row._id, { capturedAt: Date.now() - CHECKPOINT_KEEP_MS - 1000, folderId: "f1" });
        });
        await expect(plan(threadId, turn.messageId)).resolves.toEqual({ reason: "expired", sent: false });
        expect(await restoreCalls()).toHaveLength(0);
    });
});

describe("the list of paths", () => {
    let turns = 10;

    const planned = async () => {
        const { device, threadId } = await readySession();

        turns += 1;

        const { messageId } = await recordedTurn(device, threadId, turns);
        const { callId } = (await plan(threadId, messageId)) as { callId: string };

        return { callId, device, messageId, threadId };
    };

    it("drops the work a switch would carry once files are to be put back, and not for a dry run", async () => {
        const { callId, device, messageId, threadId } = await planned();

        await answerPlan(device, callId);

        const { _id } = await session(threadId);
        const checkpoint = {
            capturedAt: 1,
            entries: [{ status: "done", title: "Add the table" }],
            lastChecks: [],
            promptMessageId: messageId,
            summaryEpoch: 0,
        };

        await run(async (ctx) => await ctx.db.patch("acpSessions", _id, { checkpoint }));

        const carried = async () => {
            const state = (await session(threadId)) as never;

            return await run(async (ctx) => {
                const thread = await ctx.db.get("threads", threadId);
                const message = await ctx.db.get("messages", messageId);

                return await workStateOfSession(ctx, thread, state, message);
            });
        };

        const again = (await plan(threadId, messageId)) as { callId: string };

        // A dry run that is still open changes no file, so it holds nothing back.
        expect(await carried()).toBeDefined();
        await answerPlan(device, again.callId);
        const applied = (await apply(threadId, messageId)) as { callId: string };

        expect((await session(threadId)).checkpoint).toBeUndefined();

        // A turn typed on the computer while the restore waits writes it again: not carried while the restore is open, gone when it ends.
        await run(async (ctx) => await ctx.db.patch("acpSessions", _id, { checkpoint }));

        expect(await carried()).toBeUndefined();
        await answer(device, applied.callId, { output: JSON.stringify({ phrase: "restore_refused" }), status: "completed" });
        expect((await session(threadId)).checkpoint).toBeUndefined();
    });

    it("is kept by a dry run that answered, read through a query, and blanked when the client acknowledges it", async () => {
        const { callId, device, threadId } = await planned();

        await answerPlan(device, callId);

        expect((await callRow(callId)).output).toContain(PATH);
        expect(await readPlan(threadId, callId)).toEqual({ paths: PLANNED.paths, state: "planned", token: TOKEN });
        // Read again: a query takes nothing away.
        expect((await readPlan(threadId, callId)).state).toBe("planned");

        await acknowledge(threadId, callId);

        expect((await callRow(callId)).output).toBe("");
        expect(await readPlan(threadId, callId)).toEqual({ state: "cleared" });
        expect(await everything()).not.toContain(PATH);
    });

    it("is blanked ten minutes after the answer by a job the answer schedules, when nobody acknowledged it", async () => {
        const { callId, device, threadId } = await planned();

        await answerPlan(device, callId);

        const jobs = harness.scheduler
            .list()
            .filter((job: Row) => (job.args as Row).callId === callId && job.scheduledFor - job.enqueuedAt === RESTORE_PLAN_KEEP_MS);

        expect(jobs).toHaveLength(1);
        expect((await callRow(callId)).output).toContain(PATH);

        await run(async (ctx) => await ctx.runMutation(checkpoints.clearRestorePlan, { callId } as never));

        expect((await callRow(callId)).output).toBe("");
        expect((await readPlan(threadId, callId)).state).toBe("cleared");
        expect(await everything()).not.toContain(PATH);
    });

    it("is never kept for a dry run that failed", async () => {
        const failed = await planned();

        await answer(failed.device, failed.callId, { error: "boom", output: JSON.stringify(PLANNED), status: "failed" });
        expect((await callRow(failed.callId)).output).toBe("");
        expect((await readPlan(failed.threadId, failed.callId)).state).toBe("failed");
        expect(await everything()).not.toContain(PATH);
    });

    it.each([
        ["a key the closed shape does not have", { ...PLANNED, extra: PATH }],
        ["a path that climbs out", { ...PLANNED, paths: [{ conflict: false, edited: false, op: "restore", path: "../outside" }] }],
        ["a token that is no hash", { ...PLANNED, token: "short" }],
        ["a plan with no list", { phrase: "planned" }],
        ["a list on a finished restore", { paths: PLANNED.paths, phrase: "restored" }],
        ["a phrase the list does not have", { phrase: "invented" }],
    ])("is never kept for a dry run that answered with %s", async (_name, document) => {
        const next = await planned();

        await answerPlan(next.device, next.callId, document);
        expect((await callRow(next.callId)).output).toBe("");
        expect(["cleared", "refused"]).toContain((await readPlan(next.threadId, next.callId)).state);
        expect(await everything()).not.toContain(PATH);
    });

    it("keeps only the phrase of a dry run the computer refused, and says it as the fixed phrase", async () => {
        const { callId, device, threadId } = await planned();

        await answerPlan(device, callId, { phrase: "too_many" });
        expect(await readPlan(threadId, callId)).toEqual({ phrase: "too_many", state: "refused" });
    });

    it("is never held by an apply, which keeps only its phrase and counts, on its checkpoint and on its own call, and marks the agent's notice", async () => {
        const { callId: planId, device, messageId, threadId } = await planned();

        await answerPlan(device, planId);

        const { callId } = (await apply(threadId, messageId)) as { callId: string };

        await answer(device, callId, { output: JSON.stringify({ counts: { restored: 3, skipped: 1 }, phrase: "restored" }), status: "completed" });

        const [row] = await rows("acpCheckpoints");

        expect(JSON.parse((await callRow(callId)).output as string)).toEqual({ counts: { restored: 3, skipped: 1 }, phrase: "restored" });
        expect(row).toMatchObject({ lastRestore: { counts: { restored: 3, skipped: 1 }, phrase: "restored" }, state: "restored" });
        expect((await session(threadId)).restoreNoticePending).toBe(true);
        expect(
            harness.scheduler.list().filter((job: Row) => (job.args as Row).callId === callId && job.scheduledFor - job.enqueuedAt === RESTORE_PLAN_KEEP_MS),
        ).toHaveLength(0);
    });

    it("records a restore the computer refused, or answered with anything but the closed document, by its phrase, and leaves the agent's notice off", async () => {
        const { callId: planId, device, messageId, threadId } = await planned();

        await answerPlan(device, planId);

        const refused = (await apply(threadId, messageId)) as { callId: string };

        await answer(device, refused.callId, { output: JSON.stringify({ phrase: "folder_changed" }), status: "completed" });
        expect((await rows("acpCheckpoints"))[0]?.lastRestore).toMatchObject({ phrase: "folder_changed" });

        const garbled = (await apply(threadId, messageId)) as { callId: string };

        await answer(device, garbled.callId, { output: JSON.stringify({ paths: [{ path: PATH }], phrase: "restored" }), status: "completed" });
        expect((await rows("acpCheckpoints"))[0]?.lastRestore).toMatchObject({ phrase: "failed" });
        expect((await callRow(garbled.callId)).output).toBe("");
        expect((await rows("acpCheckpoints"))[0]?.state).toBe("ready");
        expect((await session(threadId)).restoreNoticePending).toBeUndefined();

        // Nothing but the dry run's own unread list held the path, and acknowledging it takes it away.
        await acknowledge(threadId, planId);
        expect(await everything()).not.toContain(PATH);
    });

    it("records a restore the computer never answered as unanswered", async () => {
        const { callId: planId, device, messageId, threadId } = await planned();

        await answerPlan(device, planId);

        const silent = (await apply(threadId, messageId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("deviceCalls", silent.callId, { createdAt: 0, deadline: 1 }));
        await run(async (ctx) => await ctx.runMutation(calls.checkAcpCall, { callId: silent.callId } as never));
        expect((await rows("acpCheckpoints"))[0]?.lastRestore).toMatchObject({ phrase: "no_answer" });
    });

    it("records the phrase the computer refused an apply with, and any other refusal as a failure", async () => {
        const { callId: planId, device, messageId, threadId } = await planned();

        await answerPlan(device, planId);

        const refused = (await apply(threadId, messageId)) as { callId: string };

        await answer(device, refused.callId, { error: "refused: not_enabled", status: "failed" });
        expect((await rows("acpCheckpoints"))[0]?.lastRestore).toMatchObject({ phrase: "not_enabled" });

        const other = (await apply(threadId, messageId)) as { callId: string };

        await answer(device, other.callId, { error: "something the list does not have", status: "failed" });
        expect((await rows("acpCheckpoints"))[0]?.lastRestore).toMatchObject({ phrase: "failed" });
    });

    it("is not kept when the thread was deleted before the computer answered", async () => {
        const { callId, device, threadId } = await planned();

        await claim(device, callId);
        await run(async (ctx) => await ctx.runMutation(deleteSessionsOfThread, { threadId } as never));
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { deleted: true }));
        await complete(device, callId, { output: JSON.stringify(PLANNED), status: "completed" });

        expect((await callRow(callId)).output).toBe("");
        expect(await everything()).not.toContain(PATH);
    });

    it("does not count a failed call as a restore because its reason says so", async () => {
        const { callId: planId, device, messageId, threadId } = await planned();

        await answerPlan(device, planId);

        for (const reason of ["restored", "partly_restored"]) {
            const { callId } = (await apply(threadId, messageId)) as { callId: string };

            await answer(device, callId, { error: reason, status: "failed" });
        }

        expect((await rows("acpCheckpoints"))[0]).toMatchObject({ lastRestore: { phrase: "failed" }, state: "ready" });
        expect((await session(threadId)).restoreNoticePending).toBeUndefined();
    });

    it("still marks the agent's notice when the checkpoint was dropped by retention before the answer came", async () => {
        const { callId: planId, device, messageId, threadId } = await planned();

        await answerPlan(device, planId);

        const { callId } = (await apply(threadId, messageId)) as { callId: string };

        await claim(device, callId);
        await run(async (ctx) => {
            const [row] = (await ctx.db.acpCheckpoints.findMany({ where: { threadId } })).page;

            await ctx.db.delete("acpCheckpoints", row._id);
        });
        await complete(device, callId, { output: JSON.stringify({ counts: { restored: 1, skipped: 0 }, phrase: "restored" }), status: "completed" });

        expect((await session(threadId)).restoreNoticePending).toBe(true);
    });

    it("keeps no text the computer signed as a reason beyond the fixed phrase: a path in an error is never stored, listed or exported", async () => {
        const { callId, device, threadId } = await planned();

        await answer(device, callId, { error: `could not read ${PATH}`, status: "failed" });

        expect((await callRow(callId)).error).toBe("failed");
        expect(await readPlan(threadId, callId)).toEqual({ phrase: "failed", state: "failed" });
        expect(await everything()).not.toContain(PATH);

        const listed = (await as(ownerId).query(devices.listDeviceCalls as never, {} as never)) as Row[];
        const exported = await run(async (ctx) => await ctx.runQuery(devicesGdpr.collectDevicesForExport, { userId: ownerId } as never));

        expect(JSON.stringify(listed)).not.toContain(PATH);
        expect(JSON.stringify(exported)).not.toContain(PATH);
    });

    it("reads back what each apply did by its own call, whatever a later apply left on the checkpoint", async () => {
        const { callId: planId, device, messageId, threadId } = await planned();

        await answerPlan(device, planId);

        const first = (await apply(threadId, messageId)) as { callId: string };

        await answer(device, first.callId, { output: JSON.stringify({ counts: { restored: 3, skipped: 1 }, phrase: "restored" }), status: "completed" });

        const second = (await apply(threadId, messageId)) as { callId: string };

        await answer(device, second.callId, { output: JSON.stringify({ phrase: "folder_changed" }), status: "completed" });

        expect(await readPlan(threadId, first.callId)).toEqual({ counts: { restored: 3, skipped: 1 }, phrase: "restored", state: "done" });
        expect(await readPlan(threadId, second.callId)).toEqual({ phrase: "folder_changed", state: "refused" });
        expect((await rows("acpCheckpoints"))[0]?.lastRestore).toMatchObject({ phrase: "folder_changed" });
    });

    it("is blanked when the computer is removed, though the call is no longer open", async () => {
        const { callId, device } = await planned();

        await answerPlan(device, callId);
        expect((await callRow(callId)).output).toContain(PATH);

        await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: device.deviceId } as never);

        expect((await callRow(callId)).output).toBe("");
        expect(await everything()).not.toContain(PATH);
    });

    it("is blanked when the thread is deleted for good", async () => {
        const { callId, device, threadId } = await planned();

        await answerPlan(device, callId);
        await run(async (ctx) => await ctx.runMutation(deleteSessionsOfThread, { threadId } as never));

        expect((await callRow(callId)).output).toBe("");
        expect(await rows("acpCheckpoints")).toHaveLength(0);
    });

    it("is read by no one but the owner, and not while an admin acts as them or the chat is locked", async () => {
        const { callId, device, threadId } = await planned();

        await answerPlan(device, callId);
        expect(await readPlan(threadId, callId, await insertUser())).toEqual({ state: "unknown" });

        impersonation.by = "admin-1";

        try {
            expect(await readPlan(threadId, callId)).toEqual({ state: "unknown" });
        } finally {
            impersonation.by = null;
        }

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        expect(await readPlan(threadId, callId)).toEqual({ state: "unknown" });
        // A stranger's acknowledgement blanks nothing of the owner's.
        await acknowledge(threadId, callId, await insertUser());
        expect((await callRow(callId)).output).toContain(PATH);
    });

    it("never shows in the audit list or the data export, whoever asks, while it is held", async () => {
        const { callId, device } = await planned();

        await answerPlan(device, callId);
        expect((await callRow(callId)).output).toContain(PATH);

        const listed = (await as(ownerId).query(devices.listDeviceCalls as never, {} as never)) as Row[];
        const exported = await run(async (ctx) => await ctx.runQuery(devicesGdpr.collectDevicesForExport, { userId: ownerId } as never));

        expect(JSON.stringify(listed)).not.toContain(PATH);
        expect(JSON.stringify(exported)).not.toContain(PATH);
    });

    it("is not held by the call's own error text, which is the computer's refusal and nothing of the chat", async () => {
        const { callId, device, threadId } = await planned();

        await answer(device, callId, { error: "refused: not_enabled", status: "failed" });
        expect(await readPlan(threadId, callId)).toEqual({ phrase: "not_enabled", state: "failed" });
    });
});

describe("what runs beside a restore", () => {
    it("never starts while a turn is running, a commit is open or another restore is open", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);

        await post(device, threadId, "turn-2", 0, [{ kind: "turn_start", text: "running" }]);
        await expect(plan(threadId, messageId)).resolves.toEqual({ reason: "busy", sent: false });

        await post(device, threadId, "turn-2", 1, [{ kind: "turn_end", reason: "finished" }]);

        const committed = await as(ownerId).mutation(commit.commitAndPush as never, { message: "fix: x", paths: ["a.ts"], threadId } as never);

        expect(committed).toMatchObject({ sent: true });
        await expect(plan(threadId, messageId)).resolves.toEqual({ reason: "busy", sent: false });

        await run(async (ctx) => await ctx.db.patch("deviceCalls", (committed as Row).callId, { status: "failed" }));

        await expect(plan(threadId, messageId)).resolves.toMatchObject({ sent: true });
        await expect(plan(threadId, messageId)).resolves.toEqual({ reason: "busy", sent: false });
        expect(await restoreCalls()).toHaveLength(1);
    });

    it("holds off a commit and a send while one is open", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);

        await plan(threadId, messageId);

        await expect(as(ownerId).mutation(commit.commitAndPush as never, { message: "fix: x", paths: ["a.ts"], threadId } as never)).resolves.toEqual({
            reason: "busy",
            sent: false,
        });
        await expect(
            run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId: "r1", text: "go", threadId, userId: ownerId } as never)),
        ).resolves.toEqual({
            outcome: "busy",
        });
        expect(await rows("deviceCalls", { toolName: "acp_send" })).toHaveLength(0);
    });

    it("is judged again when the computer first takes it: a computer that now reports an older protocol is handed nothing", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);
        const { callId } = (await plan(threadId, messageId)) as { callId: string };
        const payload = JSON.stringify({
            acpOffers: [OFFER],
            deviceId: device.deviceId,
            issuedAt: Date.now() + 5000,
            kind: "manifest",
            protocol: MIN_CHECKPOINT_PROTOCOL - 1,
            tools: [],
            v: 1,
        });

        await as(ownerId).mutation(
            devices.updateDeviceManifest as never,
            { deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "manifest", payload) } as never,
        );

        expect(await claim(device, callId)).toEqual({ claimed: false });
        expect(await callRow(callId)).toMatchObject({ error: OUTDATED_NOTICE, status: "failed" });
    });

    it("is judged again when the computer first takes it: a chat locked since ends the call and nothing is handed out", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);
        const { callId } = (await plan(threadId, messageId)) as { callId: string };

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        expect(await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never)).toEqual({ claimed: false });
        expect(await callRow(callId)).toMatchObject({ error: RESTORE_LOCKED_REASON, status: "failed" });
    });

    it("is judged again when the computer first takes it: a turn that began meanwhile ends the call and nothing is handed out", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);
        const { callId } = (await plan(threadId, messageId)) as { callId: string };

        // A prompt typed on the computer is not held by the send guard: its turn starts after the restore was queued.
        await post(device, threadId, "turn-2", 0, [{ kind: "turn_start", text: "typed there" }]);

        const claimed = await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never);

        expect(claimed).toEqual({ claimed: false });
        expect(await callRow(callId)).toMatchObject({ status: "failed" });
        expect(await readPlan(threadId, callId)).toEqual({ phrase: "session_running", state: "failed" });
    });
});

describe("undoing one block of a turn's diff", () => {
    const BLOCK = "c".repeat(64);
    const OTHER = "d".repeat(64);
    const RESTORED = { counts: { restored: 1, skipped: 0 }, phrase: "restored" };

    const undo = async (threadId: string, messageId: string, extra: Row = {}, userId = ownerId) =>
        (await as(userId).mutation(checkpoints.undoHostBlock as never, { block: BLOCK, messageId, redo: false, threadId, ...extra } as never)) as {
            callId: string;
            reason?: string;
            sent: boolean;
        };
    const finish = async (device: Device, callId: string, document: unknown = RESTORED) =>
        await answer(device, callId, { output: JSON.stringify(document), status: "completed" });
    const listed = async (threadId: string) =>
        ((await as(ownerId).query(checkpoints.listHostCheckpoints as never, { threadId } as never)) as { checkpoints: Row[] }).checkpoints[0] as Row;
    let manifests = 0;
    /** The computer's app is replaced by one that does, or does not, say it takes a block. */
    const reports = async (device: Device, takesBlocks: boolean) => {
        manifests += 1;

        const payload = JSON.stringify({
            acpOffers: [OFFER],
            deviceId: device.deviceId,
            issuedAt: Date.now() + 5000 + manifests,
            kind: "manifest",
            protocol: MIN_CHECKPOINT_PROTOCOL,
            tools: [],
            v: 1,
            ...(takesBlocks && { acpBlockUndo: true }),
        });

        await as(ownerId).mutation(
            devices.updateDeviceManifest as never,
            { deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "manifest", payload) } as never,
        );
    };
    const ready = async (takesBlocks = true) => {
        const { device, threadId } = await readySession();
        const turn = await recordedTurn(device, threadId, 1);

        await reports(device, takesBlocks);

        return { ...turn, device, threadId };
    };

    it("signs ids and the block's fingerprint, never a path or a plan", async () => {
        const { checkpointId, messageId, threadId } = await ready();

        await expect(undo(threadId, messageId)).resolves.toMatchObject({ sent: true });

        const [call] = await restoreCalls();

        expect(JSON.parse((call as Row).input as string)).toStrictEqual({ block: BLOCK, checkpointId, dryRun: false, folderId: "f1" });
    });

    it("is not offered to, and never sent to, a computer that cannot compare the file itself", async () => {
        const { messageId, threadId } = await ready(false);

        expect(await listed(threadId)).toMatchObject({ restorable: true });
        expect(await listed(threadId)).not.toHaveProperty("blocks");
        await expect(undo(threadId, messageId)).resolves.toEqual({ reason: "outdated", sent: false });
        expect(await restoreCalls()).toHaveLength(0);
    });

    it.each(["at a first claim", "when the same window asks again", "after the lease lapsed"] as const)("is handed to no older app %s", async (when) => {
        const { device, messageId, threadId } = await ready();
        const { callId } = await undo(threadId, messageId);
        const take = async (claimId: string) =>
            await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId, deviceId: device.deviceId } as never);

        if (when !== "at a first claim") {
            expect(await take("window-1")).toEqual({ claimed: true });
        }

        if (when === "after the lease lapsed") {
            await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { status: "pending" }));
        }

        await reports(device, false);

        expect(await take(when === "after the lease lapsed" ? "window-2" : "window-1")).toEqual({ claimed: false });
        expect(await callRow(callId)).toMatchObject({ error: OUTDATED_NOTICE, status: "failed" });
    });

    it("refuses another person, a fingerprint that is none, and a turn whose end was not recorded", async () => {
        const { device, messageId, threadId } = await ready();

        await expect(undo(threadId, messageId, {}, await insertUser())).rejects.toThrow(NOT_FOUND);
        await expect(undo(threadId, messageId, { block: "src/a.ts" })).resolves.toEqual({ reason: "invalid", sent: false });

        await post(device, threadId, "turn-2", 0, [{ kind: "turn_start", text: "cut short" }, before(2), { kind: "turn_end", reason: "finished" }]);

        const [stream] = await rows("persistentStreams", { hostTurnId: "turn-2" });

        await expect(undo(threadId, stream?.messageId as string)).resolves.toEqual({ reason: "not_recorded", sent: false });
        expect(await restoreCalls()).toHaveLength(0);
    });

    it("keeps which blocks are undone, and leaves the file restore offered with no mark of a restored folder", async () => {
        const { device, messageId, threadId } = await ready();

        await finish(device, (await undo(threadId, messageId)).callId);
        await finish(device, (await undo(threadId, messageId, { block: OTHER })).callId);

        expect(await listed(threadId)).toMatchObject({ blocks: { undone: [BLOCK, OTHER] }, restorable: true, state: "ready" });
        expect(await listed(threadId)).not.toHaveProperty("lastRestore");
        expect(await session(threadId)).toMatchObject({ restoreNoticePending: true });

        await finish(device, (await undo(threadId, messageId, { redo: true })).callId);

        expect(await listed(threadId)).toMatchObject({ blocks: { undone: [OTHER] } });
    });

    it("records nothing for a file that changed, and forgets the blocks once the folder's files are restored", async () => {
        const { device, messageId, threadId } = await ready();
        const refused = await undo(threadId, messageId);

        await answer(device, refused.callId, { error: "refused: folder_changed", status: "failed" });

        expect(await listed(threadId)).toMatchObject({ blocks: { undone: [] } });
        expect(await readPlan(threadId, refused.callId)).toEqual({ phrase: "folder_changed", state: "failed" });

        await finish(device, (await undo(threadId, messageId)).callId);
        await answerPlan(device, ((await plan(threadId, messageId)) as { callId: string }).callId);
        await finish(device, ((await apply(threadId, messageId)) as { callId: string }).callId);

        expect(await listed(threadId)).toMatchObject({ state: "restored" });
        expect(await listed(threadId)).not.toHaveProperty("blocks");
        expect((await rows("acpCheckpoints", { threadId }))[0]).toMatchObject({ undoneBlocks: [] });
    });

    it("is found by the page from a reply: the reply shares its prompt's order, and the checkpoint names the prompt", async () => {
        const { device, messageId, threadId } = await ready();

        // A turn the agent began itself opens with a divider, not a prompt: its checkpoint names the divider.
        await post(
            device,
            threadId,
            "turn-own",
            0,
            [
                { agentLabel: "Claude Code", kind: "turn_start", text: "" },
                before(2),
                { kind: "text", text: "on my own" },
                after(2),
                { kind: "turn_end", reason: "finished" },
            ],
            device.deviceId,
            { ownTurn: true },
        );

        const messages = await rows("messages", { threadId });
        const checkpointRows = await rows("acpCheckpoints", { threadId });
        const replyOf = (openerId: string) => {
            const opener = messages.find((row) => row._id === openerId) as Row;

            return messages.find((row) => row.order === opener.order && (row.message as Row | undefined)?.role === "assistant");
        };

        expect(checkpointRows.map((row) => row.messageId)).toContain(messageId);

        for (const row of checkpointRows) {
            expect(replyOf(row.messageId as string), row.checkpointId as string).toBeDefined();
        }

        expect(messages.find((row) => row._id === checkpointRows.find((found) => found.checkpointId === idOf(2))?.messageId)?.message).toMatchObject({
            role: "system",
        });
    });
});

describe("the one fixed notice", () => {
    const sendText = async (threadId: string, text: string, extra: Row = {}) =>
        await run(
            async (ctx) =>
                await ctx.runMutation(send.sendToHost, { plan: "free", requestId: crypto.randomUUID(), text, threadId, userId: ownerId, ...extra } as never),
        );

    const lastSend = async (): Promise<string> => {
        const [call] = (await rows("deviceCalls", { toolName: "acp_send" })).toSorted((a, b) => b.createdAt - a.createdAt);

        return (JSON.parse(call?.input as string) as { text: string }).text;
    };

    const restored = async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);
        const { callId } = (await plan(threadId, messageId)) as { callId: string };

        await answerPlan(device, callId);

        const applied = (await apply(threadId, messageId)) as { callId: string };

        await answer(device, applied.callId, { output: JSON.stringify({ counts: { restored: 1, skipped: 0 }, phrase: "restored" }), status: "completed" });

        return { device, threadId };
    };

    it("rides the next prompt once, ahead of the person's words, is never saved as them, and is cleared by the turn that carried it", async () => {
        const { device, threadId } = await restored();

        expect(await sendText(threadId, "carry on")).toMatchObject({ outcome: "sent" });
        expect(await lastSend()).toBe(`${RESTORE_NOTICE}\n\ncarry on`);

        const prompts = (await rows("messages", { threadId })).filter((message) => message.message?.role === "user" && message.text === "carry on");

        expect(prompts).toHaveLength(1);
        expect((await session(threadId)).restoreNoticePending).toBe(true);

        const [stream] = await rows("persistentStreams", { messageId: prompts[0]?._id });

        expect(stream?.carriesRestoreNotice).toBe(true);
        expect(stream?.carriesHandoff).toBeUndefined();

        await post(device, threadId, stream?.hostTurnId as string, 0, [{ kind: "turn_start", text: "carry on" }]);

        // The computer has the prompt, the agent has not: the notice is still owed.
        expect((await session(threadId)).restoreNoticePending).toBe(true);

        await post(device, threadId, stream?.hostTurnId as string, 1, [
            { kind: "text", text: "on it" },
            { kind: "turn_end", reason: "finished" },
        ]);

        expect((await session(threadId)).restoreNoticePending).toBe(false);
        // A notice alone is no handoff: the session's handoff mark is not set by it.
        expect((await session(threadId)).handoffSentAt).toBeUndefined();

        await sendText(threadId, "and again");
        expect(await lastSend()).toBe("and again");
    });

    it("stays owed when the prompt that carried it was received by the computer and withdrawn before the agent ran it", async () => {
        const { device, threadId } = await restored();

        await sendText(threadId, "first try");

        const [stream] = await rows("persistentStreams", { status: "pending", threadId });

        // The computer queued the prompt behind a busy turn and posted its start; the person withdrew it, and the turn ended with no agent output.
        await post(device, threadId, stream?.hostTurnId as string, 0, [
            { kind: "turn_start", text: "first try" },
            { kind: "turn_end", reason: "cancelled" },
        ]);

        expect((await session(threadId)).restoreNoticePending).toBe(true);
        expect(await sendText(threadId, "second try")).toMatchObject({ outcome: "sent" });
        expect(await lastSend()).toBe(`${RESTORE_NOTICE}\n\nsecond try`);
    });

    it("is refused with the prompt when together they pass what a call may carry, nothing is cut, and the notice stays owed", async () => {
        const { threadId } = await restored();
        const beforeSend = await rows("messages", { threadId });

        expect(await sendText(threadId, "x".repeat(32 * 1024 - 100))).toEqual({ outcome: "too_large" });
        expect(await rows("messages", { threadId })).toHaveLength(beforeSend.length);
        expect(await rows("deviceCalls", { toolName: "acp_send" })).toHaveLength(0);
        expect((await session(threadId)).restoreNoticePending).toBe(true);
    });
});

describe("an edit or a resend of an earlier prompt", () => {
    const sendFrom = async (threadId: string, fromMessageId: string, text = "edited") =>
        await run(
            async (ctx) =>
                await ctx.runMutation(send.sendToHost, {
                    fromMessageId,
                    plan: "free",
                    requestId: crypto.randomUUID(),
                    text,
                    threadId,
                    userId: ownerId,
                } as never),
        );

    it("saves the new prompt beside the chosen one, under the same parent, and makes it the leaf", async () => {
        const { device, threadId } = await readySession();
        const first = await recordedTurn(device, threadId, 1);
        const second = await recordedTurn(device, threadId, 2);

        expect(await sendFrom(threadId, second.messageId)).toMatchObject({ outcome: "sent" });

        const all = await rows("messages", { threadId });
        const edited = all.find((message) => message.text === "edited");
        const original = all.find((message) => message._id === second.messageId);

        // The original follows the first turn's reply (an implicit parent): the edit names that reply.
        const reply = all.findLast((message) => message.message?.role !== "user" && message.order < (original?.order as number));

        expect(edited?.parentMessageId).toBe(reply?._id ?? "root");
        expect(original?.text).toBe("prompt 2");
        expect((await rows("threads", { _id: threadId }))[0]?.activeLeafMessageId).toBe(edited?._id);
        expect(first.messageId).not.toBe(edited?._id);
    });

    it("puts the reply to an edited prompt on the active path and leaves the original prompt's reply off it", async () => {
        const { device, threadId } = await readySession();

        await recordedTurn(device, threadId, 1);

        const second = await recordedTurn(device, threadId, 2);

        expect(await sendFrom(threadId, second.messageId)).toMatchObject({ outcome: "sent" });

        const [stream] = await rows("persistentStreams", { status: "pending", threadId });

        await post(device, threadId, stream?.hostTurnId as string, 0, [
            { kind: "turn_start", text: "edited" },
            { kind: "text", text: "new reply" },
            { kind: "turn_end", reason: "finished" },
        ]);

        const path = await run(async (ctx) => {
            const [thread] = (await ctx.db.threads.findMany({ where: { _id: threadId } })).page;
            const leaf = await resolveLeafRow(ctx, threadId as never, thread.activeLeafMessageId);
            const walked = await walkPath(ctx, threadId as never, leaf as never, { limit: 50 });

            return walked.rows.map((message: Row) => message.text as string);
        });

        expect(path).toEqual(["new reply", "edited", "done", "prompt 1"]);
    });

    it("refuses a message that is no prompt of this thread's, and a prompt older than the newest session, and writes nothing", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);
        const reply = (await rows("messages", { threadId })).find((message) => message.message?.role !== "user");
        const sent = (await rows("deviceCalls", { toolName: "acp_send" })).length;

        expect(await sendFrom(threadId, reply?._id ?? "none")).toEqual({ outcome: "not_found" });
        expect(await sendFrom(threadId, "nothing")).toEqual({ outcome: "not_found" });

        const thread = (await rows("threads", { _id: threadId }))[0] as never;
        const newer = { _creationTime: Number.MAX_SAFE_INTEGER } as never;

        await expect(run(async (ctx) => await editTargetOf(ctx, thread, newer, messageId))).resolves.toEqual({ outcome: "earlier_session" });
        expect(await rows("deviceCalls", { toolName: "acp_send" })).toHaveLength(sent);
    });
});

describe("retention", () => {
    it("drops the rows past 30 days with the list of paths their dry run still held, and keeps the newer ones", async () => {
        const { device, threadId } = await readySession();
        const { messageId } = await recordedTurn(device, threadId, 1);

        await recordedTurn(device, threadId, 2);

        const { callId } = (await plan(threadId, messageId)) as { callId: string };

        await answerPlan(device, callId);
        await run(async (ctx) => {
            const [old] = (await ctx.db.acpCheckpoints.findMany({ where: { checkpointId: idOf(1) } })).page;

            await ctx.db.patch("acpCheckpoints", old._id, { capturedAt: Date.now() - CHECKPOINT_KEEP_MS - 1000 });
        });
        await run(async (ctx) => await ctx.runMutation(checkpoints.sweepCheckpoints, {} as never));

        expect((await rows("acpCheckpoints")).map((row) => row.checkpointId)).toEqual([idOf(2)]);
        expect((await callRow(callId)).output).toBe("");
    });
});

describe("erasure and export", () => {
    it("exports a session's checkpoints without the id the computer names one by, and erases the rows with the account's sessions", async () => {
        const { device, threadId } = await readySession();

        await recordedTurn(device, threadId, 1);

        const page = (await run(async (ctx) => await ctx.runQuery(gdpr.collectAcpSessionsForExport, { userId: ownerId } as never))) as { sessions: Row[] };
        const [exported] = page.sessions;

        expect(exported?.checkpoints).toHaveLength(1);
        expect(exported?.checkpoints[0]).toMatchObject({ before: { status: "recorded" }, state: "ready", turnId: "turn-1" });
        expect(JSON.stringify(page)).not.toContain(idOf(1));

        await run(async (ctx) => await ctx.runMutation(gdpr.deleteUserAcpSessions, { userId: ownerId } as never));
        expect(await rows("acpCheckpoints")).toHaveLength(0);
    });
});
