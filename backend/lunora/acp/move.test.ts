/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * Moving a running host chat into a worktree of its own, the backend's half (`acp/move.ts`): the plan and its list of paths, the apply and the marker that
 * holds the chat, the computer's answer, the idempotent job that switches over, the guards, and the way back. Driven through the real mutations, the
 * ingest and the device-call completion, as the computer and the web drive them.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_MOVE_PROTOCOL } from "../devices/lib/constants";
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

// Set by a test that makes the switch-over throw something that is no refusal of a start.
const switchFault = vi.hoisted(() => {
    return { error: null as Error | null };
});

vi.mock("./switch", async (importOriginal) => {
    const original = await importOriginal<typeof import("./switch")>();

    return {
        ...original,
        switchForMove: async (...args: Parameters<typeof original.switchForMove>) => {
            if (switchFault.error) {
                throw switchFault.error;
            }

            return await original.switchForMove(...args);
        },
    };
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const devices = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const { applyHostEvents } = await import("./ingest");
const { agentSwitchOf } = await import("../agent/agent-switch-logic");
const { hostFixtures } = await import("../../test/acp-host-fixtures");
const calls = await import("./calls");
const checkpoints = await import("./checkpoints");
const commit = await import("./commit");
const functions = await import("./functions");
const move = await import("./move");
const remote = await import("./remote");
const send = await import("./send");
const switchModule = await import("./switch");
const { checkForkHold } = await import("./fork-hold");
const { reserveForkHold } = await import("./lib/fork-reservation");
const { MOVE_HANDOFF_SENTENCE, MOVE_READY_BOUND_MS } = await import("./lib/move-marker");
const { agentSwitchForWire } = await import("../agent/agent-switch-logic");
const worktreeState = await import("./worktree-state");
const { recordWorktreesGone } = await import("./lib/worktree-gone");
const { endStartingSession } = await import("./lib/calls");
const { endHostThread, restoreHostThread } = await import("./lib/thread-removed");
const { sessionOfThread } = await import("./lib/sessions");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_move", move);
registerModule(registry, "acp_worktree_state", worktreeState);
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
// The id of a session the backend started (`webSessionId`): the computer finds it again by it. A chat the computer's own window started has another.
const HOST_SESSION = `web-${"1".repeat(64)}`;
const TOKEN = "a".repeat(64);
const HEX_EIGHT = /^[0-9a-f]{8}$/u;
const IMPERSONATING = /impersonating/u;
const SECRET_PATH = "src/quarterly-ledger-secret.ts";
const BRANCH = "neore/0a1b2c3d";
const COUNTS = { changed: 0, deleted: 0, new: 0 };
const TOTALS = { copied: { changed: 2, deleted: 1, new: 4 }, stays: { ...COUNTS, new: 1 } };
const PLANNED = {
    hooks: false,
    more: false,
    phrase: "planned",
    rows: [
        { change: "changed", fate: "copied", path: SECRET_PATH },
        { change: "new", fate: "stays", path: ".env", why: "secret" },
    ],
    terminals: 1,
    token: TOKEN,
    totals: TOTALS,
    unnamed: 0,
};
const READY = { branch: BRANCH, phrase: "ready", totals: TOTALS };

const fixtures = hostFixtures({ harness: () => harness, ownerId: () => ownerId });
const { as, rows, run } = fixtures;

interface Device {
    deviceId: string;
    secret: string;
}

let manifestAt = 0;

/** A paired, online computer that offers the agent and reports the protocol that answers a move. */
const pairedDevice = async (protocol: number | null = MIN_MOVE_PROTOCOL, userId = ownerId): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as Device;

    manifestAt += 1;

    const payload = JSON.stringify({
        acpOffers: [CLAUDE],
        deviceId,
        issuedAt: Date.now() + manifestAt,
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

/** A host thread whose agent is open and idle, with `turns` turns of history (none: a chat that has said nothing yet). */
const hostThread = async (device: Device, turns = 2): Promise<string> => {
    const result = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...CLAUDE, kind: "session_open" }], sessionId: HOST_SESSION }),
    );
    const threadId = result.threadId as string;
    let parent: string | undefined;

    for (let order = 0; order < turns; order += 1) {
        parent = (await addTurn(threadId, order, "user", `question ${String(order)}`, parent)) as string;
        parent = (await addTurn(threadId, order, "assistant", `answer ${String(order)}`, parent)) as string;
    }

    if (parent !== undefined) {
        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { activeLeafMessageId: parent as never }));
    }

    return threadId;
};

const sessionsOf = async (threadId: string): Promise<Row[]> => (await rows("acpSessions", { threadId })).toSorted((a, b) => a._creationTime - b._creationTime);
const newest = async (threadId: string): Promise<Row> => (await sessionsOf(threadId)).at(-1) as Row;
const callsOf = async (toolName: string): Promise<Row[]> => (await rows("deviceCalls", { toolName })).toSorted((a, b) => a._creationTime - b._creationTime);
const moveCalls = async () => await callsOf("acp_move");
// A call that ended has its input cleared.
const inputOf = (call: Row): Row => ((call.input as string) === "" ? {} : (JSON.parse(call.input as string) as Row));
const readSession = async (threadId: string) => (await as(ownerId).query(functions.getHostSession as never, { threadId } as never)) as Row | null;
const callRow = async (callId: string): Promise<Row> => (await rows("deviceCalls", { _id: callId }))[0] as Row;
const dividerOf = async (threadId: string) =>
    (await rows("messages", { threadId }))
        .map((message) => {
            return { message, part: agentSwitchOf(message) };
        })
        .find((entry) => entry.part !== undefined);

const plan = async (threadId: string, userId = ownerId) => (await as(userId).mutation(move.planHostMove as never, { threadId } as never)) as Row;
const apply = async (threadId: string, requestId = "req-1", token = TOKEN, userId = ownerId) =>
    (await as(userId).mutation(move.applyHostMove as never, { requestId, threadId, token } as never)) as Row;
const readPlan = async (threadId: string, callId: string, userId = ownerId) =>
    (await as(userId).query(move.getMovePlan as never, { callId, threadId } as never)) as Row;
const acknowledge = async (threadId: string, callId: string, userId = ownerId) =>
    await as(userId).mutation(move.acknowledgeMovePlan as never, { callId, threadId } as never);

const claim = async (device: Device, callId: string) =>
    await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never);

/** The computer's signed result of a call it already claimed. */
const complete = async (device: Device, callId: string, fields: Record<string, unknown>) => {
    const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", v: 1, ...fields });

    return (await as(ownerId).mutation(
        devices.completeDeviceCall as never,
        { callId, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
    )) as { accepted: boolean };
};

const answer = async (device: Device, callId: string, fields: Record<string, unknown>) => {
    await claim(device, callId);

    return await complete(device, callId, fields);
};

const answerReady = async (device: Device, callId: string, document: unknown = READY) =>
    await answer(device, callId, { output: JSON.stringify(document), status: "completed" });

/** Runs the switch-over job the computer's answer scheduled. */
const runJob = async (threadId: string, callId?: string, sessionId?: string) => {
    const session = await newest(threadId);
    const id = callId ?? (session.move?.callId as string);

    await run(async (ctx) => await ctx.runMutation(move.runMoveSwitch, { callId: id, sessionId: sessionId ?? session._id }));
};

/** A chat in the middle of a move: planned, applied, the computer's `ready` answer in. */
const readyMove = async (turns = 2) => {
    const device = await pairedDevice();
    const threadId = await hostThread(device, turns);
    const planned = await plan(threadId);

    await answer(device, planned.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });
    expect(await apply(threadId)).toEqual({ started: true });

    const applied = (await moveCalls()).at(-1) as Row;

    return { applied, device, threadId };
};

const sendOutcome = async (threadId: string, text = "carry on", requestId = crypto.randomUUID()) =>
    (await run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId, text, threadId, userId: ownerId }))).outcome as string;

const post = async (device: Device, hostSessionId: string, events: Row[], extra: Row = {}) =>
    await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, sessionId: hostSessionId, ...extra }));

const everything = async (): Promise<string> => {
    const tables = ["acpSessions", "deviceCalls", "persistentChunks", "persistentStreams", "messages", "threads"];

    return JSON.stringify(await Promise.all(tables.map(async (table) => await rows(table))));
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await fixtures.insertUser();
    impersonation.by = null;
    switchFault.error = null;
});

afterEach(() => {
    harness.close();
});

describe("a chat moved into its own worktree", () => {
    it("goes from the plan to the new session's first prompt, and the list of paths is gone after it was read", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const planned = await plan(threadId);

        expect(planned).toEqual({ callId: expect.any(String) });
        expect(inputOf((await moveCalls())[0] as Row)).toEqual({ mode: "plan", sessionId: HOST_SESSION });
        expect(await readPlan(threadId, planned.callId as string)).toEqual({ state: "waiting" });

        await answer(device, planned.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });

        const read = await readPlan(threadId, planned.callId as string);

        expect(read).toMatchObject({ plan: { more: false, terminals: 1, token: TOKEN, totals: TOTALS }, state: "ready" });
        expect(read.plan.rows).toEqual(PLANNED.rows);
        // A plan marks nothing: the chat goes on meanwhile.
        expect((await newest(threadId)).move).toBeUndefined();

        await acknowledge(threadId, planned.callId as string);
        expect(await readPlan(threadId, planned.callId as string)).toEqual({ state: "cleared" });
        expect(await everything()).not.toContain(SECRET_PATH);

        expect(await apply(threadId)).toEqual({ started: true });

        const [, applied] = await moveCalls();
        const worktreeId = inputOf(applied as Row).worktree.id as string;

        expect(inputOf(applied as Row)).toEqual({ mode: "apply", sessionId: HOST_SESSION, token: TOKEN, worktree: { id: worktreeId } });
        expect(worktreeId).toMatch(HEX_EIGHT);
        expect(await move.moveWorktreeIdOf(threadId as never, "req-1")).toBe(worktreeId);
        expect((await newest(threadId)).move).toMatchObject({ callId: applied?._id, state: "copying", worktreeId });
        expect(await readSession(threadId)).toMatchObject({ move: { state: "copying" } });
        expect(await moveOption(threadId)).toMatchObject({ canMove: "moving" });

        await answerReady(device, applied?._id as string);

        // The answer only records and schedules: the old session is still the chat's, the marker says it is switching.
        expect(await sessionsOf(threadId)).toHaveLength(1);
        expect(await readSession(threadId)).toMatchObject({ move: { state: "switching" } });
        expect((await newest(threadId)).move).toMatchObject({ branch: BRANCH, copied: 7, state: "ready" });

        await runJob(threadId);

        const [old, fresh] = await sessionsOf(threadId);
        const [start] = await callsOf("acp_start");

        expect(old).toMatchObject({ status: "ended" });
        expect(old?.move).toBeUndefined();
        // The same agent, computer and folder, in the worktree the computer made, with no saved session to load.
        expect(fresh).toMatchObject({ agentKey: "claude", deviceId: old?.deviceId, folderId: "f1", status: "starting", worktreeId });
        expect(fresh?.nativeSessionId).toBeUndefined();
        expect(fresh?.moveNoteId).toBeDefined();
        expect(inputOf(await ((await callsOf("acp_start")).at(-1) as Row))).toMatchObject({
            agentKey: "claude",
            folderId: "f1",
            worktree: { branch: BRANCH, id: worktreeId },
        });
        expect(start).toBeDefined();

        const divider = await dividerOf(threadId);

        expect(divider?.part).toMatchObject({ mode: "portable", move: { branch: BRANCH, copied: 7, outcome: "moved" } });
        expect(divider?.part?.handoff?.startsWith(MOVE_HANDOFF_SENTENCE)).toBe(true);
        expect(divider?.part?.handoff).toContain("question 0");
        expect(await rows("threads", { _id: threadId })).toMatchObject([{ hasHandoff: true }]);

        // The agent opens in the worktree; the prompt that follows carries the sentence and the conversation, from the web.
        await post(device, fresh?.hostSessionId as string, [{ ...CLAUDE, kind: "session_open", worktree: { branch: BRANCH } }]);
        expect(await sendOutcome(threadId, "carry on")).toBe("sent");

        const { text } = inputOf((await callsOf("acp_send")).at(-1) as Row) as { text: string };

        expect(text.startsWith(MOVE_HANDOFF_SENTENCE)).toBe(true);
        expect(text).toContain("question 0");
        expect(text.endsWith("carry on")).toBe(true);
    });

    it("hands a prompt typed on the computer the same handoff, and a chat with no history only the sentence", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device, 0);
        const planned = await plan(threadId);

        await answer(device, planned.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });
        await apply(threadId);
        await answerReady(device, (await moveCalls()).at(-1)?._id as string);
        await runJob(threadId);

        const divider = await dividerOf(threadId);

        expect(divider?.part?.handoff).toBe(MOVE_HANDOFF_SENTENCE);
        expect(divider?.part?.startMessageId).toBe(divider?.message._id);

        const fresh = await newest(threadId);

        await post(device, fresh.hostSessionId as string, [{ ...CLAUDE, kind: "session_open", worktree: { branch: BRANCH } }]);

        const held = await run(async (ctx) => await ctx.runMutation(checkForkHold, { deviceId: device.deviceId, sessionId: fresh.hostSessionId }));

        expect(held).toMatchObject({ outcome: "answered", pending: false, pendingHandoff: { text: MOVE_HANDOFF_SENTENCE } });
    });
});

describe("the plan", () => {
    it("is blanked ten minutes after the answer when nobody acknowledged it, and after a new plan", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const first = await plan(threadId);

        await answer(device, first.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });
        expect((await readPlan(threadId, first.callId as string)).state).toBe("ready");

        await run(async (ctx) => await ctx.runMutation(move.clearMovePlan, { callId: first.callId as never }));
        expect(await readPlan(threadId, first.callId as string)).toEqual({ state: "cleared" });

        const second = await plan(threadId);

        await answer(device, second.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });

        const third = await plan(threadId);

        expect((await callRow(second.callId as string)).output).toBe("");
        expect(third).toEqual({ callId: expect.any(String) });
        expect(await everything()).not.toContain(SECRET_PATH);
    });

    it.each([
        ["a refusal", { error: "changed_since", status: "failed" }],
        ["a denial", { error: "no", status: "denied" }],
        ["a document that is not the closed shape", { output: JSON.stringify({ ...PLANNED, extra: true }), status: "completed" }],
        [
            "a document with a path out of the folder",
            { output: JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "copied", path: "../x" }] }), status: "completed" },
        ],
        ["a document with an unknown phrase", { output: JSON.stringify({ phrase: "done", totals: TOTALS }), status: "completed" }],
        ["a bare accepted, as a redelivered plan signs", { output: "accepted", status: "completed" }],
    ])("keeps no list for %s", async (_what, fields) => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const planned = await plan(threadId);

        await answer(device, planned.callId as string, { output: SECRET_PATH, ...fields });

        const read = await readPlan(threadId, planned.callId as string);

        expect(read.state).toBe("failed");
        expect(vFailedReason(read)).toBeDefined();
        expect(await everything()).not.toContain(SECRET_PATH);
    });

    it("reads a bare accepted as a plan to ask for again, and an unknown refusal word as failed", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const first = await plan(threadId);

        await answer(device, first.callId as string, { output: "accepted", status: "completed" });
        expect(await readPlan(threadId, first.callId as string)).toEqual({ reason: "interrupted", state: "failed" });

        const second = await plan(threadId);

        await answer(device, second.callId as string, { error: "refused: /home/me/secret/path went wrong", status: "failed" });
        expect(await readPlan(threadId, second.callId as string)).toEqual({ reason: "failed", state: "failed" });
        expect(await everything()).not.toContain("/home/me");
    });

    it("is read by the owner alone, and a plan answered after the chat was deleted keeps none", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const stranger = await fixtures.insertUser();
        const planned = await plan(threadId);

        await answer(device, planned.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });
        expect(await readPlan(threadId, planned.callId as string, stranger)).toEqual({ state: "cleared" });
        expect(await plan(threadId, stranger)).toEqual({ reason: "not_found" });
        await acknowledge(threadId, planned.callId as string, stranger);
        expect((await callRow(planned.callId as string)).output).not.toBe("");

        impersonation.by = "admin";
        expect(await readPlan(threadId, planned.callId as string)).toEqual({ state: "cleared" });
        await expect(plan(threadId)).rejects.toThrow(IMPERSONATING);
        impersonation.by = null;

        const second = await plan(threadId);

        await claim(device, second.callId as string);
        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { deleted: true }));
        await complete(device, second.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });
        expect((await callRow(second.callId as string)).output).toBe("");
    });

    it("is blanked with its chat and with its computer", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const planned = await plan(threadId);

        await answer(device, planned.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });
        await run(async (ctx) => await endHostThread(ctx, { _id: threadId as never, runner: "host" }, Date.now()));
        expect((await callRow(planned.callId as string)).output).toBe("");

        const other = await pairedDevice();
        const second = await hostThreadOn(other);
        const secondPlan = await plan(second);

        await answer(other, secondPlan.callId as string, { output: JSON.stringify(PLANNED), status: "completed" });
        await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: other.deviceId } as never);
        expect((await callRow(secondPlan.callId as string)).output).toBe("");
        expect(await everything()).not.toContain(SECRET_PATH);
    });
});

/** A host thread on another computer, with its own session id. */
const hostThreadOn = async (device: Device): Promise<string> => {
    const result = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, {
                deviceId: device.deviceId,
                events: [{ ...CLAUDE, kind: "session_open" }],
                sessionId: `web-${"2".repeat(64)}`,
            }),
    );

    return result.threadId as string;
};

const WORD_REASONS: [string, string][] = Object.entries({
    already_in_worktree: "already_in_worktree",
    changed_since: "changed_since",
    copy_failed: "failed",
    deadline: "timed_out",
    failed: "failed",
    git_failed: "failed",
    interrupted: "interrupted",
    no_room: "no_room",
    no_thread: "failed",
    not_a_repository: "not_a_repository",
    not_enabled: "not_enabled",
    not_idle: "turn_running",
    other_chat_running: "other_chat_running",
    session_gone: "session_not_open",
    session_not_open: "session_not_open",
    too_many_changes: "too_many_changes",
    too_many_worktrees: "too_many_worktrees",
    unsafe_state: "unsafe_state",
    unsupported_platform: "unsupported_platform",
    work_running: "work_running",
    worktree_failed: "failed",
    worktree_taken: "failed",
});

const vFailedReason = (read: Row): string | undefined => read.reason as string | undefined;

describe("what refuses a plan and an apply", () => {
    const refusals: [string, (device: Device, threadId: string) => Promise<unknown>, string][] = [
        ["an archived chat", async (_d, id) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { status: "archived" })), "archived"],
        [
            "a restored session that is not open",
            async (_d, id) => await run(async (ctx) => await ctx.db.patch("acpSessions", (await newestIn(ctx, id))._id, { status: "offline" })),
            "session_not_open",
        ],
        ["a locked chat", async (_d, id) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { lockedAt: Date.now() })), "locked"],
        ["a temporary chat", async (_d, id) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { isTemporary: true })), "temporary"],
        [
            "a chat already in a worktree",
            async (_d, id) => await run(async (ctx) => await ctx.db.patch("acpSessions", (await newestIn(ctx, id))._id, { worktreeId: "0a1b2c3d" })),
            "already_in_worktree",
        ],
        [
            "an ended session",
            async (_d, id) => await run(async (ctx) => await ctx.db.patch("acpSessions", (await newestIn(ctx, id))._id, { status: "ended" })),
            "session_not_open",
        ],
        [
            "a turn running",
            async (_d, id) => await run(async (ctx) => await ctx.db.patch("acpSessions", (await newestIn(ctx, id))._id, { status: "busy" })),
            "turn_running",
        ],
        ["an offline computer", async (d) => await run(async (ctx) => await ctx.db.patch("devices", d.deviceId as never, { lastSeenAt: 1 })), "offline"],
        [
            "an app below the move protocol",
            async (d) => await run(async (ctx) => await ctx.db.patch("devices", d.deviceId as never, { hostProtocol: MIN_MOVE_PROTOCOL - 1 })),
            "outdated",
        ],
        ["a server over SSH", async (d) => await run(async (ctx) => await ctx.db.patch("devices", d.deviceId as never, { transport: "ssh" })), "unsupported"],
        [
            "an agent the computer no longer offers",
            async (d) => await run(async (ctx) => await ctx.db.patch("devices", d.deviceId as never, { acpOffers: [] })),
            "unsupported",
        ],
        [
            "an organization that does not allow agents on a computer",
            async (_d, id) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { capOrganizationId: "org-gone" })),
            "organization",
        ],
        ["a fork reservation", async (_d, id) => await run(async (ctx) => await reserveForkHold(ctx, id as never, ownerId)), "fork_running"],
        [
            "a commit on its way",
            async (d, id) =>
                await run(
                    async (ctx) =>
                        await ctx.db.insert("deviceCalls", {
                            createdAt: Date.now(),
                            deadline: Date.now() + 60_000,
                            deviceId: d.deviceId as never,
                            deviceName: "x",
                            envelope: "",
                            input: "",
                            signature: "",
                            status: "claimed",
                            taintedBy: [],
                            threadId: id as never,
                            toolName: "acp_commit",
                            userId: ownerId,
                        }),
                ),
            "work_running",
        ],
    ];

    it.each(refusals)("refuses %s with its reason, and queues and writes nothing", async (_what, setUp, reason) => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await setUp(device, threadId);

        const before = (await rows("deviceCalls")).length;

        expect(await plan(threadId)).toEqual({ reason });
        expect(await apply(threadId)).toEqual({ reason });
        expect(await rows("deviceCalls")).toHaveLength(before);
        expect((await newest(threadId)).move).toBeUndefined();
    });

    it("refuses a plain bad token without asking the computer", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        expect(await apply(threadId, "req-1", "not-a-token")).toEqual({ reason: "failed" });
        expect(await moveCalls()).toHaveLength(0);
    });

    it("sends nothing to a computer below the protocol, one that reports none, or a machine paired by code", async () => {
        for (const protocol of [MIN_MOVE_PROTOCOL - 1, null]) {
            const device = await pairedDevice(protocol);
            const threadId = await hostThreadOn(device);

            expect(await plan(threadId)).toEqual({ reason: "outdated" });
        }

        expect(await moveCalls()).toHaveLength(0);
    });
});

const newestIn = async (ctx: any, threadId: string): Promise<Row> => (await sessionOfThread(ctx, threadId as never)) as Row;

describe("the guards while a move is under way", () => {
    it("holds the chat's other actions with the reason moving", async () => {
        const { device, threadId } = await readyMove();

        expect(await sendOutcome(threadId)).toBe("moving");

        const thrown = async (action: () => Promise<unknown>): Promise<Row> => {
            try {
                await action();
            } catch (error) {
                return error as Row;
            }

            return {};
        };
        const switchError = await thrown(
            async () =>
                await run(
                    async (ctx) =>
                        await ctx.runMutation(switchModule.commitHostSwitch, {
                            clientId: "click-1",
                            target: { agentKey: "claude", folderId: "f1", hostId: device.deviceId as never, kind: "host" },
                            threadId: threadId as never,
                            userId: ownerId,
                        }),
                ),
        );
        const clearError = await thrown(
            async () =>
                await run(
                    async (ctx) => await switchModule.clearHostSessionHandler(ctx, { clientId: "clear-1", threadId: threadId as never, userId: ownerId }),
                ),
        );
        const forkError = await thrown(
            async () =>
                await run(async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "fork-1", threadId: threadId as never, userId: ownerId })),
        );

        for (const error of [switchError, clearError, forkError]) {
            expect(error.code ?? error.name).toBeDefined();
            expect(error.data).toMatchObject({ code: "MOVING", reason: "moving" });
        }

        expect(await as(ownerId).mutation(commit.commitAndPush as never, { message: "m", paths: ["a.ts"], threadId } as never)).toEqual({
            reason: "moving",
            sent: false,
        });
        expect(await as(ownerId).mutation(remote.cloneRepository as never, { repo: "https://github.com/acme/widgets", threadId } as never)).toEqual({
            reason: "moving",
            sent: false,
        });
        expect(await as(ownerId).mutation(checkpoints.planHostRestore as never, { messageId: "m1", threadId } as never)).toEqual({
            reason: "moving",
            sent: false,
        });
        expect(await plan(threadId)).toEqual({ reason: "moving" });
        expect(await apply(threadId, "req-2")).toEqual({ reason: "moving" });

        const held = await run(async (ctx) => await ctx.runMutation(checkForkHold, { deviceId: device.deviceId, sessionId: HOST_SESSION }));

        expect(held).toEqual({ outcome: "answered", pending: true });
        expect(await rows("persistentStreams", { threadId })).toHaveLength(0);
    });

    it("lets a delete and an archive through, and a deleted chat gives its marker up", async () => {
        const { applied, device, threadId } = await readyMove();

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { status: "archived" }));
        expect((await newest(threadId)).move).toMatchObject({ state: "copying" });

        await run(async (ctx) => await endHostThread(ctx, { _id: threadId as never, runner: "host" }, Date.now()));
        expect(await newest(threadId)).toMatchObject({ move: { reason: "interrupted", state: "failed" }, status: "ended" });

        // The computer's late `ready` finds a settled marker and schedules nothing.
        await answerReady(device, applied._id as string);
        expect((await newest(threadId)).move).toMatchObject({ state: "failed" });
    });

    it("stops blocking once the marker's bound has passed, though nothing wrote it", async () => {
        const { threadId } = await readyMove();
        const session = await newest(threadId);

        await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { move: { ...session.move, until: Date.now() - 1 } }));
        // The call itself is bounded by its own deadline: the computer that never answered stops holding the chat's turns when it passes.
        await run(async (ctx) => await ctx.db.patch("deviceCalls", session.move.callId as never, { deadline: Date.now() - 1 }));

        expect(await readSession(threadId)).toMatchObject({ move: { reason: "timed_out", state: "failed" } });
        expect(await sendOutcome(threadId)).toBe("sent");
    });
});

describe("how a move ends without a switch", () => {
    it.each([
        ["a refusal", { error: "changed_since", status: "failed" }, "changed_since"],
        ["a refusal the core makes first", { error: "refused: not_enabled", status: "failed" }, "not_enabled"],
        ["a word nobody knows", { error: "the folder /home/me/x is odd", status: "failed" }, "failed"],
        ["a denial", { error: "denied", status: "denied" }, "failed"],
        [
            "an answer that is not the closed shape",
            { output: JSON.stringify({ branch: "../x", phrase: "ready", totals: TOTALS }), status: "completed" },
            "failed",
        ],
        ["a bare accepted", { output: "accepted", status: "completed" }, "interrupted"],
        ["a deadline", { error: "deadline", status: "failed" }, "timed_out"],
        ["a chat that is not idle", { error: "not_idle", status: "failed" }, "turn_running"],
        ["a platform without moves", { error: "unsupported_platform", status: "failed" }, "unsupported_platform"],
        ["a session the computer did not approve", { error: "refused: not approved on this computer", status: "failed" }, "unsupported"],
        ["a session the computer lost", { error: "session_gone", status: "failed" }, "session_not_open"],
        ["a copy that failed", { error: "copy_failed", status: "failed" }, "failed"],
    ])("turns the marker to failed after %s and leaves the chat usable", async (_what, fields, reason) => {
        const { applied, device, threadId } = await readyMove();

        await answer(device, applied._id as string, fields);

        expect((await newest(threadId)).move).toMatchObject({ reason, state: "failed" });
        expect(await readSession(threadId)).toMatchObject({ move: { reason, state: "failed" } });
        expect(await sessionsOf(threadId)).toHaveLength(1);
        expect(await everything()).not.toContain("/home/me");

        // The note is kept until the next turn, which sends as usual and clears it.
        expect(await sendOutcome(threadId)).toBe("sent");
        expect((await newest(threadId)).move).toBeUndefined();
    });

    it.each(WORD_REASONS)("maps the word %s to the reason %s on the call and on the marker", async (word, reason) => {
        const { applied, device, threadId } = await readyMove();

        await answer(device, applied._id as string, { error: word, status: "failed" });
        expect((await newest(threadId)).move).toMatchObject({ reason, state: "failed" });
        expect((await callRow(applied._id as string)).error).toBe(reason);
    });

    it("keeps the mapped code on a call the relay released", async () => {
        const { applied, device, threadId } = await readyMove();

        await claim(device, applied._id as string);
        await as(ownerId).mutation(
            devices.releaseDeviceCall as never,
            { callId: applied._id, deviceId: device.deviceId, reason: "not approved on this computer" } as never,
        );
        expect((await callRow(applied._id as string)).error).toBe("unsupported");
        expect((await newest(threadId)).move).toMatchObject({ reason: "unsupported", state: "failed" });
    });

    it("turns the marker to failed when the call expired, and when its computer is revoked", async () => {
        const { applied, threadId } = await readyMove();

        await run(async (ctx) => await ctx.db.patch("deviceCalls", applied._id as never, { deadline: Date.now() - 1 }));
        await run(async (ctx) => await ctx.runMutation(calls.checkAcpCall, { callId: applied._id as never }));
        expect((await callRow(applied._id as string)).status).toBe("expired");
        expect((await newest(threadId)).move).toMatchObject({ reason: "timed_out", state: "failed" });

        const second = await readyMove();

        await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: second.device.deviceId } as never);
        expect((await newest(second.threadId)).move).toMatchObject({ reason: "interrupted", state: "failed" });
        expect((await callRow(second.applied._id as string)).status).toBe("expired");
    });

    it("does not hand an apply out for a chat that was deleted or whose marker is gone", async () => {
        const { applied, device, threadId } = await readyMove();

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { deleted: true }));
        expect(await claim(device, applied._id as string)).toEqual({ claimed: false });
        expect((await callRow(applied._id as string)).status).toBe("failed");
        expect(inputOf(await callRow(applied._id as string)).token).toBeUndefined();
        expect((await newest(threadId)).move).toMatchObject({ reason: "not_found", state: "failed" });
    });

    it("keeps a restored chat usable after a delete in the middle of a move", async () => {
        const { threadId } = await readyMove();

        await run(async (ctx) => await endHostThread(ctx, { _id: threadId as never, runner: "host" }, Date.now()));
        await run(async (ctx) => await restoreHostThread(ctx, { _id: threadId as never, runner: "host" }, Date.now()));
        expect(await sendOutcome(threadId)).not.toBe("moving");
    });
});

describe("the redelivery of an answer and of a request", () => {
    it("takes the computer's answer once, and a request id again is the same move", async () => {
        const { applied, device, threadId } = await readyMove();

        expect(await apply(threadId)).toEqual({ started: true });
        // The plan and the one apply.
        expect(await moveCalls()).toHaveLength(2);

        expect(await answerReady(device, applied._id as string)).toEqual({ accepted: true });
        expect(await complete(device, applied._id as string, { output: JSON.stringify(READY), status: "completed" })).toEqual({ accepted: false });

        await runJob(threadId);
        await runJob(threadId, applied._id as string);

        expect(await sessionsOf(threadId)).toHaveLength(2);
        expect(await callsOf("acp_start")).toHaveLength(1);
        expect((await rows("messages", { threadId })).filter((message) => agentSwitchOf(message))).toHaveLength(1);
        // After the switch the same request id is still the same move.
        expect(await apply(threadId)).toEqual({ started: true });
        expect(await moveCalls()).toHaveLength(2);
    });
});

describe("the switch-over job", () => {
    it("does nothing for a marker that is not its own, for a settled one, and for a late run", async () => {
        const { applied, device, threadId } = await readyMove();

        const copying = await newest(threadId);

        await run(async (ctx) => await ctx.runMutation(move.runMoveSwitch, { callId: applied._id as string, sessionId: copying._id }));
        expect(await sessionsOf(threadId)).toHaveLength(1);
        expect((await newest(threadId)).move).toMatchObject({ state: "copying" });

        await answerReady(device, applied._id as string);
        await runJob(threadId, "someone-elses-call");
        expect(await sessionsOf(threadId)).toHaveLength(1);

        const session = await newest(threadId);

        await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { move: { ...session.move, until: Date.now() - 1 } }));
        await runJob(threadId);
        expect((await newest(threadId)).move).toMatchObject({ reason: "timed_out", state: "failed" });
        expect(await sessionsOf(threadId)).toHaveLength(1);
    });

    it.each([
        [
            "a deleted chat",
            async (_d: Device, id: string) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { deleted: true })),
            "not_found",
        ],
        [
            "an archived chat",
            async (_d: Device, id: string) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { status: "archived" })),
            "archived",
        ],
        [
            "a chat locked meanwhile",
            async (_d: Device, id: string) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { lockedAt: Date.now() })),
            "locked",
        ],
        [
            "a chat made public meanwhile",
            async (_d: Device, id: string) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { isPublic: true })),
            "unsupported",
        ],
        [
            "a newer session",
            async (d: Device, id: string) =>
                await run(
                    async (ctx) =>
                        await ctx.db.insert("acpSessions", {
                            ...CLAUDE,
                            createdAt: Date.now(),
                            deviceId: d.deviceId as never,
                            hostSessionId: "newer",
                            status: "idle",
                            threadId: id as never,
                            updatedAt: Date.now(),
                            userId: ownerId,
                        }),
                ),
            "session_not_open",
        ],
        ["a removed computer", async (d: Device) => await run(async (ctx) => await ctx.db.delete("devices", d.deviceId as never)), "unsupported"],
        [
            "an app that fell below the protocol",
            async (d: Device) => await run(async (ctx) => await ctx.db.patch("devices", d.deviceId as never, { hostProtocol: MIN_MOVE_PROTOCOL - 1 })),
            "outdated",
        ],
        [
            "an organization that no longer allows the agent",
            async (_d: Device, id: string) => await run(async (ctx) => await ctx.db.patch("threads", id as never, { capOrganizationId: "org-gone" })),
            "organization",
        ],
    ])("gives up with the reason after %s, and starts nothing", async (_what, change, reason) => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);

        const leaving = await newest(threadId);

        await change(device, threadId);
        await runJob(threadId, applied._id as string, leaving._id as string);

        const rowsNow = await sessionsOf(threadId);
        const marked = rowsNow.find((row) => row.move !== undefined);

        expect(marked?.move).toMatchObject({ reason, state: "failed" });
        expect(await callsOf("acp_start")).toHaveLength(0);
        expect((await rows("messages", { threadId })).filter((message) => agentSwitchOf(message))).toHaveLength(0);
    });

    it("waits for a turn or an offline computer, switches when it is back, and gives up after ten minutes", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);

        // A turn typed on the computer began: the job tries again later and changes nothing.
        const session = await newest(threadId);

        await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { status: "busy" }));
        await runJob(threadId);
        expect((await newest(threadId)).move).toMatchObject({ state: "ready" });
        expect(await callsOf("acp_start")).toHaveLength(0);

        // Offline, then back.
        await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { status: "idle" }));
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt: 1 }));
        await runJob(threadId);
        expect((await newest(threadId)).move).toMatchObject({ state: "ready" });

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt: Date.now() }));
        await runJob(threadId);
        expect(await sessionsOf(threadId)).toHaveLength(2);

        // A second chat whose computer never comes back: the ten minutes from its answer are over.
        const other = await readyMove();

        await answerReady(other.device, other.applied._id as string);

        const stuck = await newest(other.threadId);

        await run(async (ctx) => await ctx.db.patch("devices", other.device.deviceId as never, { lastSeenAt: 1 }));
        await run(async (ctx) => await ctx.db.patch("acpSessions", stuck._id, { move: { ...stuck.move, until: Date.now() + 60_000 } }));
        await runJob(other.threadId);
        expect((await newest(other.threadId)).move).toMatchObject({ reason: "offline", state: "failed" });
    });

    /** The open-call budget of starts is full, so the new session's start is refused once the job writes it. */
    const fillStartBudget = async (device: Device, threadId: string) => {
        for (let index = 0; index < 3; index += 1) {
            await run(
                async (ctx) =>
                    await ctx.db.insert("deviceCalls", {
                        createdAt: Date.now(),
                        deadline: Date.now() + 60_000,
                        deviceId: device.deviceId as never,
                        deviceName: "x",
                        envelope: "",
                        input: "",
                        signature: "",
                        status: "pending",
                        taintedBy: [],
                        threadId: threadId as never,
                        toolName: "acp_start",
                        userId: ownerId,
                    }),
            );
        }
    };

    const emptyStartBudget = async () => {
        const queued = await callsOf("acp_start");

        for (const call of queued) {
            await run(async (ctx) => await ctx.db.delete("deviceCalls", call._id));
        }
    };

    it("tries again while the start is refused and the ten minutes allow, and switches once the computer takes it", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);
        await fillStartBudget(device, threadId);
        await runJob(threadId);

        // Nothing was written for the refused start: the old session is the chat's, the marker still says ready.
        expect(await sessionsOf(threadId)).toHaveLength(1);
        expect((await newest(threadId)).move).toMatchObject({ state: "ready" });
        expect((await rows("messages", { threadId })).filter((message) => agentSwitchOf(message))).toHaveLength(0);

        await emptyStartBudget();
        await runJob(threadId);
        expect(await sessionsOf(threadId)).toHaveLength(2);
    });

    it("leaves the chat usable when the computer's start is still refused after the ten minutes", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);

        // The answer came eleven minutes ago: no further try fits.
        const ready = await newest(threadId);

        await run(
            async (ctx) => await ctx.db.patch("acpSessions", ready._id, { move: { ...ready.move, until: Date.now() + MOVE_READY_BOUND_MS - 11 * 60_000 } }),
        );
        await fillStartBudget(device, threadId);
        await runJob(threadId);

        const rowsNow = await sessionsOf(threadId);

        expect(rowsNow).toHaveLength(1);
        expect(rowsNow[0]).toMatchObject({ move: { branch: BRANCH, reason: "failed", state: "failed" }, status: "idle" });
        expect(await readSession(threadId)).toMatchObject({ move: { branch: BRANCH, reason: "failed", state: "failed" } });
        expect((await rows("messages", { threadId })).filter((message) => agentSwitchOf(message))).toHaveLength(0);

        // The budget is free again: the chat sends as before.
        await emptyStartBudget();
        expect(await sendOutcome(threadId)).toBe("sent");
    });

    it("makes a marker durable at its bound, and leaves another call's marker and a settled one alone", async () => {
        const { applied, threadId } = await readyMove();
        const session = await newest(threadId);

        // Before the bound, and for another call: nothing changes.
        await run(async (ctx) => await ctx.runMutation(move.expireMove, { callId: applied._id as string, sessionId: session._id }));
        expect((await newest(threadId)).move).toMatchObject({ state: "copying" });

        await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { move: { ...session.move, until: Date.now() - 1 } }));
        await run(async (ctx) => await ctx.runMutation(move.expireMove, { callId: "another-call", sessionId: session._id }));
        expect((await newest(threadId)).move).toMatchObject({ state: "copying" });

        await run(async (ctx) => await ctx.runMutation(move.expireMove, { callId: applied._id as string, sessionId: session._id }));
        expect((await newest(threadId)).move).toMatchObject({ reason: "timed_out", state: "failed" });

        await run(async (ctx) => await ctx.runMutation(move.expireMove, { callId: applied._id as string, sessionId: session._id }));
        expect((await newest(threadId)).move).toMatchObject({ reason: "timed_out", state: "failed" });
    });
});

describe("a moved session that never opens", () => {
    const FAILURES: [string, (device: Device, threadId: string) => Promise<unknown>][] = [
        [
            "a start the computer refused or that lapsed",
            async (_d, id) => {
                const session = await newest(id);

                await run(async (ctx) => await endStartingSession(ctx, session.deviceId, session.hostSessionId as string, Date.now()));
            },
        ],
        [
            "a start that failed because the agent is signed out",
            async (d, id) => await post(d, (await newest(id)).hostSessionId, [{ code: "agent_signed_out", kind: "start_failed" }]),
        ],
        [
            "a worktree the computer could not make",
            async (d, id) => await post(d, (await newest(id)).hostSessionId, [{ kind: "worktree_failed", reason: "git could not make or read the worktree" }]),
        ],
        ["a session the computer closed before it opened", async (d, id) => await post(d, (await newest(id)).hostSessionId, [], { close: true })],
    ];

    it.each(FAILURES)("returns the chat to the project folder after %s, with the conversation and no sentence", async (_what, fail) => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);
        await runJob(threadId);

        const moved = await newest(threadId);

        expect(moved.worktreeId).toBeDefined();
        await fail(device, threadId);

        const failed = await newest(threadId);

        expect(failed).toMatchObject({ _id: moved._id, openFailed: true, reopenInFolder: true, status: "ended" });
        expect(failed.worktreeId).toBeUndefined();
        expect(failed.worktreeState).toBeUndefined();
        expect(failed.moveNoteId).toBeUndefined();

        const divider = await dividerOf(threadId);

        expect(divider?.part).toMatchObject({ move: { branch: BRANCH, outcome: "failed" } });
        expect(divider?.part?.handoff?.startsWith(MOVE_HANDOFF_SENTENCE)).toBe(false);
        expect(divider?.part?.handoff).toContain("question 0");
        expect(await readSession(threadId)).toMatchObject({ canReopen: true });

        // The whole path to the next start and the next prompt: a session in the folder itself, carrying the conversation.
        expect(await sendOutcome(threadId, "carry on")).toBe("sent");

        const starts = await callsOf("acp_start");
        const reopened = inputOf(starts.at(-1) as Row);

        expect(reopened.worktree).toBeUndefined();
        expect(await sessionsOf(threadId)).toHaveLength(3);
        expect((await newest(threadId)).worktreeId).toBeUndefined();

        const { text } = inputOf((await callsOf("acp_send")).at(-1) as Row) as { text: string };

        expect(text).toContain("question 0");
        expect(text).not.toContain(MOVE_HANDOFF_SENTENCE);
        expect(text.endsWith("carry on")).toBe(true);
    });

    it("refuses a replayed worktree report once the row forgot its worktree, and changes nothing", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);
        await runJob(threadId);

        const reason = "git could not make or read the worktree";

        await post(device, (await newest(threadId)).hostSessionId, [{ kind: "worktree_failed", reason }]);

        const before = JSON.stringify(await sessionsOf(threadId));
        const again = await post(device, (await newest(threadId)).hostSessionId, [{ kind: "worktree_failed", reason }]);

        expect(again.outcome).not.toBe("applied");
        expect(JSON.stringify(await sessionsOf(threadId))).toBe(before);
    });

    it("leaves a moved session that did open alone, and keeps the worktree for every later session", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);
        await runJob(threadId);

        const moved = await newest(threadId);

        await post(device, moved.hostSessionId, [{ ...CLAUDE, kind: "session_open", worktree: { branch: BRANCH } }]);
        await post(device, moved.hostSessionId, [], { close: true });

        const closed = await newest(threadId);

        expect(closed).toMatchObject({ status: "ended", worktreeId: moved.worktreeId });
        expect(closed.openFailed).toBeUndefined();
        expect(closed.reopenInFolder).toBeUndefined();
        expect((await dividerOf(threadId))?.part?.move?.outcome).toBe("moved");
    });
});

describe("what a move leaves alone", () => {
    it("answers moved to a file checkpoint taken before the move, and keeps the computer, agent and folder", async () => {
        const { applied, device, threadId } = await readyMove();
        const old = await newest(threadId);
        const messageId = "m-before";

        await run(
            async (ctx) =>
                await ctx.db.insert("acpCheckpoints", {
                    before: { fileCount: 1, status: "recorded" },
                    capturedAt: Date.now(),
                    checkpointId: `ckpt_${"ab".repeat(20)}`,
                    deviceId: old.deviceId,
                    folderId: old.folderId,
                    messageId,
                    sessionId: old._id,
                    state: "ready",
                    threadId: threadId as never,
                    turnId: "turn-1",
                    userId: ownerId,
                } as never),
        );
        await answerReady(device, applied._id as string);
        await runJob(threadId);

        const fresh = await newest(threadId);

        await post(device, fresh.hostSessionId, [{ ...CLAUDE, kind: "session_open", worktree: { branch: BRANCH } }]);
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { hostProtocol: 10 }));
        expect(await as(ownerId).mutation(checkpoints.planHostRestore as never, { messageId, threadId } as never)).toEqual({ reason: "moved", sent: false });
        expect(fresh).toMatchObject({ agentKey: old.agentKey, deviceId: old.deviceId, folderId: old.folderId });
    });

    it("exports the marker's outcome and no path, token or call id, and erases the chat's rows with the chat", async () => {
        const { applied, device, threadId } = await readyMove();

        await answer(device, applied._id as string, { error: "changed_since", status: "failed" });

        const exported = await run(async (ctx) => await ctx.runQuery((await import("./gdpr")).collectAcpSessionsForExport, { userId: ownerId }));

        expect(exported.sessions[0]).toMatchObject({ move: { reason: "changed_since", state: "failed" } });
        expect(JSON.stringify(exported)).not.toContain(applied._id as string);

        await run(async (ctx) => await ctx.runMutation(functions.deleteSessionsOfThread, { threadId }));
        expect(await sessionsOf(threadId)).toHaveLength(0);
    });
});

describe("what a first hand-out judges again", () => {
    it("hands an apply to a computer that fell below the protocol to nobody, and frees the chat", async () => {
        const { applied, device, threadId } = await readyMove();

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { hostProtocol: MIN_MOVE_PROTOCOL - 1 }));
        expect(await claim(device, applied._id as string)).toEqual({ claimed: false });
        expect((await newest(threadId)).move).toMatchObject({ reason: "outdated", state: "failed" });
    });

    it("hands a plan to a computer whose chat began a turn meanwhile to nobody", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const planned = await plan(threadId);

        await post(device, HOST_SESSION, [{ kind: "turn_start", text: "typed on the computer" }], { firstSeq: 0, threadId, turnId: "t1" });
        expect(await claim(device, planned.callId as string)).toEqual({ claimed: false });
        expect(await readPlan(threadId, planned.callId as string)).toEqual({ reason: "busy", state: "failed" });
    });
});

const moveOption = async (threadId: string, userId = ownerId) => (await as(userId).query(move.getMoveOption as never, { threadId } as never)) as Row | null;

describe("what getMoveOption and getHostSession say about a move", () => {
    it("offers the move to the owner of an open session in the folder, and says why it cannot be used now", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        expect(await moveOption(threadId)).toEqual({ canMove: true, remoteAllowEnds: true });
        expect(await readSession(threadId)).not.toHaveProperty("canMove");
        expect((await readSession(threadId))?.move).toBeUndefined();

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt: 1 }));
        expect(await moveOption(threadId)).toEqual({ canMove: "offline", remoteAllowEnds: false });
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { hostProtocol: MIN_MOVE_PROTOCOL - 1, lastSeenAt: Date.now() }));
        expect(await moveOption(threadId)).toMatchObject({ canMove: "outdated" });
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { hostProtocol: MIN_MOVE_PROTOCOL }));
        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { isTemporary: true }));
        expect(await moveOption(threadId)).toMatchObject({ canMove: "temporary" });
    });

    it("says unsupported_platform for a Windows computer, in the option and in the plan and the apply", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { platform: "windows" }));
        expect(await moveOption(threadId)).toMatchObject({ canMove: "unsupported_platform" });
        expect(await plan(threadId)).toEqual({ reason: "unsupported_platform" });
        expect(await apply(threadId)).toEqual({ reason: "unsupported_platform" });
        expect(await moveCalls()).toHaveLength(0);
    });

    it("says remoteAllowEnds only when the move would newly mark a chat that has a conversation", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device, 0);

        expect(await moveOption(threadId)).toEqual({ canMove: true, remoteAllowEnds: false });

        await addTurn(threadId, 0, "user", "hello");
        await run(async (ctx) => {
            const leaf = (await ctx.db.messages.findFirst({ where: { threadId } })) as Row;

            await ctx.db.patch("threads", threadId as never, { activeLeafMessageId: leaf._id });
        });
        expect(await moveOption(threadId)).toEqual({ canMove: true, remoteAllowEnds: true });

        const session = await newest(threadId);

        await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { taintedBy: ["web", "device"] }));
        expect(await moveOption(threadId)).toEqual({ canMove: true, remoteAllowEnds: false });
    });

    it("shows no action for a chat in a worktree, a server, an ended session, an admin acting as the owner, or a chat the computer's own window started", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const session = await newest(threadId);

        impersonation.by = "admin";
        expect(await moveOption(threadId)).toBeNull();
        impersonation.by = null;

        await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { worktreeId: "0a1b2c3d" }));
        expect(await moveOption(threadId)).toBeNull();
        await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { status: "ended" }));
        expect(await moveOption(threadId)).toBeNull();

        const other = await pairedDevice();
        const second = await hostThreadOn(other);

        expect(await moveOption(second)).toMatchObject({ canMove: true });
        await run(async (ctx) => await ctx.db.patch("devices", other.deviceId as never, { transport: "ssh" }));
        expect(await moveOption(second)).toBeNull();

        const own = await pairedDevice();
        const typed = await run(
            async (ctx) =>
                (
                    await ctx.runMutation(applyHostEvents, {
                        deviceId: own.deviceId,
                        events: [{ ...CLAUDE, kind: "session_open" }],
                        sessionId: "opened-in-the-window",
                    })
                ).threadId as string,
        );

        expect(await moveOption(typed)).toBeNull();
        expect(await plan(typed)).toEqual({ reason: "unsupported" });
        expect(await apply(typed)).toEqual({ reason: "unsupported" });
    });

    it("tells another account nothing", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);
        const stranger = await fixtures.insertUser();

        expect(await as(stranger).query(functions.getHostSession as never, { threadId } as never)).toBeNull();
        expect(await moveOption(threadId, stranger)).toBeNull();
    });
});

describe("what the move marks and what it does not hold", () => {
    it("signs the handoff taint when a conversation is carried, and not for a chat with nothing to carry, nor right after /clear", async () => {
        const carried = await readyMove();

        await answerReady(carried.device, carried.applied._id as string);
        await runJob(carried.threadId);
        expect((await newest(carried.threadId)).taintedBy).toEqual(expect.arrayContaining(["web", "device"]));

        const empty = await readyMove(0);

        await answerReady(empty.device, empty.applied._id as string);
        await runJob(empty.threadId);
        expect((await newest(empty.threadId)).taintedBy ?? []).toEqual([]);

        // After /clear: the new session is opened by the clear, and the chat has nothing since it to hand over.
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await run(async (ctx) => await switchModule.clearHostSessionHandler(ctx, { clientId: "clear-2", threadId: threadId as never, userId: ownerId }));

        const cleared = await newest(threadId);

        await post(device, cleared.hostSessionId as string, [{ ...CLAUDE, kind: "session_open" }]);
        await run(async (ctx) => await ctx.db.patch("acpSessions", cleared._id, { taintedBy: [] }));
        expect(await moveOption(threadId)).toEqual({ canMove: true, remoteAllowEnds: false });
        await plan(threadId);
        await answer(device, (await moveCalls()).at(-1)?._id as string, { output: JSON.stringify(PLANNED), status: "completed" });
        await apply(threadId, "req-clear");
        await answerReady(device, (await moveCalls()).at(-1)?._id as string);
        await runJob(threadId);
        expect((await newest(threadId)).taintedBy ?? []).toEqual([]);
    });

    it("does not hold a send while a plan is open, but holds it while an apply is", async () => {
        const device = await pairedDevice();
        const threadId = await hostThread(device);

        await plan(threadId);
        expect(await sendOutcome(threadId)).toBe("sent");

        const second = await readyMove();

        expect(await sendOutcome(second.threadId)).toBe("moving");
    });

    it("lets the job's own bug roll back and leave the marker to its bound, and gives up only on a refused start", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);
        switchFault.error = new TypeError("not a refusal");

        await expect(runJob(threadId)).rejects.toThrow("not a refusal");
        expect(await sessionsOf(threadId)).toHaveLength(1);
        expect((await newest(threadId)).move).toMatchObject({ state: "ready" });

        switchFault.error = null;
        await runJob(threadId);
        expect(await sessionsOf(threadId)).toHaveLength(2);
    });

    it("ends the note of a move that did not happen with a turn typed on the computer", async () => {
        const { applied, device, threadId } = await readyMove();

        await answer(device, applied._id as string, { error: "changed_since", status: "failed" });
        expect((await newest(threadId)).move).toMatchObject({ state: "failed" });
        await post(device, HOST_SESSION, [{ kind: "turn_start", text: "typed on the computer" }], { firstSeq: 0, threadId, turnId: "t9" });
        expect((await newest(threadId)).move).toBeUndefined();
    });
});

describe("the worktree a move made, to the computer's cleanup and to the reader", () => {
    const ask = async (device: Device, ids: string[]) =>
        ((await run(async (ctx) => await ctx.runMutation(worktreeState.answerWorktreeState, { deviceId: device.deviceId, ids }))) as Row).answers as Row[];

    it("is the chat's own worktree for the cleanup: active, archived, deleted for good, and unknown again after the way back", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);
        await runJob(threadId);

        const moved = await newest(threadId);
        const id = moved.worktreeId as string;

        // The id is not the one the thread's own id gives: nothing may assume it is.
        expect(id).not.toBe(await (await import("./lib/worktree")).worktreeIdOf(threadId as never));
        expect(await ask(device, [id])).toEqual([{ id, state: "active" }]);

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { archivedAt: 1000, status: "archived" }));
        expect(await ask(device, [id])).toEqual([{ id, since: 1000, state: "archived" }]);

        // Deleted for good: the first page of the delete leaves its record, then the rows go.
        await run(async (ctx) => await recordWorktreesGone(ctx, { _id: threadId, runner: "host", userId: ownerId } as never));
        await run(async (ctx) => await ctx.runMutation(functions.deleteSessionsOfThread, { threadId }));
        await run(async (ctx) => await ctx.db.delete("threads", threadId as never));
        expect(await ask(device, [id])).toMatchObject([{ id, state: "deleted" }]);
    });

    it("is unknown for a worktree whose moved session never opened: the computer lists it and never removes it", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);
        await runJob(threadId);

        const id = (await newest(threadId)).worktreeId as string;

        await post(device, (await newest(threadId)).hostSessionId, [{ kind: "worktree_failed", reason: "git could not make or read the worktree" }]);
        expect(await ask(device, [id])).toEqual([{ id, state: "unknown" }]);
    });

    it("reaches the web as a divider that names the branch and the count, without the handoff or an id", async () => {
        const { applied, device, threadId } = await readyMove();

        await answerReady(device, applied._id as string);
        await runJob(threadId);

        const wire = agentSwitchForWire((await dividerOf(threadId))?.part as never);

        expect(wire).toMatchObject({ move: { branch: BRANCH, copied: 7, outcome: "moved" } });
        expect(wire).not.toHaveProperty("handoff");
        expect(JSON.stringify(wire)).not.toContain(device.deviceId);
    });
});
