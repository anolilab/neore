/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * Keeping one chat of a run, the backend's half (`acp/keep-one.ts`): who may, what the person is told before, what is queued for the computer, and what each way a
 * call can end leaves of the chat that was given up. Driven through the real start, claim, signed answer and report, as the computer and the web drive them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signedIn } from "../../test/signed-in";
import { MIN_RETIRE_PROTOCOL } from "../devices/lib/constants";

const { caller, sessionFrom } = vi.hoisted(() => {
    const state = { impersonatedBy: null as string | null, isAnonymous: false };

    return {
        caller: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId, ...state } : null,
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
const calls = await import("./calls");
const { getRun, startHostChat } = await import("./fan-out");
const { getHostSession } = await import("./functions");
const { applyHostEvents, recordOpenedRunner } = await import("./ingest");
const { getKeepPlan, keepOnly } = await import("./keep-one");
const { retireOf } = await import("./lib/retire-marker");
const { STOPPED_NOTICES } = await import("./lib/stopped-notice");
const send = await import("./send");
const { clearHostSessionHandler, commitHostSwitchHandler } = await import("./switch");
const { readStoppedBy, RETIRE_REASONS, vRetireReason } = await import("./validators");
const { recordWorktreeOutcomes } = await import("./worktree-state");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

registry.delete("acp_ingest:recordOpenedRunner");

type Row = Record<string, any>;

const RUN = "11111111-2222-4333-8444-555555555555";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const DAY = 24 * 60 * 60_000;
const AGENTS = ["claude", "codex", "gemini"];

const REFUSED = /^(?:FORBIDDEN|UNAUTHORIZED)$/u;
const CORE_WORDS = /pub const [A-Z_]+: &str = "([a-z_]+)";/gu;
const CORE_LIST = /pub const REASONS[^[]*\[&str; \d+\] = \[(.*?)\];/su;
const QUOTED = /"([a-z_]+)"/gu;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;
let deviceId: string;
let secret: string;
let identity: Row;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;
const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return (page as Row[]).toSorted((a, b) => a._creationTime - b._creationTime);
    });
const insertUser = async (): Promise<string> =>
    await run(
        async (ctx) =>
            (await ctx.db.insert("user", {
                createdAt: 0,
                email: `u${String(Math.random())}@example.com`,
                emailVerified: true,
                name: "U",
                updatedAt: 0,
            })) as string,
    );
const insertSignIn = async (userId: string, fields: Row = {}): Promise<string> =>
    await run(
        async (ctx) =>
            (await ctx.db.insert("session", {
                createdAt: Date.now(),
                expiresAt: Date.now() + DAY,
                token: `t-${String(Math.random())}`,
                updatedAt: Date.now(),
                userId,
                ...fields,
            })) as string,
    );
/** The caller, with the sign-in their request names. */
const as = (userId = ownerId, named: Row = identity) => harness.withIdentity({ subject: userId, userId, ...named } as never);

const patchDevice = async (fields: Row): Promise<void> => {
    await run(async (ctx) => await ctx.db.patch("devices", deviceId as never, fields));
};

const pair = async (): Promise<void> => {
    const made = (await signedIn(harness, ownerId).mutation(devices.registerDevice as never, { name: "Laptop", platform: "linux" } as never)) as Row;

    deviceId = made.deviceId as string;
    secret = made.secret as string;

    const payload = JSON.stringify({
        acpOffers: AGENTS.map((agentKey) => {
            return { agentKey, agentLabel: agentKey, folderId: "f1", folderLabel: "app", worktrees: true, worktreesLeft: 7 };
        }),
        deviceId,
        issuedAt: Date.now() + 1,
        kind: "manifest",
        protocol: MIN_RETIRE_PROTOCOL,
        tools: [],
        v: 1,
    });

    await signedIn(harness, ownerId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );
};

const sessionOf = async (threadId: string): Promise<Row> => (await rows("acpSessions", { threadId })).at(-1) as Row;
const threadOf = async (threadId: string): Promise<Row> => (await rows("threads", { _id: threadId }))[0] as Row;
const patchSession = async (threadId: string, fields: Row): Promise<void> => {
    const { _id } = await sessionOf(threadId);

    await run(async (ctx) => await ctx.db.patch("acpSessions", _id, fields));
};
const retires = async (): Promise<Row[]> => await rows("deviceCalls", { toolName: "acp_retire" });
const envelopeOf = (call: Row): Row => JSON.parse(call.envelope as string) as Row;

let starts = 0;

/** The chats of one message, each open in its worktree with its turn at work; the calls that led there are answered and gone. */
const startRun = async (agents = AGENTS): Promise<string[]> => {
    const ids: string[] = [];

    for (const agentKey of agents) {
        starts += 1;

        const { threadId } = (await signedIn(harness, ownerId).mutation(
            startHostChat as never,
            { agentKey, clientId: `click-${String(starts)}`, deviceId, fanOutId: RUN, folderId: "f1", text: "fix the bug" } as never,
        )) as { threadId: string };
        const { hostSessionId, worktreeId } = await sessionOf(threadId);
        const event = {
            agentKey,
            agentLabel: agentKey,
            folderId: "f1",
            folderLabel: "app",
            kind: "session_open",
            worktree: { branch: `neore/${worktreeId as string}` },
        };

        await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId, events: [event], sessionId: hostSessionId }));

        const made = await rows("deviceCalls");

        for (const call of made) {
            await run(async (ctx) => await ctx.db.delete("deviceCalls", call._id));
        }

        ids.push(threadId);
    }

    return ids;
};

/** Everything about the other chats was shown and agreed to, unless a test says what was. */
const keep = async (threadId: string, client = as(), shown?: Row[]): Promise<Row[]> => {
    const sessions = await rows("acpSessions");
    const all = Array.from(new Set(sessions.map((session) => session.threadId as string)), (id) => {
        return { threadId: id, will: "remove" };
    });

    return (await client.mutation(keepOnly as never, { shown: shown ?? all, threadId } as never)) as Row[];
};
const planOf = async (threadId: string, client = as()): Promise<Row[]> => (await client.query(getKeepPlan as never, { threadId } as never)) as Row[];
const viewOf = async (threadId: string): Promise<Row> => (await as().query(getHostSession as never, { threadId } as never)) as Row;

const sendTo = async (threadId: string): Promise<Row> =>
    await run(
        async (ctx) =>
            await send.sendToHostFor({ ...ctx, now: Date.now() }, {
                hostContext: false,
                impersonated: false,
                notTyped: {},
                plan: "free",
                requestId: "r1",
                text: "wait",
                threadId,
                userId: ownerId,
            } as never),
    );

const claim = async (call: Row): Promise<Row> => (await as().mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId } as never)) as Row;
const answer = async (call: Row, fields: Row): Promise<void> => {
    await claim(call);

    const payload = JSON.stringify({ callId: call._id, deviceId, kind: "result", v: 1, ...fields });

    await as().mutation(
        devices.completeDeviceCall as never,
        { callId: call._id, deviceId, payload, signature: await signDevicePayload(secret, "result", payload) } as never,
    );
};
const says = async (call: Row, document: Row): Promise<void> => {
    await answer(call, { output: JSON.stringify(document), status: "completed" });
};
const lapses = async (call: Row): Promise<void> => {
    const later = Date.now() + 10 * 60_000;

    vi.useFakeTimers({ now: later, toFake: ["Date"] });

    try {
        await run(async (ctx) => await ctx.runMutation(calls.checkAcpCall, { callId: call._id }));
    } finally {
        vi.useRealTimers();
    }
};
const reports = async (threadId: string, state: "kept" | "removed", place: Row = {}): Promise<void> => {
    const { worktreeId } = await sessionOf(threadId);

    await run(async (ctx) => await ctx.runMutation(recordWorktreeOutcomes, { deviceId, outcomes: [{ id: worktreeId, state, ...place }] }));
};

/** The kept chat goes on as if nothing had happened. */
const expectKeptUntouched = async (threadId: string): Promise<void> => {
    await expect(sessionOf(threadId)).resolves.toMatchObject({ status: "busy", worktreeState: "active" });
    await expect(threadOf(threadId)).resolves.toMatchObject({ status: "running" });
    expect((await sessionOf(threadId)).retire).toBeUndefined();
    expect((await rows("persistentStreams", { threadId })).every(({ status }) => status === "pending" || status === "streaming")).toBe(true);
};

beforeEach(async () => {
    harness = lunoraTest(schema as never, { functions: { "acp_ingest:recordOpenedRunner": recordOpenedRunner } } as never);
    caller.impersonatedBy = null;
    caller.isAnonymous = false;
    ownerId = await insertUser();
    identity = { sessionId: await insertSignIn(ownerId) };
    await pair();
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("who may keep one of the chats", () => {
    const refused = async (work: Promise<unknown>): Promise<string> => {
        try {
            await work;
        } catch (error) {
            return (error as { code: string }).code;
        }

        throw new Error("It was let through");
    };

    it.each<[string, () => Promise<Row>]>([
        [
            "a browser extension's grant",
            async () => {
                return { grantSessionId: await insertSignIn(ownerId, { clientGrant: "extension" }) };
            },
        ],
        [
            "a grant of an app nobody can name",
            async () => {
                return { grantSessionId: await insertSignIn(ownerId) };
            },
        ],
        [
            "an admin acting as the person",
            async () => {
                return { sessionId: await insertSignIn(ownerId, { impersonatedBy: "admin" }) };
            },
        ],
        [
            "a sign-in that has ended",
            async () => {
                return { sessionId: await insertSignIn(ownerId, { expiresAt: Date.now() - 1 }) };
            },
        ],
        [
            "somebody else's sign-in",
            async () => {
                return { sessionId: await insertSignIn(await insertUser()) };
            },
        ],
        [
            "a request that names no sign-in, as a key's or an agent's own",
            async () => {
                return {};
            },
        ],
    ])("refuses %s, and changes nothing", async (_case, named) => {
        const [first, second] = (await startRun()) as [string, string];

        await expect(refused(keep(first, as(ownerId, await named())))).resolves.toMatch(REFUSED);
        await expect(retires()).resolves.toStrictEqual([]);
        await expectKeptUntouched(second);
    });

    it("refuses a guest, and one an admin's session is told of only by the request", async () => {
        const [first] = (await startRun()) as [string];

        caller.isAnonymous = true;
        await expect(refused(keep(first))).resolves.toBe("FORBIDDEN");
        caller.isAnonymous = false;
        caller.impersonatedBy = "admin";
        await expect(refused(keep(first))).resolves.toBe("FORBIDDEN");
    });

    it("knows no run of another person, and none of a chat that was started alone", async () => {
        const [first] = (await startRun()) as [string];
        const stranger = await insertUser();
        const theirs = as(stranger, { sessionId: await insertSignIn(stranger) });

        await expect(refused(keep(first, theirs))).resolves.toBe("NOT_FOUND");
        await expect(refused(planOf(first, theirs))).resolves.toBe("NOT_FOUND");
    });

    it.each(["desktop", "mobile"])("takes it from the person's own %s app", async (clientGrant) => {
        const [first] = (await startRun()) as [string];

        await expect(keep(first, as(ownerId, { grantSessionId: await insertSignIn(ownerId, { clientGrant }) }))).resolves.toHaveLength(2);
    });
});

describe("what is asked of the computer", () => {
    it("stops the others at once, and names the worktree by ids: the folder, the run, the chat that goes in the envelope and the one that is kept", async () => {
        const [first, second, third] = (await startRun()) as [string, string, string];

        await expect(planOf(first)).resolves.toMatchObject([
            { agentLabel: "codex", threadId: second, will: "remove" },
            { agentLabel: "gemini", threadId: third, will: "remove" },
        ]);
        await expect(keep(first)).resolves.toStrictEqual([
            { threadId: second, will: "remove" },
            { threadId: third, will: "remove" },
        ]);

        const queued = await retires();
        const sessions = await Promise.all([sessionOf(second), sessionOf(third)]);

        expect(queued.map((call) => [envelopeOf(call).threadId, envelopeOf(call).input])).toStrictEqual(
            sessions.map(({ threadId, worktreeId }) => [threadId, { folderId: "f1", keptThreadId: first, runId: RUN, worktreeId }]),
        );
        expect(queued.every((call) => envelopeOf(call).threadTitle === "")).toBe(true);
        expect(sessions.map(({ retire, status }) => [status, retire.state])).toStrictEqual([
            ["ended", "running"],
            ["ended", "running"],
        ]);
        expect((await rows("persistentStreams", { threadId: second })).map(({ hostEndReason }) => hostEndReason)).toStrictEqual(["stopped"]);
        // Not archived before its folder is dealt with.
        await expect(threadOf(second)).resolves.toMatchObject({ status: "active" });
        await expectKeptUntouched(first);
    });

    it("tells the computer the run when the chat starts, which it keeps with the worktree", async () => {
        starts += 1;
        await signedIn(harness, ownerId).mutation(
            startHostChat as never,
            { agentKey: "claude", clientId: `click-${String(starts)}`, deviceId, fanOutId: RUN, folderId: "f1", text: "fix the bug" } as never,
        );

        const [start] = await rows("deviceCalls", { toolName: "acp_start" });

        expect(envelopeOf(start as Row).input.worktree).toMatchObject({ only: true, run: RUN });
    });

    it("asks once, however often and wherever it is pressed", async () => {
        const [first, second, third] = (await startRun()) as [string, string, string];

        await keep(first);
        await expect(keep(first)).resolves.toStrictEqual([
            { threadId: second, will: "running" },
            { threadId: third, will: "running" },
        ]);
        await expect(retires()).resolves.toHaveLength(2);
    });

    it("refuses another choice while the first is under way, also of the chat that is kept, and takes one afterwards", async () => {
        const [first, second, third] = (await startRun()) as [string, string, string];

        await keep(first);
        await expect(keep(second)).rejects.toMatchObject({ code: "CONFLICT", data: { code: "OTHER_KEPT" } });
        await expect(retires()).resolves.toHaveLength(2);
        await expectKeptUntouched(first);

        const queued = await retires();

        for (const call of queued) {
            await says(call, { phrase: "stayed", reason: "in_use" });
        }

        await expect(keep(second)).resolves.toMatchObject([
            { threadId: first, will: "remove" },
            { threadId: third, will: "remove" },
        ]);
    });

    it.each([{ stoppedBy: "given_up" }, { openFailed: true, stoppedBy: null }])("lets nothing start the chat again while it is given up (%o)", async (mark) => {
        const [first, second] = (await startRun()) as [string, string];

        await keep(first);
        // Its ended session could be opened again for either of these, once nothing is on its way.
        await patchSession(second, mark);

        await expect(viewOf(second)).resolves.not.toHaveProperty("canReopen");
        await expect(sendTo(second)).resolves.toMatchObject({ outcome: "session_ended" });

        const args = { clientId: "c1", threadId: second as never, userId: ownerId };
        const target = { agentKey: "gemini", deviceId, folderId: "f1", kind: "host" };
        const refused = { code: "CONFLICT", data: { code: "GIVEN_UP" } };

        await expect(run(async (ctx) => await clearHostSessionHandler(ctx, args))).rejects.toMatchObject(refused);
        await expect(run(async (ctx) => await commitHostSwitchHandler(ctx, { ...args, target } as never))).rejects.toMatchObject(refused);
        await expect(rows("acpSessions", { threadId: second })).resolves.toHaveLength(1);
    });

    it("opens a new session for a message once the chat is settled, and tells the agent what happened to it", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await keep(first);
        await says((await retires())[0] as Row, { phrase: "stayed", reason: "in_use" });
        await expect(sendTo(second)).resolves.toMatchObject({ outcome: "sent" });

        const [, next] = await rows("acpSessions", { threadId: second });

        expect(next).toMatchObject({ status: "starting" });
        expect(JSON.stringify(await rows("deviceCalls", { toolName: "acp_send" }))).toContain(STOPPED_NOTICES.given_up.slice(0, 60));
        // It went on: it says nothing of the choice any more.
        await expect(viewOf(second)).resolves.not.toHaveProperty("retire");
    });

    it("is not handed to a computer once the chat went on without it", async () => {
        const [first, second] = (await startRun()) as [string, string];

        await keep(first);

        const [call] = await retires();

        await patchSession(second, { retire: null });
        await expect(claim(call as Row)).resolves.toStrictEqual({ claimed: false });
        await expect(retires()).resolves.toMatchObject([{ error: "failed", status: "failed" }, { status: "pending" }]);
    });
});

describe("what becomes of a chat that was given up", () => {
    const given = async (): Promise<{ call: Row; first: string; second: string }> => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await keep(first);

        const [call] = await retires();

        return { call: call as Row, first, second };
    };

    it("is archived once its folder is gone, and says the branch and the commit its work is on", async () => {
        const { call, first, second } = await given();

        await says(call, { branch: "neore/0a1b2c3d", commit: COMMIT, phrase: "removed" });

        await expect(threadOf(second)).resolves.toMatchObject({ status: "archived" });
        await expect(viewOf(second)).resolves.toMatchObject({
            canReopen: true,
            retire: { branch: "neore/0a1b2c3d", commit: COMMIT, state: "removed" },
            worktree: { state: "removed" },
        });
        await expect(as().query(getRun as never, { threadId: first } as never)).resolves.toMatchObject([
            { threadId: first },
            { archived: true, retire: { state: "removed" }, threadId: second },
        ]);
        await expectKeptUntouched(first);
        // Nothing is left to ask for.
        await expect(planOf(first)).resolves.toStrictEqual([]);
    });

    it.each(["not_there", "loose_commits", "ignored_files", "commit_refused", "in_use", "agent_running", "half_removed", "interrupted"])(
        "stays, takes a message and says why when the computer answers %s, and can be asked for again",
        async (reason) => {
            const { call, first, second } = await given();

            await (reason === "interrupted"
                ? answer(call, { decision: "denied", error: "refused: interrupted", status: "failed" })
                : says(call, { branch: "neore/0a1b2c3d", commit: COMMIT, phrase: "stayed", reason }));

            await expect(threadOf(second)).resolves.toMatchObject({ status: "active" });
            await expect(viewOf(second)).resolves.toMatchObject({ canReopen: true, retire: { reason, state: "stayed" }, status: "ended" });
            await expect(planOf(first)).resolves.toMatchObject([{ threadId: second, will: "remove" }]);
            await expect(keep(first)).resolves.toStrictEqual([{ threadId: second, will: "remove" }]);
            await expect(viewOf(second)).resolves.toMatchObject({ retire: { state: "running" } });
        },
    );

    it.each(["not_of_run", "not_enabled", "not_approved", "kept_gone"])(
        "is archived with its folder left for the computer's own window when the computer refuses with %s",
        async (reason) => {
            const { call, second } = await given();

            await answer(call, { decision: "denied", error: `refused: ${reason}`, status: "failed" });

            await expect(threadOf(second)).resolves.toMatchObject({ status: "archived" });
            await expect(viewOf(second)).resolves.toMatchObject({ retire: { reason, state: "left" }, worktree: { state: "active" } });

            // The person removes it in the computer's window, or its cleanup does.
            await reports(second, "removed");
            await expect(viewOf(second)).resolves.toMatchObject({ retire: { state: "removed" }, worktree: { state: "removed" } });
        },
    );

    it.each([
        { path: "/Users/me/secret", phrase: "removed" },
        { branch: "secret", phrase: "moved" },
    ])("keeps nothing of an answer that is not the closed document (%o)", async (document) => {
        const { call, second } = await given();

        await answer(call, { output: JSON.stringify(document), status: "completed" });

        await expect(viewOf(second)).resolves.toMatchObject({ retire: { reason: "failed", state: "stayed" } });
        expect(JSON.stringify(await rows("deviceCalls"))).not.toContain("secret");
    });

    it.each<[Row, Row]>([
        [
            { branch: "feature/全角\u{3000}x", commit: COMMIT, phrase: "removed" },
            { branch: "feature/全角\u{3000}x", commit: COMMIT, state: "removed" },
        ],
        [{ branch: "a b", commit: COMMIT, phrase: "removed" }, { state: "removed" }],
        [{ branch: "secret", phrase: "removed" }, { state: "removed" }],
        [
            { branch: "neore/x", commit: "secret", phrase: "stayed", reason: "in_use" },
            { reason: "in_use", state: "stayed" },
        ],
        [
            { commit: COMMIT, phrase: "stayed", reason: "loose_commits" },
            { commit: COMMIT, reason: "loose_commits", state: "stayed" },
        ],
        [
            { commit: COMMIT, phrase: "stayed", reason: "in_use" },
            { reason: "in_use", state: "stayed" },
        ],
    ])("takes how it ended whatever is wrong with the place (%o)", async (document, retire) => {
        const { call, second } = await given();

        await answer(call, { output: JSON.stringify(document), status: "completed" });

        const view = await viewOf(second);

        expect(view.retire).toStrictEqual(retire);
        expect(JSON.stringify(await rows("deviceCalls"))).not.toContain("secret");
    });

    it("says that the computer was not reached when nobody took the call, and that its answer never came when somebody did", async () => {
        const { call, first, second } = await given();

        await lapses(call);
        await expect(viewOf(second)).resolves.toMatchObject({ retire: { reason: "offline", state: "stayed" } });

        await keep(first);

        const again = (await retires()).at(-1) as Row;

        await claim(again);
        await lapses(again);
        await expect(viewOf(second)).resolves.toMatchObject({ retire: { reason: "timed_out", state: "stayed" } });
        await expect(threadOf(second)).resolves.toMatchObject({ status: "active" });
    });

    it.each<[string, Row]>([
        ["before", { branch: "feature/mine", commit: COMMIT }],
        ["after", { branch: "feature/mine", commit: COMMIT }],
        ["before", {}],
        ["after", {}],
    ])(
        "is archived when the computer reports the removal and its answer is lost, %s the call lapsed, and names only the branch it said (%o)",
        async (order, place) => {
            const { call, second } = await given();

            await claim(call);

            if (order === "before") {
                await reports(second, "removed", place);
                await expect(viewOf(second)).resolves.toMatchObject({ retire: { state: "running" } });
                await lapses(call);
            } else {
                await lapses(call);
                await reports(second, "removed", place);
            }

            const { retire } = await viewOf(second);

            expect(retire).toStrictEqual({ ...place, state: "removed" });
            await expect(threadOf(second)).resolves.toMatchObject({ status: "archived" });
        },
    );

    it("is archived when it was given up before the computer had made it a worktree", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await patchSession(second, { worktreeState: null });
        await keep(first);

        const [call] = await retires();

        await answer(call as Row, { decision: "denied", error: "refused: not_registered", status: "failed" });

        const view = await viewOf(second);

        expect(view).toMatchObject({ canReopen: true, retire: { state: "archived" }, status: "ended" });
        await expect(threadOf(second)).resolves.toMatchObject({ status: "archived" });
    });

    it("reads as cut off once its call can no longer answer, although nothing wrote it", async () => {
        const { second } = await given();
        const session = await sessionOf(second);

        expect(retireOf(session as never, Date.now())).toMatchObject({ state: "running" });
        expect(retireOf(session as never, Date.now() + 7 * 60_000)).toMatchObject({ reason: "timed_out", state: "stayed" });
    });
});

describe("never more than the person was shown", () => {
    it.each<[string, Row[], string, Row | undefined]>([
        ["a chat that was not in the question is left as it is", [], "nothing", undefined],
        ["one of which it said that nothing happens is left as it is", [{ will: "nothing" }], "nothing", undefined],
        ["one that was being ended already is not asked for again", [{ will: "running" }], "nothing", undefined],
        ["one whose folder was to stay keeps it", [{ will: "leave" }], "leave", { reason: "changed", state: "left" }],
        ["one that had no folder keeps the one it has now", [{ will: "archive" }], "leave", { reason: "changed", state: "left" }],
    ])("%s", async (_case, shown, will, retire) => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];
        const told = shown.map((entry) => {
            return { ...entry, threadId: second };
        });

        await expect(keep(first, as(), told)).resolves.toStrictEqual([{ reason: "changed", threadId: second, will }]);
        await expect(retires()).resolves.toStrictEqual([]);

        if (retire === undefined) {
            await expectKeptUntouched(second);
        } else {
            await expect(viewOf(second)).resolves.toMatchObject({ retire, worktree: { state: "active" } });
            await expect(threadOf(second)).resolves.toMatchObject({ status: "archived" });
        }
    });

    it("refuses a request that does not say what was shown", async () => {
        const [first] = (await startRun(["claude", "codex"])) as [string];

        await expect(as().mutation(keepOnly as never, { threadId: first } as never)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    });
});

describe("which chat may be kept", () => {
    it.each<[string, Row]>([
        ["its folder is gone", { output: JSON.stringify({ phrase: "removed" }), status: "completed" }],
        ["its folder was left", { decision: "denied", error: "refused: not_of_run", status: "failed" }],
    ])("is none that was given up itself when %s: the one the person kept stays", async (_case, end) => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await keep(first);
        await answer((await retires())[0] as Row, end);
        await patchSession(second, { retire: { ...(await sessionOf(second)).retire, at: Date.now() - 60_000 } });

        await expect(keep(second)).rejects.toMatchObject({ code: "CONFLICT", data: { code: "GIVEN_UP" } });
        await expectKeptUntouched(first);
    });

    it("is the first of two pressed at the same moment, also when nothing is left under way", async () => {
        const [first, second, third] = (await startRun()) as [string, string, string];

        await patchDevice({ hostProtocol: MIN_RETIRE_PROTOCOL - 1 });
        // The second question was asked before the first answer: this chat is locked, so the first press leaves it as it is.
        await run(async (ctx) => await ctx.db.patch("threads", second as never, { isLocked: true, lockedAt: 1 }));
        await keep(first);
        await expect(threadOf(third)).resolves.toMatchObject({ status: "archived" });

        await expect(keep(second)).rejects.toMatchObject({ code: "CONFLICT", data: { code: "OTHER_KEPT" } });
        await expectKeptUntouched(first);
    });

    it("may be one that went on with a message since", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await keep(first);
        await says((await retires())[0] as Row, { phrase: "stayed", reason: "in_use" });
        await sendTo(second);
        await expect(planOf(second)).resolves.toMatchObject([{ threadId: first, will: "remove" }]);
    });
});

describe("what a chat keeps of its end", () => {
    it("is what it said before, for one that had ended already: a chat the person closed stays closed", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await patchSession(second, { status: "ended" });
        await keep(first);
        await says((await retires())[0] as Row, { phrase: "stayed", reason: "in_use" });

        expect((await sessionOf(second)).stoppedBy).toBeUndefined();
        await expect(viewOf(second)).resolves.not.toHaveProperty("canReopen");
    });

    it("is a cause of its own, which no computer can name", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await keep(first);
        await expect(sessionOf(second)).resolves.toMatchObject({ stoppedBy: "given_up" });
        expect(readStoppedBy("given_up")).toBeUndefined();
    });
});

describe("where the computer cannot do it", () => {
    it.each<[string, string, Row]>([
        ["its app is older", "outdated", { hostProtocol: MIN_RETIRE_PROTOCOL - 1 }],
        ["the folder's worktrees are off", "not_enabled", { worktreeFolders: [] }],
        ["it may not be used in the chat's project", "out_of_scope", { projectIds: [] }],
    ])("stops and archives the others and leaves the folders when %s", async (_case, reason, fields) => {
        const [first, second, third] = (await startRun()) as [string, string, string];

        await patchDevice(fields);
        await expect(planOf(first)).resolves.toMatchObject([
            { reason, will: "leave" },
            { reason, will: "leave" },
        ]);
        await keep(first);

        await expect(retires()).resolves.toStrictEqual([]);

        for (const id of [second, third]) {
            await expect(threadOf(id)).resolves.toMatchObject({ status: "archived" });
            await expect(viewOf(id)).resolves.toMatchObject({ retire: { reason, state: "left" }, status: "ended" });
        }

        await expectKeptUntouched(first);
    });

    it.each<[string, string, (threadId: string) => Promise<void>]>([
        ["the computer is not online", "offline", async () => await patchDevice({ lastSeenAt: 1 })],
        [
            "the chat is locked",
            "locked",
            async (threadId) => await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { isLocked: true, lockedAt: 1 })),
        ],
    ])("does nothing to a chat, not even stop it, when %s", async (_case, reason, arrange) => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await arrange(second);
        await expect(keep(first)).resolves.toStrictEqual([{ reason, threadId: second, will: "nothing" }]);
        await expect(retires()).resolves.toStrictEqual([]);
        await expectKeptUntouched(second);
    });

    it("waits for a commit of that chat that is under way", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await run(
            async (ctx) =>
                await ctx.db.insert("deviceCalls", {
                    claimedAt: Date.now(),
                    createdAt: Date.now(),
                    deadline: Date.now() + 60_000,
                    deviceId,
                    deviceName: "Laptop",
                    envelope: "",
                    input: "",
                    signature: "",
                    status: "claimed",
                    threadId: second,
                    toolName: "acp_commit",
                    userId: ownerId,
                }),
        );

        await expect(keep(first)).resolves.toStrictEqual([{ reason: "busy", threadId: second, will: "nothing" }]);
        await expectKeptUntouched(second);
    });

    it("does nothing to a chat without a worktree either while the computer is not online: no stop would reach it", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await patchSession(second, { worktreeState: "failed" });
        await patchDevice({ hostProtocol: MIN_RETIRE_PROTOCOL - 1, lastSeenAt: 1 });
        await expect(keep(first)).resolves.toStrictEqual([{ reason: "offline", threadId: second, will: "nothing" }]);
        await expect(threadOf(second)).resolves.toMatchObject({ status: "running" });
    });

    it("asks for the folder of a chat whose newest start failed but whose earlier session worked in it", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];
        const { _creationTime, _id, ...worked } = await sessionOf(second);

        await patchSession(second, { status: "ended" });
        await run(
            async (ctx) =>
                await ctx.db.insert("acpSessions", { ...worked, hostSessionId: "again", openFailed: true, status: "ended", worktreeState: "failed" }),
        );

        await expect(planOf(first)).resolves.toMatchObject([{ threadId: second, will: "remove" }]);
        await expect(keep(first)).resolves.toStrictEqual([{ threadId: second, will: "remove" }]);

        const [call] = await retires();

        await claim(call as Row);
        await reports(second, "removed");
        await lapses(call as Row);
        await expect(viewOf(second)).resolves.toMatchObject({ retire: { state: "removed" } });
    });

    it("stops and archives a chat that has no worktree, and asks the computer nothing", async () => {
        const [first, second] = (await startRun(["claude", "codex"])) as [string, string];

        await patchSession(second, { worktreeState: "failed" });
        await expect(keep(first)).resolves.toStrictEqual([{ threadId: second, will: "archive" }]);
        await expect(retires()).resolves.toStrictEqual([]);
        await expect(threadOf(second)).resolves.toMatchObject({ status: "archived" });
    });
});

it("knows every reason the computer signs, in its order, and stores no other", () => {
    const rust = readFileSync(join(import.meta.dirname, "../../../packages/device-core/src/acp_retire.rs"), "utf8");
    const named = Array.from(rust.matchAll(CORE_WORDS), ([, word]) => word);
    const listed = Array.from((CORE_LIST.exec(rust)?.[1] ?? "").matchAll(QUOTED), ([, word]) => word);
    const computers = [...named, ...listed];

    expect(RETIRE_REASONS.slice(0, computers.length)).toStrictEqual(computers);
    expect(JSON.stringify(vRetireReason)).toContain("unpaired");
});
