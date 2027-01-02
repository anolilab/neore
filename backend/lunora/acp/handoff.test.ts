/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * Carrying a host chat's work to another computer, the backend's half (`acp/handoff.ts`): the plan and its list, the confirmed capture and the row that holds
 * ids and counts only, the switch to a worktree on the other computer, a start that failed and is tried again, the delete, and who is refused. Driven
 * through the real mutations, the ingest and the device-call completion, as the computers and the web drive them.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_HANDOFF_PROTOCOL, MIN_START_MODEL_PROTOCOL } from "../devices/lib/constants";
import { omit } from "../lib/collections";
import { signedIn } from "../../test/signed-in";

const { flag, impersonation, sessionFrom } = vi.hoisted(() => {
    const state = { by: null as string | null };

    return {
        flag: { asked: [] as string[][], on: true },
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

vi.mock("../lib/feature-flag", () => {
    return {
        isFeatureFlagEnabled: async (name: string, userId: string) => {
            flag.asked.push([name, userId]);

            return flag.on;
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
const { accountRepoKey } = await import("../lib/encryption");
const { applyHostEvents } = await import("./ingest");
const { agentSwitchOf } = await import("../agent/agent-switch-logic");
const { hostFixtures } = await import("../../test/acp-host-fixtures");
const { collectAcpSessionsForExport, deleteUserAcpSessions } = await import("./gdpr");
const calls = await import("./calls");
const functions = await import("./functions");
const handoff = await import("./handoff");
const move = await import("./move");
const send = await import("./send");
const { commitHostSwitch } = await import("./switch");
const { endStartingSession, onAcpCallEnded } = await import("./lib/calls");
const { HANDOFF_START_GRACE_MS, START_GRACE_MS, WORKTREE_SETUP_MS } = await import("./lib/constants");
const { MOVE_COPY_BOUND_MS, MOVE_SWITCH_RETRY_MS } = await import("./lib/move-marker");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_handoff", handoff);
registerModule(registry, "acp_move", move);
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

interface Device {
    deviceId: string;
    secret: string;
}

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const HOST_SESSION = `web-${"1".repeat(64)}`;
const TOKEN = "a".repeat(64);
const REPO = "0a".repeat(16);
const SEAL = "0b".repeat(16);
const FETCH_MINUTES = /const FETCH_TIMEOUT_MS = (\d+) \* 60_000;/u;
const HOLD_MINUTES = /export const HANDOFF_OPEN_WAIT_MS = (\d+) \* 60_000;/u;
const HEX_EIGHT = /^[0-9a-f]{8}$/u;
const HEX_KEY = /^[0-9a-f]{64}$/u;
const IMPERSONATING = /impersonating/u;
const SECRET_PATH = "src/quarterly-ledger-secret.ts";
const TOTALS = { copied: { changed: 4, deleted: 1, new: 2 }, stays: { changed: 0, deleted: 0, new: 1 } };
const PLANNED = {
    commits: 2,
    more: false,
    phrase: "planned",
    rows: [
        { change: "changed", fate: "copied", path: SECRET_PATH },
        { change: "new", fate: "stays", path: ".env", why: "secret" },
        ...["filtered", "hard_linked", "hidden", "ignored", "large_file", "looks_secret", "nested_repository", "not_a_file", "submodule", "too_large"].map(
            (why) => {
                return {
                    change: "new",
                    fate: "stays",
                    path: `stays/${why}`,
                    why,
                };
            },
        ),
    ],
    token: TOKEN,
    totals: TOTALS,
    unnamed: 0,
};
const CAPTURED = { commits: 2, phrase: "captured", seal: SEAL, totals: TOTALS };
const LINE = "The previous session's uncommitted work (7 changed files, 2 local commits) was saved to branch";

const fixtures = hostFixtures({ harness: () => harness, ownerId: () => ownerId });
const { as, rows, run } = fixtures;

let manifestAt = 0;

/** A paired, online computer that offers one agent in one folder of the repository, with its worktrees switch on; `offer` and `manifest` change that. */
const pairedDevice = async (name: string, options: { manifest?: Row; offer?: Row; platform?: string } = {}): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, ownerId).mutation(
        devices.registerDevice as never,
        { name, platform: options.platform ?? "macos" } as never,
    )) as Device;

    manifestAt += 1;

    const payload = JSON.stringify({
        acpOffers: [
            { agentKey: "claude", agentLabel: "Claude Code", folderId: `f-${name}`, folderLabel: "neore", repoKey: REPO, worktrees: true, ...options.offer },
        ],
        deviceId,
        issuedAt: Date.now() + manifestAt,
        kind: "manifest",
        protocol: MIN_HANDOFF_PROTOCOL,
        tools: [],
        v: 1,
        ...options.manifest,
    });

    await as(ownerId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return { deviceId, secret };
};

const post = async (device: Device, hostSessionId: string, events: Row[]) =>
    await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, sessionId: hostSessionId }));

/** A chat with one turn whose agent is open and idle on the first computer. */
const hostThread = async (device: Device): Promise<string> => {
    const opened = await post(device, HOST_SESSION, [
        { agentKey: "claude", agentLabel: "Claude Code", folderId: "f-laptop", folderLabel: "neore", kind: "session_open" },
    ]);
    const threadId = opened.threadId as string;

    await run(async (ctx) => {
        const base = { order: 0, status: "success", threadId, tool: false, userId: ownerId };
        const question = await ctx.db.insert("messages", { ...base, message: { content: "fix the build", role: "user" }, stepOrder: 0, text: "fix the build" });
        const reply = await ctx.db.insert("messages", {
            ...base,
            message: { content: [{ text: "half done", type: "text" }], role: "assistant" },
            parentMessageId: question,
            stepOrder: 1,
            text: "half done",
        });

        await ctx.db.patch("threads", threadId as never, { activeLeafMessageId: reply as never });
    });

    return threadId;
};

const targetOf = (device: Device, name = "desk") => {
    return { agentKey: "claude", folderId: `f-${name}`, hostId: device.deviceId };
};
const callsOf = async (toolName: string): Promise<Row[]> => (await rows("deviceCalls", { toolName })).toSorted((a, b) => a._creationTime - b._creationTime);
const inputOf = (call: Row | undefined): Row => (call === undefined || call.input === "" ? {} : (JSON.parse(call.input as string) as Row));
const sessionsOf = async (threadId: string): Promise<Row[]> => (await rows("acpSessions", { threadId })).toSorted((a, b) => a._creationTime - b._creationTime);
const newest = async (threadId: string): Promise<Row> => (await sessionsOf(threadId)).at(-1) as Row;
const works = async (): Promise<Row[]> => (await rows("acpHandoffWork")).toSorted((a, b) => a._creationTime - b._creationTime);
const work = async (): Promise<Row> => (await works()).at(-1) as Row;

const patchRow = async (table: string, id: string, fields: Row) => {
    await run(async (ctx) => {
        await ctx.db.patch(table, id as never, fields);
    });
};

const plan = async (threadId: string, target: Row, userId = ownerId) =>
    (await as(userId).action(handoff.planHandoffWork as never, { target, threadId } as never)) as Row;
const apply = async (threadId: string, target: Row, requestId = "req-1", token = TOKEN) =>
    (await as(ownerId).action(handoff.applyHandoffWork as never, { requestId, target, threadId, token } as never)) as Row;
const readPlan = async (threadId: string, callId: string, userId = ownerId) =>
    (await as(userId).query(handoff.getHandoffPlan as never, { callId, threadId } as never)) as Row;
const readWork = async (threadId: string, userId = ownerId) => (await as(userId).query(handoff.getHandoffWork as never, { threadId } as never)) as Row | null;
const remove = async (threadId: string, workId: string, device: Device) =>
    (await as(ownerId).mutation(handoff.deleteHandoffBranch as never, { deviceId: device.deviceId, threadId, workId } as never)) as Row;

const answer = async (device: Device, callId: string, fields: Row) => {
    await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never);

    const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", v: 1, ...fields });

    return (await as(ownerId).mutation(
        devices.completeDeviceCall as never,
        { callId, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
    )) as { accepted: boolean };
};
const answerWith = async (device: Device, callId: string, document: unknown) =>
    await answer(device, callId, { output: JSON.stringify(document), status: "completed" });

const runSwitch = async () => {
    const { _id: workId } = await work();

    await harness.action(async (ctx: any) => await ctx.runAction(handoff.runHandoffSwitch, { workId }));
};

/** Two computers with the repository, a chat on the first, and its confirmed work pushed. */
const captured = async () => {
    const laptop = await pairedDevice("laptop");
    const desk = await pairedDevice("desk");
    const threadId = await hostThread(laptop);
    const planned = await plan(threadId, targetOf(desk));

    await answerWith(laptop, planned.callId as string, PLANNED);
    expect(await apply(threadId, targetOf(desk))).toEqual({ started: true });

    const capture = (await callsOf("acp_handoff")).at(-1) as Row;

    await answerWith(laptop, capture._id as string, CAPTURED);

    return { capture, desk, laptop, planned, threadId };
};

/** The other computer's agent opened, in the worktree it made. */
const openOnTarget = async (desk: Device, session: Row, branch = `neore/${session.worktreeId as string}`) =>
    await post(desk, session.hostSessionId as string, [
        { agentKey: "claude", agentLabel: "Claude Code", folderId: "f-desk", folderLabel: "neore", kind: "session_open", worktree: { branch } },
    ]);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await fixtures.insertUser();
    impersonation.by = null;
    flag.asked = [];
    flag.on = true;
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("a chat that goes to another computer with its work", () => {
    it("goes from the plan to a session in a new worktree there, and nothing of the work but ids and counts is kept", async () => {
        const laptop = await pairedDevice("laptop");
        const desk = await pairedDevice("desk");
        const threadId = await hostThread(laptop);
        const planned = await plan(threadId, targetOf(desk));
        const [planCall] = await callsOf("acp_handoff");

        expect(inputOf(planCall)).toEqual({ mode: "plan", repoKey: REPO, sessionId: HOST_SESSION });
        expect(await readPlan(threadId, planned.callId as string)).toEqual({ state: "waiting" });

        await answerWith(laptop, planned.callId as string, PLANNED);

        expect(await readPlan(threadId, planned.callId as string)).toEqual({ plan: omit(PLANNED, ["phrase"]), state: "ready" });
        await as(ownerId).mutation(handoff.acknowledgeHandoffPlan as never, { callId: planned.callId, threadId } as never);
        expect(await readPlan(threadId, planned.callId as string)).toEqual({ state: "cleared" });
        // Nothing is asked of the computer before the person confirmed.
        expect(await callsOf("acp_handoff")).toHaveLength(1);
        expect(await works()).toEqual([]);

        expect(await apply(threadId, targetOf(desk))).toEqual({ started: true });

        const capture = (await callsOf("acp_handoff")).at(-1) as Row;
        const { handoffId, worktreeId } = await work();

        expect(handoffId).toMatch(HEX_EIGHT);
        expect(worktreeId).toMatch(HEX_EIGHT);
        expect(inputOf(capture)).toEqual({ handoffId, mode: "capture", repoKey: REPO, sessionId: HOST_SESSION, token: TOKEN });
        // The chat holds still while the work is saved and until it has switched.
        expect(
            (await run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId: "r", text: "x", threadId, userId: ownerId }))).outcome,
        ).toBe("moving");
        expect(((await as(ownerId).query(functions.getHostSession as never, { threadId } as never)) as Row).move).toEqual({
            kind: "handoff",
            state: "copying",
        });

        await answerWith(laptop, capture._id as string, CAPTURED);
        expect(await readWork(threadId)).toMatchObject({
            branch: `neore/handoff/${handoffId as string}`,
            commitsAhead: 2,
            fileCount: 7,
            onRemote: false,
            state: "captured",
        });

        await runSwitch();

        const session = await newest(threadId);
        const start = (await callsOf("acp_start")).at(-1) as Row;

        expect(session).toMatchObject({ deviceId: desk.deviceId, folderId: "f-desk", status: "starting", worktreeId });
        expect(inputOf(start).worktree).toEqual({ handoff: { id: handoffId, repoKey: REPO, seal: SEAL }, id: worktreeId });
        expect((await sessionsOf(threadId))[0]).toMatchObject({ status: "ended" });

        const divider = (await rows("messages", { threadId })).map((message) => agentSwitchOf(message as never)).find((part) => part !== undefined);

        expect(divider?.handoff).toContain(`${LINE} neore/handoff/${handoffId as string} and is checked out in this worktree.`);
        expect(divider?.handoff).toContain("fix the build");

        await openOnTarget(desk, session);
        expect(await readWork(threadId)).toMatchObject({ onRemote: true, state: "fetched" });
        // A second run of the job finds it done.
        await runSwitch();
        expect(await sessionsOf(threadId)).toHaveLength(2);

        // The paths were in the plan's answer alone; no row has the signed answers' tokens either.
        const kept = JSON.stringify(
            await Promise.all(["acpHandoffWork", "acpSessions", "deviceCalls", "messages", "threads"].map(async (table) => await rows(table))),
        );

        expect(kept).not.toContain(SECRET_PATH);
        expect(kept).not.toContain(TOKEN);
    });

    it("asks for the work again in every start until one opened, and never makes the worktree without it", async () => {
        const { desk, threadId } = await captured();

        await runSwitch();

        const first = await newest(threadId);
        const asked = inputOf((await callsOf("acp_start")).at(-1)).worktree;

        await run(async (ctx) => {
            await endStartingSession(ctx, desk.deviceId as never, first.hostSessionId as string, Date.now());
        });
        expect(
            (await run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId: "again", text: "go on", threadId, userId: ownerId })))
                .outcome,
        ).toBe("sent");
        expect(inputOf((await callsOf("acp_start")).at(-1)).worktree).toEqual(asked);

        await openOnTarget(desk, await newest(threadId));
        expect(await work()).toMatchObject({ state: "fetched" });
    });

    it("goes to a computer that cannot be told to use nothing but a worktree, also as one of several agents with one task: this work is only ever put in one", async () => {
        const { desk, threadId } = await captured();

        await patchRow("acpSessions", (await newest(threadId))._id as string, { fanOutId: "11111111-2222-4333-8444-555555555555" });
        await runSwitch();

        const first = await newest(threadId);
        const asked = inputOf((await callsOf("acp_start")).at(-1)).worktree as Row;

        expect(first).toMatchObject({ deviceId: desk.deviceId, fanOutId: "11111111-2222-4333-8444-555555555555" });
        expect(asked.handoff).toBeDefined();
        expect(asked.only).toBeUndefined();

        await run(async (ctx) => {
            await endStartingSession(ctx, desk.deviceId as never, first.hostSessionId as string, Date.now());
        });
        expect(
            (await run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId: "again", text: "go on", threadId, userId: ownerId })))
                .outcome,
        ).toBe("sent");
        expect(inputOf((await callsOf("acp_start")).at(-1)).worktree).toEqual(asked);
    });

    /** The person picks an agent by hand after the other computer's never opened. */
    const switchByHand = async (threadId: string, desk: Device, target: Row) => {
        await runSwitch();

        const { hostSessionId } = await newest(threadId);

        await run(async (ctx) => {
            await endStartingSession(ctx, desk.deviceId as never, hostSessionId as string, Date.now());
        });
        await run(
            async (ctx) =>
                await ctx.runMutation(commitHostSwitch, { clientId: "by-hand", target: { ...target, kind: "host" }, threadId, userId: ownerId } as never),
        );

        return inputOf((await callsOf("acp_start")).at(-1)).worktree as Row | undefined;
    };

    it("goes back to the folder it came from when nothing opened with the work, and keeps the branch to delete", async () => {
        const { desk, laptop, threadId } = await captured();

        // The folder has worktrees off: a start that named one could never open there.
        expect(await switchByHand(threadId, desk, targetOf(laptop, "laptop"))).toBeUndefined();
        expect((await newest(threadId)).worktreeId).toBeUndefined();
        expect(await readWork(threadId)).toMatchObject({ onRemote: true, reason: "replaced", state: "failed" });
    });

    it("goes back to the worktree it came from, on the branch that holds its work", async () => {
        const { desk, laptop, threadId } = await captured();
        const { sessionId } = await work();

        await patchRow("acpSessions", sessionId as string, { worktreeBranch: "neore/0a1b2c3d", worktreeId: "0a1b2c3d", worktreeState: "active" });

        expect(await switchByHand(threadId, desk, targetOf(laptop, "laptop"))).toEqual({ branch: "neore/0a1b2c3d", id: "0a1b2c3d" });
    });

    it("still takes the work to another agent in the folder it was to go to", async () => {
        const { desk, threadId } = await captured();
        const { handoffId, worktreeId } = await work();

        await run(async (ctx) => {
            const device = await ctx.db.get("devices", desk.deviceId as never);

            await ctx.db.patch("devices", desk.deviceId as never, {
                acpOffers: [...(device?.acpOffers ?? []), { agentKey: "codex", agentLabel: "Codex", folderId: "f-desk", folderLabel: "neore" }],
            });
        });

        const asked = await switchByHand(threadId, desk, { ...targetOf(desk), agentKey: "codex" });

        expect(asked).toEqual({ handoff: { id: handoffId, repoKey: REPO, seal: SEAL }, id: worktreeId });
        expect(await work()).toMatchObject({ state: "captured" });

        const divider = (await rows("messages", { threadId }))
            .toSorted((a, b) => a._creationTime - b._creationTime)
            .map((message) => agentSwitchOf(message as never))
            .findLast((part) => part !== undefined);

        expect(divider?.handoff?.split(LINE)).toHaveLength(2);
    });

    it("keeps the other computer's worktree once an agent opened in it", async () => {
        const { desk, laptop, threadId } = await captured();
        const { worktreeId } = await work();

        await runSwitch();
        await openOnTarget(desk, await newest(threadId));
        await patchRow("acpSessions", (await newest(threadId))._id as string, { status: "idle" });
        await run(
            async (ctx) =>
                await ctx.runMutation(commitHostSwitch, {
                    clientId: "back",
                    target: { ...targetOf(laptop, "laptop"), kind: "host" },
                    threadId,
                    userId: ownerId,
                } as never),
        );

        expect(inputOf((await callsOf("acp_start")).at(-1)).worktree).toEqual({ id: worktreeId });
    });

    it.each([
        ["made public", { isPublic: true }],
        ["shared with an organization", { orgSharedWith: "org-1" }],
    ])("does not switch a chat that was %s after the confirmation", async (_name, fields) => {
        const { threadId } = await captured();

        await patchRow("threads", threadId, fields);
        await runSwitch();

        expect(await callsOf("acp_start")).toEqual([]);
        expect(await work()).toMatchObject({ reason: "unsupported", state: "failed" });
        expect((await newest(threadId)).move).toBeUndefined();
    });

    it("gives the other computer's agent longer to open than the fetch may take", async () => {
        const source = readFileSync(path.resolve(import.meta.dirname, "../../../apps/desktop/src/acp/handoff/receive.ts"), "utf8");
        const minutes = Number(FETCH_MINUTES.exec(source)?.[1]);

        expect(HANDOFF_START_GRACE_MS).toBeGreaterThanOrEqual(minutes * 60_000 + START_GRACE_MS);

        // A message sent meanwhile waits on the computer for as long.
        const holds = readFileSync(path.resolve(import.meta.dirname, "../../../apps/desktop/src/acp/early-sends.ts"), "utf8");

        expect(Number(HOLD_MINUTES.exec(holds)?.[1]) * 60_000).toBe(HANDOFF_START_GRACE_MS);

        const { desk, threadId } = await captured();

        await runSwitch();
        await answer(desk, (await callsOf("acp_start")).at(-1)?._id as string, { output: "accepted", status: "completed" });

        const { hostSessionId } = await newest(threadId);
        const due = harness.scheduler
            .list()
            .filter((job: Row) => (job.args as Row).hostSessionId === hostSessionId)
            .map((job: Row) => (job.scheduledFor as number) - (job.enqueuedAt as number));

        // A handoff's start is always in a worktree, which has the time for a setup script too.
        expect(due).toEqual([HANDOFF_START_GRACE_MS + WORKTREE_SETUP_MS]);
    });

    it("takes a request id again as the same handoff, and an answer once", async () => {
        const { capture, desk, laptop, threadId } = await captured();

        expect(await apply(threadId, targetOf(desk))).toEqual({ started: true });
        expect(await works()).toHaveLength(1);
        expect(await answerWith(laptop, capture._id as string, CAPTURED)).toEqual({ accepted: false });
    });

    it("waits for an offline target, and gives the chat back with its reason after ten minutes", async () => {
        const { desk, threadId } = await captured();

        await run(async (ctx) => await ctx.db.patch("devices", desk.deviceId as never, { lastSeenAt: 1 }));
        await runSwitch();
        expect(await work()).toMatchObject({ state: "captured" });

        await patchRow("acpHandoffWork", (await work())._id as string, { updatedAt: Date.now() - MOVE_SWITCH_RETRY_MS });
        await runSwitch();
        expect(await work()).toMatchObject({ reason: "target_offline", state: "failed" });
        expect((await newest(threadId)).move).toBeUndefined();
        // The branch is on the remote all the same: the person is told, and can have it deleted from the computer that is there.
        expect(await readWork(threadId)).toMatchObject({ deleteFrom: [{ name: "laptop" }], onRemote: true, reason: "target_offline" });
    });

    it("waits for a target that names no repository at the moment, and not for one that names another", async () => {
        const { desk, threadId } = await captured();

        await patchRow("devices", desk.deviceId, { folderRepoKeys: [] });
        await runSwitch();
        expect(await work()).toMatchObject({ state: "captured" });
        expect(await callsOf("acp_start")).toEqual([]);

        await patchRow("devices", desk.deviceId, { folderRepoKeys: [{ folderId: "f-desk", key: REPO }] });
        await runSwitch();
        expect(await callsOf("acp_start")).toHaveLength(1);
        expect((await newest(threadId)).deviceId).toBe(desk.deviceId);
    });

    it("gives up at once on a target that names another repository", async () => {
        const { desk } = await captured();

        await patchRow("devices", desk.deviceId, { folderRepoKeys: [{ folderId: "f-desk", key: "0c".repeat(16) }] });
        await runSwitch();
        expect(await work()).toMatchObject({ reason: "different_repository", state: "failed" });
    });

    it.each([
        ["a refusal of the computer's", { error: "refused: push_failed", status: "denied" }, "push_failed"],
        ["a refusal with a path in it", { error: "refused: /home/me/app", status: "denied" }, "failed"],
        ["a bare accepted", { output: "accepted", status: "completed" }, "interrupted"],
        ["a plan in its place", { output: JSON.stringify(PLANNED), status: "completed" }, "failed"],
    ])("frees the chat when the capture ends with %s", async (_name, fields, reason) => {
        const laptop = await pairedDevice("laptop");
        const desk = await pairedDevice("desk");
        const threadId = await hostThread(laptop);

        await apply(threadId, targetOf(desk));
        await answer(laptop, (await callsOf("acp_handoff")).at(-1)?._id as string, fields);

        expect(await work()).toMatchObject({ reason, state: "failed" });
        expect((await newest(threadId)).move).toBeUndefined();
        expect(await callsOf("acp_start")).toEqual([]);
        expect(JSON.stringify(await rows("deviceCalls"))).not.toContain("/home/me");
    });

    it("ends a capture nobody answered at its bound, and leaves one that switched alone", async () => {
        const laptop = await pairedDevice("laptop");
        const desk = await pairedDevice("desk");
        const threadId = await hostThread(laptop);

        await apply(threadId, targetOf(desk));

        const { _id: workId } = await work();
        const expire = async () => await run(async (ctx) => await ctx.runMutation(handoff.expireHandoff, { workId }));

        await expire();
        expect(await work()).toMatchObject({ state: "planned" });
        await run(async (ctx) => await ctx.db.patch("acpHandoffWork", workId as never, { updatedAt: Date.now() - MOVE_COPY_BOUND_MS }));
        await expire();
        expect(await work()).toMatchObject({ reason: "timed_out", state: "failed" });
        expect((await newest(threadId)).move).toBeUndefined();
    });
});

describe("a push nobody heard the end of", () => {
    const pushing = async () => {
        const laptop = await pairedDevice("laptop");
        const desk = await pairedDevice("desk");
        const threadId = await hostThread(laptop);

        await apply(threadId, targetOf(desk));

        const capture = (await callsOf("acp_handoff")).at(-1) as Row;

        return { capture, laptop, threadId };
    };

    it.each([
        ["the computer cannot say", { error: "refused: push_unknown", status: "denied" }, "push_unknown"],
        ["the app was started again", { output: "accepted", status: "completed" }, "interrupted"],
    ])("may have left the branch when %s, and the computer that pushed can delete it", async (_name, fields, reason) => {
        const { capture, laptop, threadId } = await pushing();

        await answer(laptop, capture._id as string, fields);

        const { _id: workId, handoffId } = await work();

        expect(await readWork(threadId)).toMatchObject({ deleteFrom: [{ name: "laptop" }], maybe: true, onRemote: true, reason, state: "failed" });
        expect(await remove(threadId, workId as string, laptop)).toEqual({ started: true });

        const call = (await callsOf("acp_handoff")).at(-1) as Row;

        expect(inputOf(call)).toEqual({ folderId: "f-laptop", handoffId, mode: "delete", repoKey: REPO });
        await answerWith(laptop, call._id as string, { phrase: "deleted" });
        expect(await readWork(threadId)).toBeNull();
    });

    it.each([
        ["the call expired", false],
        ["nothing ever ended it", true],
    ])("counts as possible after the lease lapsed, when %s", async (_name, isLost) => {
        const { capture, laptop, threadId } = await pushing();
        const at = Date.now();

        await as(ownerId).mutation(devices.claimDeviceCall as never, { callId: capture._id, deviceId: laptop.deviceId } as never);
        vi.useFakeTimers({ now: at + 31_000, toFake: ["Date"] });

        const check = async () => await run(async (ctx) => await ctx.runMutation(calls.checkAcpCall, { callId: capture._id }));

        await check();
        // The computer still works on it; the call waits for a second look.
        expect((await rows("deviceCalls", { _id: capture._id }))[0]).toMatchObject({ status: "pending" });
        vi.setSystemTime(at + MOVE_COPY_BOUND_MS + 60_000);

        if (isLost) {
            const { _id: workId } = await work();

            await run(async (ctx) => await ctx.runMutation(handoff.expireHandoff, { workId }));
        } else {
            await check();
        }

        await patchRow("devices", laptop.deviceId, { lastSeenAt: Date.now() });
        expect(await readWork(threadId)).toMatchObject({ deleteFrom: [{ name: "laptop" }], maybe: true, onRemote: true, reason: "timed_out" });
    });

    it.each([
        ["had the call", true],
        ["never had the call", false],
    ])("counts as possible only when the computer %s", async (_name, claimed) => {
        const { capture, laptop, threadId } = await pushing();

        if (claimed) {
            await as(ownerId).mutation(devices.claimDeviceCall as never, { callId: capture._id, deviceId: laptop.deviceId } as never);
        }

        await run(async (ctx) => {
            const call = await ctx.db.get("deviceCalls", capture._id as never);

            await onAcpCallEnded(ctx, call as never, { error: "Timed out", status: "expired" }, Date.now());
        });

        expect(await readWork(threadId)).toMatchObject({ onRemote: claimed, reason: "timed_out", state: "failed" });
    });

    it("is not told of a push the remote refused", async () => {
        const { capture, laptop, threadId } = await pushing();

        await answer(laptop, capture._id as string, { error: "refused: push_failed", status: "denied" });
        expect(await readWork(threadId)).toMatchObject({ onRemote: false, reason: "push_failed" });
    });
});

describe("with the flag off", () => {
    it("plans and captures nothing, and asks for the caller's own flag", async () => {
        const laptop = await pairedDevice("laptop");
        const desk = await pairedDevice("desk");
        const threadId = await hostThread(laptop);

        flag.on = false;
        expect(await plan(threadId, targetOf(desk))).toEqual({ reason: "switched_off" });
        expect(await apply(threadId, targetOf(desk))).toEqual({ reason: "switched_off" });
        expect(await callsOf("acp_handoff")).toEqual([]);
        expect(await works()).toEqual([]);
        expect(flag.asked).toEqual([
            ["handoff-carries-work", ownerId],
            ["handoff-carries-work", ownerId],
        ]);
    });

    it("starts nothing on the other computer, gives the chat back after its bound, and still deletes the branch", async () => {
        const { laptop, threadId } = await captured();

        flag.on = false;
        await runSwitch();
        expect(await callsOf("acp_start")).toEqual([]);
        // PostHog may only not have answered: it is asked again for a while.
        expect(await work()).toMatchObject({ state: "captured" });

        await patchRow("acpHandoffWork", (await work())._id as string, { updatedAt: Date.now() - MOVE_SWITCH_RETRY_MS });
        await runSwitch();
        expect(await work()).toMatchObject({ reason: "switched_off", state: "failed" });
        expect((await newest(threadId)).move).toBeUndefined();
        // With the flag off a computer names no repository any more.
        await patchRow("devices", laptop.deviceId, { folderRepoKeys: [] });
        expect(await remove(threadId, (await work())._id as string, laptop)).toEqual({ started: true });
    });
});

describe("who and what is refused", () => {
    const two = async (options: Parameters<typeof pairedDevice>[1] = {}, source: Parameters<typeof pairedDevice>[1] = {}) => {
        const laptop = await pairedDevice("laptop", source);
        const desk = await pairedDevice("desk", options);

        return { desk, laptop, threadId: await hostThread(laptop) };
    };

    it.each([
        ["another repository", { offer: { repoKey: "0c".repeat(16) } }, {}, "different_repository"],
        ["a folder that names none", { offer: { repoKey: undefined } }, {}, "different_repository"],
        ["a source folder that names none", {}, { offer: { repoKey: undefined } }, "no_remote"],
        ["worktrees that are off there", { offer: { worktrees: undefined } }, {}, "worktrees_off"],
        ["an older target", { manifest: { protocol: MIN_HANDOFF_PROTOCOL - 1 } }, {}, "target_outdated"],
        ["an older source", {}, { manifest: { protocol: MIN_HANDOFF_PROTOCOL - 1 } }, "outdated"],
        ["a source that reports no protocol", {}, { manifest: { protocol: undefined } }, "outdated"],
        ["a Windows target", { platform: "windows" }, {}, "target_outdated"],
        ["a Windows source", {}, { platform: "windows" }, "unsupported_platform"],
    ])("says why for %s, and asks no computer", async (_name, target, source, reason) => {
        const { desk, threadId } = await two(target, source);

        expect(await plan(threadId, targetOf(desk))).toEqual({ reason });
        expect(await apply(threadId, targetOf(desk))).toEqual({ reason });
        expect(await callsOf("acp_handoff")).toEqual([]);
        expect(await works()).toEqual([]);
    });

    describe("a chat that was started for a model", () => {
        const MODEL = { name: "Sonnet", optionId: "model", valueId: "sonnet" };
        const OPTION = { category: "model", choices: [{ name: "Sonnet", value: "sonnet" }], currentValue: "sonnet", id: "model", name: "Model" };

        const withModel = async (protocol: number, reported?: Row) => {
            const { desk, laptop, threadId } = await two({ manifest: { protocol } });

            await patchRow("acpSessions", (await newest(threadId))._id as string, { model: MODEL });

            // The same agent has run on the other computer, in a chat of its own there.
            if (reported !== undefined) {
                const here = await newest(threadId);
                const otherThread = await run(async (ctx) => {
                    const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });

                    return await ctx.db.insert("threads", omit(thread, ["_id", "_creationTime"]) as never);
                });

                await run(
                    async (ctx) =>
                        await ctx.db.insert("acpSessions", {
                            ...omit(here, ["_id", "_creationTime", "model"]),
                            agentState: { configOptions: [reported] },
                            deviceId: desk.deviceId,
                            hostSessionId: "on-desk",
                            threadId: otherThread,
                        } as never),
                );
            }

            return { desk, laptop, threadId };
        };

        it.each<[string, number, Row | undefined, string]>([
            ["the other computer's app would drop the model", MIN_START_MODEL_PROTOCOL - 1, OPTION, "target_outdated"],
            ["the agent has not run on the other computer", MIN_START_MODEL_PROTOCOL, undefined, "target_model"],
            ["the agent has reported other models there", MIN_START_MODEL_PROTOCOL, { ...OPTION, choices: [{ name: "Opus", value: "opus" }] }, "target_model"],
        ])("is told before anything is pushed when %s", async (_name, protocol, reported, reason) => {
            const { desk, threadId } = await withModel(protocol, reported);

            expect(await plan(threadId, targetOf(desk))).toEqual({ reason });
            expect(await apply(threadId, targetOf(desk))).toEqual({ reason });
            expect(await callsOf("acp_handoff")).toEqual([]);
            expect((await newest(threadId)).move).toBeUndefined();
        });

        it("goes where the agent has reported the model, and starts on it there", async () => {
            const { desk, laptop, threadId } = await withModel(MIN_START_MODEL_PROTOCOL, OPTION);
            const planned = await plan(threadId, targetOf(desk));

            await answerWith(laptop, planned.callId as string, PLANNED);
            expect(await apply(threadId, targetOf(desk))).toEqual({ started: true });
            await answerWith(laptop, (await callsOf("acp_handoff")).at(-1)?._id as string, CAPTURED);
            await runSwitch();

            expect(inputOf((await callsOf("acp_start")).at(-1)).model).toEqual({ optionId: "model", valueId: "sonnet" });
        });
    });

    it("stores a repository hash only in its one shape", async () => {
        const { deviceId } = await pairedDevice("laptop", { offer: { repoKey: "github.com/acme/app" } });

        expect((await rows("devices", { _id: deviceId }))[0]).toMatchObject({ worktreeFolders: ["f-laptop"] });
        expect(JSON.stringify(await rows("devices"))).not.toContain("acme");
        await pairedDevice("desk");
        expect((await rows("devices", { name: "desk" }))[0]?.folderRepoKeys).toEqual([{ folderId: "f-desk", key: REPO }]);
    });

    it.each([
        ["api_key", { reason: "key_codex_refused" }, 0],
        ["unattended", { callId: expect.any(String) }, 1],
    ])("takes a chat to Codex unless an API key's prompt is in it: a prompt of %s", async (kind, told, queued) => {
        const { desk, threadId } = await two();

        await run(async (ctx) => {
            const device = await ctx.db.get("devices", desk.deviceId as never);

            await ctx.db.patch("devices", desk.deviceId as never, {
                acpOffers: [
                    ...(device?.acpOffers ?? []),
                    { agentKey: "codex", agentLabel: "Codex", folderId: "f-desk", folderLabel: "neore", repoKey: REPO, worktrees: true },
                ],
            });
        });

        const prompt = (await rows("messages", { threadId })).find((row) => row.message?.role === "user") as Row;

        await patchRow("messages", prompt._id as string, {
            message: {
                content: [{ providerOptions: { neore: { origin: { id: "o1", kind, name: "CI" } } }, text: "fix the build", type: "text" }],
                role: "user",
            },
        });

        await expect(plan(threadId, { ...targetOf(desk), agentKey: "codex" })).resolves.toStrictEqual(told);
        await expect(callsOf("acp_handoff")).resolves.toHaveLength(queued);
    });

    it("refuses the same computer, a computer that is not the caller's, a locked chat, a busy one, another person and an admin acting as the owner", async () => {
        const { desk, laptop, threadId } = await two();
        const patchThread = async (fields: Row) => await run(async (ctx) => await ctx.db.patch("threads", threadId as never, fields));

        expect(await plan(threadId, targetOf(laptop, "laptop"))).toEqual({ reason: "target_unavailable" });
        expect(await plan(threadId, targetOf(desk, "elsewhere"))).toEqual({ reason: "target_unavailable" });

        const stranger = await fixtures.insertUser();

        expect(await plan(threadId, targetOf(desk), stranger)).toEqual({ reason: "not_found" });

        await patchThread({ lockedAt: Date.now() });
        expect(await plan(threadId, targetOf(desk))).toEqual({ reason: "locked" });
        await patchThread({ lockedAt: null });

        await patchRow("acpSessions", (await newest(threadId))._id as string, { status: "busy" });
        expect(await apply(threadId, targetOf(desk))).toEqual({ reason: "turn_running" });
        await patchRow("acpSessions", (await newest(threadId))._id as string, { status: "idle" });

        expect(await apply(threadId, targetOf(desk), "req-1", "not a token")).toEqual({ reason: "failed" });

        impersonation.by = "admin";
        await expect(plan(threadId, targetOf(desk))).rejects.toThrow(IMPERSONATING);
        await expect(apply(threadId, targetOf(desk))).rejects.toThrow(IMPERSONATING);
        expect(await callsOf("acp_handoff")).toEqual([]);
    });

    it("refuses a chat an organization that forbids unattended runs caps", async () => {
        const { desk, threadId } = await two();

        // The owner is no member of the organization that caps the chat, the same refusal a start on a computer gets.
        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { capOrganizationId: "org-1" }));
        expect(await plan(threadId, targetOf(desk))).toEqual({ reason: "organization" });
    });

    it("hands a capture to no computer once the chat was locked or its marker is gone", async () => {
        const { desk, laptop, threadId } = await two();

        await apply(threadId, targetOf(desk));

        const call = (await callsOf("acp_handoff")).at(-1) as Row;

        await patchRow("acpSessions", (await newest(threadId))._id as string, { move: null });
        expect(await as(ownerId).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: laptop.deviceId } as never)).toEqual({
            claimed: false,
        });
        expect(await work()).toMatchObject({ reason: "not_found", state: "failed" });
    });

    it("shows another account and an admin acting as the owner nothing", async () => {
        const { planned, threadId } = await captured();
        const stranger = await fixtures.insertUser();

        expect(await readWork(threadId, stranger)).toBeNull();
        expect(await readPlan(threadId, planned.callId as string, stranger)).toEqual({ state: "cleared" });
        impersonation.by = "admin";
        expect(await readWork(threadId)).toBeNull();
        expect(await readPlan(threadId, planned.callId as string)).toEqual({ state: "cleared" });
    });
});

describe("the branch afterwards", () => {
    it("is deleted only when the person asks, from the computer they pick, and the row says how it went", async () => {
        const { desk, laptop, threadId } = await captured();
        const { _id: workId, handoffId } = await work();

        // The other computer has yet to fetch it.
        expect(await remove(threadId, workId as string, laptop)).toEqual({ reason: "busy" });
        await runSwitch();
        await openOnTarget(desk, await newest(threadId));

        expect((await readWork(threadId))?.deleteFrom).toEqual([
            { deviceId: desk.deviceId, name: "desk" },
            { deviceId: laptop.deviceId, name: "laptop" },
        ]);
        expect(await remove(threadId, workId as string, desk)).toEqual({ started: true });

        const call = (await callsOf("acp_handoff")).at(-1) as Row;

        expect(inputOf(call)).toEqual({ folderId: "f-desk", handoffId, mode: "delete", repoKey: REPO, seal: SEAL });
        expect(await readWork(threadId)).toMatchObject({ deleting: true });
        expect(await remove(threadId, workId as string, laptop)).toEqual({ reason: "busy" });

        await answer(desk, call._id as string, { error: "refused: branch_changed", status: "denied" });
        expect(await readWork(threadId)).toMatchObject({ deleteReason: "branch_changed", deleting: false, onRemote: true, state: "fetched" });

        await remove(threadId, workId as string, laptop);
        await answerWith(laptop, (await callsOf("acp_handoff")).at(-1)?._id as string, { phrase: "deleted" });
        expect(await work()).toMatchObject({ state: "deleted" });
        expect(await readWork(threadId)).toBeNull();
    });

    it("is exported as a name and counts, and its row goes with the account", async () => {
        await captured();

        const exported = await run(async (ctx) => await ctx.runQuery(collectAcpSessionsForExport, { userId: ownerId }));

        expect(exported.sessions[0]?.handoffs).toEqual([
            { branch: (await work()).branch, commitsAhead: 2, createdAt: expect.any(Number), fileCount: 7, state: "captured" },
        ]);
        expect(JSON.stringify(exported)).not.toContain(SEAL);
        expect(JSON.stringify(exported)).not.toContain(REPO);

        await run(async (ctx) => await ctx.runMutation(deleteUserAcpSessions, { userId: ownerId }));
        expect(await works()).toEqual([]);
    });

    it("is exported with every other of the chat, however many there were", async () => {
        await captured();

        const { _creationTime, _id, ...fields } = await work();

        await run(async (ctx) => {
            for (let index = 0; index < 120; index += 1) {
                await ctx.db.insert("acpHandoffWork", { ...fields, createdAt: index, reason: "push_failed", state: "failed" } as never);
            }
        });

        const exported = await run(async (ctx) => await ctx.runQuery(collectAcpSessionsForExport, { userId: ownerId }));

        expect(exported.sessions[0]?.handoffs).toHaveLength(121);
    });
});

describe("the account's key", () => {
    it("is one value for an account, another for every other, and goes only to the desktop app itself", async () => {
        expect(await accountRepoKey(ownerId)).toMatch(HEX_KEY);
        expect(await accountRepoKey(ownerId)).toBe(await accountRepoKey(ownerId));
        expect(await accountRepoKey("someone-else")).not.toBe(await accountRepoKey(ownerId));

        const { deviceId } = await pairedDevice("laptop");
        const admit = async () => await run(async (ctx) => await ctx.runMutation(handoff.admitRepoKeyRequest, { deviceId }));

        expect(await admit()).toBe("admitted");
        await run(async (ctx) => await ctx.db.patch("devices", deviceId as never, { transport: "headless" }));
        expect(await admit()).toBe("refused");
    });
});
