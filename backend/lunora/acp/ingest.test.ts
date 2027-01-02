/**
 * Host turn output against the in-memory harness: the ingest route end to end (flood guard, device route,
 * signature, per-device limit, owner comparisons, claim by `(turnId, seq)`), the host states every client
 * reads, the reply write, the reaper and its cancel, Stop, revoke.
 *
 * The harness is one database for every shard, so "another user's thread is refused" is proven here by the
 * explicit owner comparison in `applyHostEvents`, not by shard isolation.
 */
import { CLOUD_INTERACTIVE_CAPABILITIES, LOCAL_BROWSER_CAPABILITIES } from "@neore/ai/capabilities";
import { lunoraTest } from "@lunora/testing";
import type { MockInstance } from "vitest";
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

/** The one account whose flag is on. */
const flags = vi.hoisted((): { isDown: boolean; on: string | undefined } => {
    return { isDown: false, on: undefined };
});

vi.mock("../lib/feature-flag", () => {
    return {
        readFeatureFlag: async (name: string, userId: string) => (flags.isDown ? undefined : name === "handoff-carries-work" && userId === flags.on),
    };
});

/** The harness runs a procedure object; production resolves a reference by path (`test/registered-api.ts`). */
const registry = vi.hoisted(() => new Map<string, unknown>());

/** The storage-backed finalize: the real one needs a bucket, so a test says what it answers. */
const stagedFinalize = vi.hoisted(() => vi.fn());

vi.mock("../lib/chat-upload", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/chat-upload")>()), finalizeStagedUploadFile: stagedFinalize };
});

/**
 * Signed host routes cross to the owner's shard as the system (`systemRunners` → `callOnShard`), past the
 * request's own runners: route those calls through the same runners the test's `httpContext` has, so the
 * finalize stub and the failing mutation still apply.
 */
vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: { __lunoraRef?: string; kind?: string }, args: never) => {
            const registered = reference.kind === undefined ? await import("../_generated/functions") : undefined;
            const kind = reference.kind ?? registered?.LUNORA_FUNCTIONS[reference.__lunoraRef ?? ""]?.kind;
            const runners = httpContext() as unknown as Record<"runAction" | "runMutation" | "runQuery", (r: unknown, a: never) => Promise<unknown>>;
            const methods: Record<string, "runAction" | "runMutation"> = { action: "runAction", mutation: "runMutation" };

            return await runners[methods[kind ?? ""] ?? "runQuery"](reference, args);
        },
    };
});

/** Counts the turns that settle a pull request's guide; the real work still runs. */
const settleGuide = vi.hoisted(() => vi.fn());

vi.mock("../source-control/guide-host-end", async (importOriginal) => {
    const original = await importOriginal<typeof import("../source-control/guide-host-end")>();

    settleGuide.mockImplementation(original.settleHostGuide);

    return { ...original, settleHostGuide: settleGuide };
});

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
const deviceInternals = await import("../devices/internal");
const streaming = await import("../chat/streaming/index");
const library = await import("../chat/streaming/persistent/library");
const steering = await import("../chat/steering");
const { internal } = await import("../_generated/internal");
const { signDevicePayload } = await import("../devices/lib/signing");
const { floodAllowed, hostForkHoldHttpAction, hostIngestHttpAction, hostRepoKeyHttpAction, readCappedBody, resetFloodGuard, resetOwnerCache } =
    await import("./http");
const { applyHostEvents, pauseAfter, raiseHostPermissionAlert, reapHostStreams } = await import("./ingest");
const { createHostStream } = await import("../chat/streaming/persistent/host");
const { deleteSessionsOfThread, getHostSession, getThreadCapabilities, listHostSessions } = await import("./functions");
const { collectAcpSessionsForExport } = await import("./gdpr");
const agentThreads = await import("../agent/threads");
const composite = await import("../chat/composite");
const { measureDb } = await import("../../test/db-cost");
const { FORK_RESERVATION_TTL_MS, HOST_STREAM_IDLE_MS, HOST_TURN_MAX_MS, INGEST_FLOOD_LIMIT_PER_MINUTE, MAX_IMPORT_TURNS } = await import("./lib/constants");
const { hasForkReservation } = await import("./lib/fork-reservation");
const { HOST_PERMISSION_ALERT_GRACE_MS } = await import("./lib/permission-alert");
const { streamLogger } = await import("../lib/logger");
const { MAX_OPEN_ACP_CALLS_PER_DEVICE, MAX_OPEN_ACP_CANCELS_PER_DEVICE } = await import("../devices/lib/constants");

registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "acp_fork_hold", await import("./fork-hold"));
registerModule(registry, "acp_handoff", await import("./handoff"));
registerModule(registry, "acp_upload", await import("./upload"));
registerModule(registry, "devices_internal", { removalNoticeOf: deviceInternals.removalNoticeOf });
registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));

// Documentation addresses (RFC 5737): the guard only keys on the string.
const FLOODER = "192.0.2.1";
const NEIGHBOUR = "192.0.2.2";
const HOST_TEXT = { neore: { runner: "host" } };
const REPO_KEY = /^[0-9a-f]{64}$/u;
const RESTARTED = /restarted/u;
const STOPPED_SENDING = /stopped sending output/u;
const REMOVED = /was removed/u;
const HEX_SIGNATURE = /^[0-9a-f]{64}$/u;
const CANNOT_STEER = /cannot be steered/u;
const PAUSE_AT_SLOT_3 = /:3$/u;
const REQUEST_TEXT = /private-notes|the-secret-folder|customer-ledger|the-secret-option|ShellRunner/u;

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let ownerId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const insertUser = async () =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

/** Makes the next `applyHostEvents` throw, as a failing mutation or a lost response would. */
let failApply = false;

/** What the next `finalizeHostUpload` answers; `undefined` means no action may run. */
let finalizeStub: ((args: { filename: string; uploadId: string; userId: string }) => Promise<unknown>) | undefined;

/** An `HttpActionCtx` over the harness: every shard is the one database. */
const httpContext = () => {
    const runners = {
        runAction: async (_ref: never, args: never) => {
            if (!finalizeStub) {
                throw new Error("no actions here");
            }

            return await finalizeStub(args);
        },
        runMutation: async (ref: never, args: never) => {
            if (failApply && ref === (applyHostEvents as never)) {
                failApply = false;

                throw new Error("the mutation failed");
            }

            return await harness.run(async (ctx: any) => await ctx.runMutation(ref, args));
        },
        runQuery: async (ref: never, args: never) => await harness.run(async (ctx: any) => await ctx.runQuery(ref, args)),
    };

    return { ...runners, auth: { getIdentity: async () => null, userId: null }, forShard: () => runners } as never;
};

interface Paired {
    deviceId: string;
    secret: string;
    userId: string;
}

const pair = async (userId: string): Promise<Paired> => {
    const { deviceId, secret } = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as {
        deviceId: string;
        secret: string;
    };

    return { deviceId, secret, userId };
};

interface Body {
    carriesHandoff?: boolean;
    close?: boolean;
    events: unknown[];
    firstSeq?: number;
    issuedAt?: number;
    ownTurn?: boolean;
    sessionId?: string;
    threadId?: string;
    turnId?: string;
    typed?: boolean;
}

const signed = async (device: Paired, body: Body, overrides: { secret?: string } = {}) => {
    const payload = JSON.stringify({ deviceId: device.deviceId, issuedAt: Date.now(), kind: "turn", sessionId: "host-s1", v: 1, ...body });

    return { payload, signature: await signDevicePayload(overrides.secret ?? device.secret, "turn", payload) };
};

const request = (body: unknown, headers: Record<string, string> = {}): Request =>
    new Request("https://example.test/hosts/ingest", { body: typeof body === "string" ? body : JSON.stringify(body), headers, method: "POST" });

const ingest = async (device: Paired, body: Body, overrides: { secret?: string } = {}) => {
    const response = await hostIngestHttpAction(httpContext(), request(await signed(device, body, overrides)));

    return { json: (await response.json()) as Record<string, any>, status: response.status };
};

const SESSION_OPEN = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore", kind: "session_open" };

/** The computer offers the pair its sessions run on, as a paired one does after its local approval: a fork can be resumed only while it does. */
const offerSessionPair = async (device: Paired) => {
    await harness.run(async (ctx: any) => {
        await ctx.db.patch("devices", device.deviceId, {
            acpOffers: [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" }],
        });
    });
};

const openSession = async (device: Paired) => {
    const result = await ingest(device, { events: [SESSION_OPEN] });

    expect(result.status).toBe(200);

    return result.json.threadId as string;
};

const turn = (device: Paired, threadId: string, turnId: string, firstSeq: number, events: unknown[]) => ingest(device, { events, firstSeq, threadId, turnId });

const START = (text = "fix the bug") => {
    return { kind: "turn_start", text };
};
const TEXT = (text: string) => {
    return { kind: "text", text };
};

/** The saved replies of a thread, oldest turn first. */
const repliesOfThread = async (threadId: string): Promise<Record<string, any>[]> => {
    const { page } = (await harness.run(async (ctx: any) => await ctx.db.messages.findMany({ where: { threadId } }))) as { page: Record<string, any>[] };

    return page.filter((row) => row.message.role === "assistant").toSorted((a, b) => a.order - b.order);
};

/** Spends a device's whole ingest budget, so the next post is over it. */
const spendBudget = async (deviceId: string) =>
    await harness.run(async (ctx: any) => {
        const { checkRateLimit } = await import("../lib/rate-limiter");

        // Big bites first, then smaller, until not even one more is admitted.
        for (const count of [1000, 100, 10, 1]) {
            let admitted = true;

            while (admitted) {
                const result = await checkRateLimit(ctx, "hosts/ingest:free", { count, key: deviceId });

                admitted = result.ok;
            }
        }
    });

const rateLimitRows = async () => (await harness.run(async (ctx: any) => await ctx.db.query("rateLimits").collect())) as unknown[];

const streamFor = async (turnId: string) =>
    (await harness.run(async (ctx: any) => await ctx.db.persistentStreams.findFirst({ where: { hostTurnId: turnId } }))) as Record<string, any> | null;

const pageOf = async (read: (ctx: any) => Promise<{ page: unknown[] }>): Promise<Record<string, any>[]> => {
    const result = (await harness.run(read)) as { page: Record<string, any>[] };

    return result.page;
};

const chunksOf = async (streamId: string) =>
    await pageOf(async (ctx) => await ctx.db.persistentChunks.findMany({ orderBy: [{ seq: "asc" }], where: { streamId } }));

const messagesOf = async (threadId: string) => await pageOf(async (ctx) => await ctx.db.messages.findMany({ where: { threadId } }));

const cancelCalls = async () => await pageOf(async (ctx) => await ctx.db.deviceCalls.findMany({ where: { toolName: "acp_cancel" } }));

const assistantRepliesOf = async (threadId: string) => {
    const rows = await messagesOf(threadId);

    return rows.filter((message) => message.message.role === "assistant");
};

/** One field of the stream a turn made. */
const streamField = async (turnId: string, field: string): Promise<unknown> => {
    const stream = await streamFor(turnId);

    return stream?.[field];
};

const rowField = async (id: string, field: string): Promise<unknown> => {
    const found = await row(id);

    return found?.[field];
};

const rateLimitCount = async (): Promise<number> => {
    const rows = await rateLimitRows();

    return rows.length;
};

const chunkTexts = async (streamId: string): Promise<string[]> => {
    const chunks = await chunksOf(streamId);

    return chunks.map((chunk) => chunk.text);
};

const row = async (id: string) =>
    (await harness.run(
        async (ctx: any) =>
            (await ctx.db.get("threads", id as never)) ??
            (await ctx.db.get("acpSessions", id as never)) ??
            (await ctx.db.get("chatFiles", id as never)) ??
            (await ctx.db.get("devices", id as never)),
    )) as Record<string, any> | null;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    finalizeStub = undefined;
    failApply = false;
    stagedFinalize.mockReset();
    resetFloodGuard();
    resetOwnerCache();
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("session_open", () => {
    it("creates a host thread and its session, once per desktop session id", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const again = await openSession(device);
        const thread = await row(threadId);

        expect(again).toBe(threadId);
        expect(thread).toMatchObject({ runner: "host", status: "active", userId: ownerId });

        const sessions = (await as(ownerId).query(listHostSessions as never, {} as never)) as Record<string, any>[];

        expect(sessions).toHaveLength(1);
        expect(sessions[0]).toMatchObject({ agentKey: "claude", folderLabel: "neore", status: "idle", threadId });
    });

    it("makes no new chat when the open of a session whose chat was deleted for good arrives again", async () => {
        const device = await pair(ownerId);
        const other = await pair(await insertUser());
        const threadId = await openSession(device);

        // The delete takes the session's row with it: the chat is gone for good.
        await harness.run(async (ctx: any) => await ctx.runMutation(agentThreads._deletePageForThreadId, { threadId }));

        expect(await sessionRows()).toHaveLength(0);

        const again = await ingest(device, { events: [SESSION_OPEN] });

        // Answered as it was while the row stood, with the chat that is gone; no new chat is made for it.
        expect(again.json).toMatchObject({ ended: true, threadId });
        expect(await pageOf(async (ctx) => await ctx.db.threads.findMany({ where: { userId: ownerId } }))).toHaveLength(0);
        expect(await sessionRows()).toHaveLength(0);

        // Another person's computer opening a session is a new session: only the deleted chat's own session is recorded as gone.
        const fresh = await ingest(other, { events: [SESSION_OPEN] });

        expect(fresh.json.threadId).toBeTypeOf("string");
    });

    it("accepts a session open an older desktop sends with its options, opens the session, and stores none of the options", async () => {
        const device = await pair(ownerId);
        const options = {
            configOptions: [{ category: "model", choices: [{ name: "Deep", value: "deep" }], currentValue: "deep", id: "model", name: "Model" }],
        };
        const result = await ingest(device, { events: [SESSION_OPEN, { kind: "session_options", options }] });

        expect(result.status).toBe(200);

        const threadId = result.json.threadId as string;
        const session = await harness.run(async (ctx: any) => await ctx.db.acpSessions.findFirst({ where: { threadId } }));

        expect(await row(threadId)).toMatchObject({ runner: "host", status: "active", userId: ownerId });
        expect(session).toMatchObject({ status: "idle", userId: ownerId });
        expect(session.agentState).toBeUndefined();
        expect(session.agentOptions).toBeUndefined();
    });

    it("reads back to the owner only", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const stranger = await insertUser();

        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ threadId });
        await expect(as(stranger).query(getHostSession as never, { threadId } as never)).resolves.toBeNull();
    });

    it("gives the owner the folder's id with the session, in both views", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ folderId: "f1", folderLabel: "neore" });

        const listed = (await as(ownerId).query(listHostSessions as never, {} as never)) as Record<string, unknown>[];

        expect(listed.find((session) => session.threadId === threadId)).toMatchObject({ folderId: "f1" });
    });
});

describe("capability reports", () => {
    const REPORT = {
        groups: {
            permissions: { modes: ["ask"] },
            streaming: { text: { degradation: "none", supported: true } },
            turns: { cancel: { degradation: "none", supported: true }, followUp: { kind: "queue" } },
        },
        reportedAt: 1_700_000_000_000,
        version: 1,
    };
    const CHANGED = { groups: { turns: { followUp: { degradation: "restart", kind: "steer" } } }, reportedAt: 1_700_000_100_000, version: 1 };
    const UNKNOWN = { groups: {}, reportedAt: 0, version: 1 };

    const openWith = async (device: Paired, capabilities: unknown) => {
        const result = await ingest(device, { events: [{ ...SESSION_OPEN, capabilities }] });

        expect(result.status).toBe(200);

        return result.json.threadId as string;
    };

    const reportOf = async (threadId: string, userId = ownerId) => await as(userId).query(getThreadCapabilities as never, { threadId } as never);

    it("stores the report the host sent, and gives it back to the owner", async () => {
        const device = await pair(ownerId);
        const threadId = await openWith(device, REPORT);
        const session = await harness.run(async (ctx: any) => await ctx.db.acpSessions.findFirst({ where: { threadId } }));

        expect(session).toMatchObject({ capabilities: REPORT });
        await expect(reportOf(threadId)).resolves.toEqual(REPORT);
    });

    it("replaces the stored report wholesale when the host reconnects with a changed one", async () => {
        const device = await pair(ownerId);
        const threadId = await openWith(device, REPORT);

        await expect(openWith(device, CHANGED)).resolves.toBe(threadId);
        await expect(reportOf(threadId)).resolves.toEqual(CHANGED);
    });

    it("keeps the stored report when a reconnect carries none", async () => {
        const device = await pair(ownerId);
        const threadId = await openWith(device, REPORT);

        await ingest(device, { events: [SESSION_OPEN] });
        await expect(reportOf(threadId)).resolves.toEqual(REPORT);
    });

    it.each([
        ["a string", "supports everything"],
        ["a wrong version", { ...REPORT, version: 2 }],
        ["an unknown reason", { groups: { turns: { cancel: { reason: "because", supported: false } } }, reportedAt: 1, version: 1 }],
        ["null", null],
    ])("stores %s as all unknown and still opens the session", async (_name, bad) => {
        const device = await pair(ownerId);
        const threadId = await openWith(device, bad);

        await expect(reportOf(threadId)).resolves.toEqual(UNKNOWN);
    });

    it("answers a host thread that never reported with all unknown", async () => {
        const device = await pair(ownerId);

        await expect(reportOf(await openSession(device))).resolves.toEqual(UNKNOWN);
    });

    it("does not roll the stored report back for an older or replayed open", async () => {
        const device = await pair(ownerId);
        const threadId = await openWith(device, CHANGED);

        await openWith(device, REPORT);
        await expect(reportOf(threadId)).resolves.toEqual(CHANGED);

        await openWith(device, CHANGED);
        await expect(reportOf(threadId)).resolves.toEqual(CHANGED);
    });

    it("keeps the stored report when another one carries the same time, and cannot be shut out by a future-dated one", async () => {
        const device = await pair(ownerId);
        const threadId = await openWith(device, REPORT);

        // Same time, different content: the stored one stays.
        await openWith(device, { ...CHANGED, reportedAt: REPORT.reportedAt });
        await expect(reportOf(threadId)).resolves.toEqual(REPORT);

        // A report dated far ahead of this clock is stored as of now, so the next real one still replaces it.
        await openWith(device, { ...CHANGED, reportedAt: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000 });
        await expect(reportOf(threadId)).resolves.toMatchObject({ groups: CHANGED.groups });
        await openWith(device, { ...REPORT, reportedAt: Date.now() + 1000 });
        await expect(reportOf(threadId)).resolves.toMatchObject({ groups: REPORT.groups });
    });

    it("clamps a future-dated report on the first open too, so the next real one still replaces it", async () => {
        const device = await pair(ownerId);
        const before = Date.now();
        const threadId = await openWith(device, { ...REPORT, reportedAt: before + 10 * 365 * 24 * 60 * 60 * 1000 });
        const first = (await reportOf(threadId)) as { reportedAt: number };

        expect(first.reportedAt).toBeLessThanOrEqual(Date.now());
        await openWith(device, { ...CHANGED, reportedAt: Date.now() + 1000 });
        await expect(reportOf(threadId)).resolves.toMatchObject({ groups: CHANGED.groups });
    });

    it("stores a new session's future-dated report as of now, so the next real one replaces it", async () => {
        const device = await pair(ownerId);
        const threadId = await openWith(device, { ...CHANGED, reportedAt: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000 });

        await expect(reportOf(threadId)).resolves.toMatchObject({ groups: CHANGED.groups });
        await openWith(device, { ...REPORT, reportedAt: Date.now() + 1000 });
        await expect(reportOf(threadId)).resolves.toMatchObject({ groups: REPORT.groups });
    });

    it("keeps a valid stored report when a later open's report is invalid, and lets the next valid one replace the fallback", async () => {
        const device = await pair(ownerId);
        const threadId = await openWith(device, REPORT);

        await openWith(device, "garbage");
        await expect(reportOf(threadId)).resolves.toEqual(REPORT);

        const other = await pair(ownerId);
        const fallback = await ingest(other, { events: [{ ...SESSION_OPEN, capabilities: "garbage" }], sessionId: "host-s2" });
        const fallbackThread = fallback.json.threadId as string;

        await expect(reportOf(fallbackThread)).resolves.toEqual(UNKNOWN);
        await ingest(other, { events: [{ ...SESSION_OPEN, capabilities: REPORT }], sessionId: "host-s2" });
        await expect(reportOf(fallbackThread)).resolves.toEqual(REPORT);
    });

    describe("on a cloud or local thread", () => {
        const insertThread = async (fields: Record<string, unknown> = {}) =>
            (await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("threads", {
                        createdBy: ownerId,
                        mode: "text",
                        status: "active",
                        tags: [],
                        title: "t",
                        updatedAt: Date.now(),
                        userId: ownerId,
                        ...fields,
                    }),
            )) as string;

        const grant = async (threadId: string, userId: string, fields: Record<string, unknown> = {}) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.threadAccess.insert({ grantedAt: Date.now(), grantedBy: ownerId, ownerId, permission: "read", threadId, userId, ...fields }),
            );

        it("answers the owner with the cloud declaration", async () => {
            await expect(reportOf(await insertThread())).resolves.toMatchObject({ groups: { turns: { followUp: { kind: "steer" } } }, version: 1 });
        });

        it("answers a stranger with nothing", async () => {
            await expect(reportOf(await insertThread(), await insertUser())).resolves.toBeNull();
        });

        it("answers a live grantee with the cloud declaration, and an expired one with nothing", async () => {
            const threadId = await insertThread();
            const live = await insertUser();
            const expired = await insertUser();

            await grant(threadId, live);
            await grant(threadId, expired, { expiresAt: Date.now() - 1000 });

            await expect(reportOf(threadId, live)).resolves.toMatchObject({ groups: { turns: { followUp: { kind: "steer" } } } });
            await expect(reportOf(threadId, expired)).resolves.toBeNull();
        });

        it("answers a revoked grantee with nothing", async () => {
            const threadId = await insertThread();
            const grantee = await insertUser();
            const grantId = await grant(threadId, grantee);

            await expect(reportOf(threadId, grantee)).resolves.not.toBeNull();
            await harness.run(async (ctx: any) => await ctx.db.threadAccess.delete(grantId));
            await expect(reportOf(threadId, grantee)).resolves.toBeNull();
        });

        it("answers a viewer of a public-only thread with nothing", async () => {
            const threadId = await insertThread({ isPublic: true });

            await expect(reportOf(threadId, await insertUser())).resolves.toBeNull();
        });

        it("answers a live grantee of a host thread with nothing, and the owner with its report", async () => {
            const device = await pair(ownerId);
            const threadId = await openWith(device, REPORT);
            const grantee = await insertUser();

            await grant(threadId, grantee);
            await expect(reportOf(threadId, grantee)).resolves.toBeNull();
            await expect(reportOf(threadId)).resolves.toEqual(REPORT);
        });

        it("answers nobody, the owner included, for a locked thread", async () => {
            const threadId = await insertThread({ lockedAt: Date.now() });
            const grantee = await insertUser();

            await grant(threadId, grantee);
            await expect(reportOf(threadId)).resolves.toBeNull();
            await expect(reportOf(threadId, grantee)).resolves.toBeNull();
        });

        it("answers the owner of a thread on a local-browser endpoint with the local declaration, by endpoint type", async () => {
            const providers = {
                hosted: { enabled: true, models: [{ id: "shared-name" }], type: "openai-compatible" },
                laptop: { enabled: true, models: [{ id: "shared-name" }], type: "local-browser" },
            };

            await harness.run(async (ctx: any) => await ctx.db.insert("aiUserPreferences", { customAIProviders: providers, userId: ownerId }));

            const local = await insertThread({ model: "custom:laptop/shared-name" });
            const hosted = await insertThread({ model: "custom:hosted/shared-name" });
            const plain = await insertThread({ model: "shared-name" });

            await expect(reportOf(local)).resolves.toEqual(LOCAL_BROWSER_CAPABILITIES);
            await expect(reportOf(hosted)).resolves.toEqual(CLOUD_INTERACTIVE_CAPABILITIES);
            await expect(reportOf(plain)).resolves.toEqual(CLOUD_INTERACTIVE_CAPABILITIES);
        });
    });

    it("returns nothing to a stranger, for a host thread and an id that does not exist", async () => {
        const device = await pair(ownerId);
        const hostThread = await openWith(device, REPORT);
        const stranger = await insertUser();

        await expect(reportOf(hostThread, stranger)).resolves.toBeNull();
        await expect(reportOf("not-an-id", stranger)).resolves.toBeNull();
    });
});

const IMPORT_OPEN = {
    agentKey: "claude",
    agentLabel: "Claude Code",
    folderId: "f1",
    folderLabel: "neore",
    kind: "import_open",
    nativeSessionId: "native-1",
};
const IMPORT_TURN = (user: string, text: string, reasoning?: string) => {
    return { kind: "import_turn", text, user, ...(reasoning !== undefined && { reasoning }) };
};
const IMPORT_END = { kind: "import_end" };

/** What a host does for one saved session: open, post its turns in batches, end. Returns the thread and what the open said. */
const importSession = async (device: Paired, turns: ReturnType<typeof IMPORT_TURN>[], open: Record<string, unknown> = {}) => {
    const sessionId = "import-1";
    const opened = await ingest(device, { events: [{ ...IMPORT_OPEN, ...open }], sessionId });

    if (opened.status !== 200 || opened.json.ended === true) {
        return { opened, threadId: opened.json.threadId as string };
    }

    const threadId = opened.json.threadId as string;
    const sent = await ingest(device, { events: [...turns.slice(opened.json.next), IMPORT_END], firstSeq: opened.json.next, sessionId, threadId });

    return { opened, sent, threadId };
};

const transcriptOf = async (threadId: string) => {
    const rows = await messagesOf(threadId);

    return rows
        .toSorted((a, b) => a.order - b.order || a.stepOrder - b.stepOrder)
        .map((message) => {
            const content = message.message.content as string | { text: string }[];

            return [message.message.role, typeof content === "string" ? content : content.map((part) => part.text).join("")];
        });
};

const sessionRows = async () => await pageOf(async (ctx) => await ctx.db.acpSessions.findMany({}));

const threadRows = async () => await pageOf(async (ctx) => await ctx.db.threads.findMany({}));

describe("importing an agent's saved session", () => {
    const TURNS = [IMPORT_TURN("fix the bug", "Done.", "thinking"), IMPORT_TURN("and the tests", "Tests too.")];

    it("says nothing of a prompt the transcript has no answer to: nobody knows how that turn ended", async () => {
        const { threadId } = await importSession(await pair(ownerId), [IMPORT_TURN("fix the bug", ""), IMPORT_TURN("and the tests", "Done.")]);

        expect(await transcriptOf(threadId)).toEqual([
            ["user", "fix the bug"],
            ["user", "and the tests"],
            ["assistant", "Done."],
        ]);
    });

    it("writes the transcript as a host thread, in order, with the native id on the session", async () => {
        const device = await pair(ownerId);
        const { opened, sent, threadId } = await importSession(device, TURNS, { title: "Fix the bug" });

        expect(opened.json).toMatchObject({ ended: false, existing: false, next: 0 });
        expect(sent?.json).toMatchObject({ ended: true, next: 2 });
        await expect(row(threadId)).resolves.toMatchObject({
            hostAgentKey: "claude",
            hostDeviceId: device.deviceId,
            runner: "host",
            title: "Fix the bug",
            userId: ownerId,
        });
        await expect(transcriptOf(threadId)).resolves.toEqual([
            ["user", "fix the bug"],
            ["assistant", "Done."],
            ["user", "and the tests"],
            ["assistant", "Tests too."],
        ]);
        expect(await sessionRows()).toMatchObject([
            { agentKey: "claude", importedTurns: 2, importState: "done", nativeSessionId: "native-1", status: "ended", threadId },
        ]);
        expect(await assistantRepliesOf(threadId)).toHaveLength(2);
    });

    it("yields one thread when the same session is imported twice", async () => {
        const device = await pair(ownerId);
        const first = await importSession(device, TURNS);
        const again = await importSession(device, TURNS);

        expect(again.opened.json).toMatchObject({ ended: true, existing: true, next: 2, threadId: first.threadId });
        expect(await threadRows()).toHaveLength(1);
        expect(await sessionRows()).toHaveLength(1);
        expect(await messagesOf(first.threadId)).toHaveLength(4);
    });

    it("yields one thread and one copy of the transcript when two imports run at once", async () => {
        const device = await pair(ownerId);
        const [a, b] = await Promise.all([importSession(device, TURNS), importSession(device, TURNS)]);

        expect(a.threadId).toBe(b.threadId);
        expect(await threadRows()).toHaveLength(1);
        expect(await sessionRows()).toHaveLength(1);
        await expect(transcriptOf(a.threadId)).resolves.toHaveLength(4);
    });

    it("finds a session that ran here, and writes nothing into it", async () => {
        const device = await pair(ownerId);
        const live = await ingest(device, { events: [{ ...SESSION_OPEN, nativeSessionId: "native-1" }], sessionId: "live-1" });
        const imported = await importSession(device, TURNS);

        expect(imported.opened.json).toMatchObject({ ended: true, existing: true, threadId: live.json.threadId });
        expect(await threadRows()).toHaveLength(1);
        expect(await messagesOf(live.json.threadId)).toHaveLength(0);
        await expect(
            ingest(device, { events: [IMPORT_TURN("x", "y")], firstSeq: 0, sessionId: "live-1", threadId: live.json.threadId }),
        ).resolves.toMatchObject({ status: 403 });
    });

    it("learns the native id of a session the web started, when the host opens it", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await ingest(device, { events: [{ ...SESSION_OPEN, nativeSessionId: "native-1" }] });

        expect(await sessionRows()).toMatchObject([{ nativeSessionId: "native-1", threadId }]);
        await expect(importSession(device, TURNS)).resolves.toMatchObject({ opened: { json: { existing: true, threadId } } });
    });

    it("keeps an id of 256 UTF-8 bytes and drops one the computer's core would refuse (bytes, not characters)", async () => {
        const device = await pair(ownerId);
        const fits = "é".repeat(128);
        const first = await ingest(device, { events: [{ ...SESSION_OPEN, nativeSessionId: fits }], sessionId: "fits" });
        const long = await ingest(device, { events: [{ ...SESSION_OPEN, nativeSessionId: `${fits}é` }], sessionId: "long" });

        expect(first.status).toBe(200);
        expect(long.status).toBe(200);

        const rows = await sessionRows();

        expect(rows.find((entry) => entry.hostSessionId === "fits")?.nativeSessionId).toBe(fits);
        expect(rows.find((entry) => entry.hostSessionId === "long")?.nativeSessionId).toBeUndefined();
    });

    it("gives each user their own thread for the same agent session id", async () => {
        const other = await insertUser();
        const mine = await importSession(await pair(ownerId), TURNS);
        const theirs = await importSession(await pair(other), TURNS);

        expect(mine.threadId).not.toBe(theirs.threadId);
        expect(await threadRows()).toHaveLength(2);
    });

    it("keeps an agent's two sessions apart", async () => {
        const device = await pair(ownerId);
        const one = await importSession(device, TURNS);
        const two = await importSession(device, TURNS, { nativeSessionId: "native-2" });

        expect(one.threadId).not.toBe(two.threadId);
    });

    it("drops turns it holds and answers a gap with where to send from", async () => {
        const device = await pair(ownerId);
        const sessionId = "import-1";
        const { json } = await ingest(device, { events: [IMPORT_OPEN], sessionId });
        const { threadId } = json;

        await expect(ingest(device, { events: [IMPORT_TURN("c", "d")], firstSeq: 1, sessionId, threadId })).resolves.toMatchObject({
            json: { next: 0 },
            status: 409,
        });
        await ingest(device, { events: [IMPORT_TURN("a", "b")], firstSeq: 0, sessionId, threadId });
        // A resend that overlaps what is held writes only the new turn.
        await expect(
            ingest(device, { events: [IMPORT_TURN("a", "b"), IMPORT_TURN("c", "d"), IMPORT_END], firstSeq: 0, sessionId, threadId }),
        ).resolves.toMatchObject({
            json: { ended: true, next: 2 },
            status: 200,
        });
        await expect(transcriptOf(threadId)).resolves.toHaveLength(4);
    });

    it("refuses a post that mixes a turn's events with an import's, and one into another user's thread", async () => {
        const device = await pair(ownerId);
        const { threadId } = await importSession(device, TURNS);
        const stranger = await pair(await insertUser());

        await expect(ingest(device, { events: [IMPORT_TURN("a", "b"), TEXT("x")], firstSeq: 0, sessionId: "import-1", threadId })).resolves.toMatchObject({
            status: 403,
        });
        await expect(ingest(stranger, { events: [IMPORT_TURN("a", "b")], firstSeq: 2, sessionId: "import-1", threadId })).resolves.toMatchObject({
            status: 403,
        });
        await expect(ingest(device, { events: [IMPORT_TURN("a", "b")], firstSeq: 0, sessionId: "import-1", threadId, turnId: "t1" })).resolves.toMatchObject({
            status: 200,
        });
        await expect(messagesOf(threadId)).resolves.toHaveLength(4);
    });

    it("keeps a turn post from writing into an imported thread", async () => {
        const device = await pair(ownerId);
        const { threadId } = await importSession(device, TURNS);

        await expect(turn(device, threadId, "t9", 0, [START()])).resolves.toMatchObject({ status: 403 });
    });

    it("keeps the session of a soft-deleted thread, and imports again only once the thread is gone for good", async () => {
        const device = await pair(ownerId);
        const first = await importSession(device, TURNS);

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", first.threadId, { deleted: true }));

        // Undo must still find the session: nothing is deleted and no second thread is made.
        const second = await importSession(device, TURNS);

        expect(second.threadId).toBe(first.threadId);
        expect(second.opened.json).toMatchObject({ ended: true, existing: true });
        expect(await sessionRows()).toHaveLength(1);

        await harness.run(async (ctx: any) => {
            await ctx.runMutation(deleteSessionsOfThread, { threadId: first.threadId });
            await ctx.db.delete("threads", first.threadId);
        });
        expect(await sessionRows()).toHaveLength(0);

        const third = await importSession(device, TURNS);

        expect(third.threadId).not.toBe(first.threadId);
        await expect(transcriptOf(third.threadId)).resolves.toHaveLength(4);

        // A session left behind by anything else than a delete is replaced all the same.
        await harness.run(async (ctx: any) => await ctx.db.delete("threads", third.threadId));

        const fourth = await importSession(device, TURNS);

        expect(fourth.threadId).not.toBe(third.threadId);
    });

    it("replaces the session of a thread that vanished without it", async () => {
        const device = await pair(ownerId);
        const first = await importSession(device, TURNS);

        await harness.run(async (ctx: any) => await ctx.db.delete("threads", first.threadId));

        const second = await importSession(device, TURNS);

        expect(second.threadId).not.toBe(first.threadId);
        expect(await sessionRows()).toHaveLength(1);
    });

    it("does not restart an import whose thread was soft-deleted mid-way", async () => {
        const device = await pair(ownerId);
        const sessionId = "import-1";
        const { json } = await ingest(device, { events: [IMPORT_OPEN], sessionId });

        await ingest(device, { events: [IMPORT_TURN("fix the bug", "Done.")], firstSeq: 0, sessionId, threadId: json.threadId });
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", json.threadId, { deleted: true }));
        await expect(
            ingest(device, { events: [IMPORT_TURN("and the tests", "Tests too."), IMPORT_END], firstSeq: 1, sessionId, threadId: json.threadId }),
        ).resolves.toMatchObject({
            status: 403,
        });

        const again = await importSession(device, TURNS);

        expect(again.threadId).toBe(json.threadId);
        expect(again.opened.json).toMatchObject({ ended: true, existing: true });
        expect(await sessionRows()).toHaveLength(1);
    });

    it("lets another computer of the same user finish an unfinished import", async () => {
        const first = await pair(ownerId);
        const second = await pair(ownerId);
        const sessionId = "import-1";
        const { json } = await ingest(first, { events: [IMPORT_OPEN], sessionId });

        await ingest(first, { events: [TURNS[0]], firstSeq: 0, sessionId, threadId: json.threadId });

        const finished = await importSession(second, TURNS);

        expect(finished.opened.json).toMatchObject({ ended: false, existing: true, next: 1, threadId: json.threadId });
        expect(finished.sent?.json).toMatchObject({ ended: true, next: 2 });
        await expect(transcriptOf(json.threadId)).resolves.toHaveLength(4);
        expect(await sessionRows()).toMatchObject([{ deviceId: second.deviceId, importState: "done" }]);
        // The first computer no longer writes into it.
        await expect(ingest(first, { events: [TURNS[1]], firstSeq: 1, sessionId, threadId: json.threadId })).resolves.toMatchObject({ status: 403 });
    });

    it("closes the import when the end arrives after the backend already holds every turn of the post", async () => {
        const device = await pair(ownerId);
        const sessionId = "import-1";
        const { json } = await ingest(device, { events: [IMPORT_OPEN], sessionId });
        const three = [IMPORT_TURN("a", "1"), IMPORT_TURN("b", "2"), IMPORT_TURN("c", "3")];

        await ingest(device, { events: three, firstSeq: 0, sessionId, threadId: json.threadId });

        await expect(ingest(device, { events: [three[0], three[1], IMPORT_END], firstSeq: 0, sessionId, threadId: json.threadId })).resolves.toMatchObject({
            json: { ended: true, next: 3 },
            status: 200,
        });
        expect(await sessionRows()).toMatchObject([{ importedTurns: 3, importState: "done" }]);
        await expect(transcriptOf(json.threadId)).resolves.toHaveLength(6);
    });

    it("refuses an end that is not the last event", async () => {
        const device = await pair(ownerId);
        const { json } = await ingest(device, { events: [IMPORT_OPEN], sessionId: "import-1" });

        await expect(
            ingest(device, { events: [IMPORT_END, IMPORT_TURN("a", "b")], firstSeq: 0, sessionId: "import-1", threadId: json.threadId }),
        ).resolves.toMatchObject({
            status: 403,
        });
    });

    it("exports the native id and the import state with the session", async () => {
        const device = await pair(ownerId);

        await importSession(device, TURNS);

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(collectAcpSessionsForExport, { userId: ownerId }))) as {
            sessions: Record<string, unknown>[];
        };

        expect(exported.sessions).toMatchObject([{ importedTurns: 2, importState: "done", nativeSessionId: "native-1" }]);
    });

    it("takes the capability report the host builds from a handshake, on a live session and on an import", async () => {
        const device = await pair(ownerId);
        // The literal `reportFromHandshake` (apps/desktop/src/acp/capabilities.ts) produces.
        const capabilities = {
            groups: { sessions: { listNative: { degradation: "none", supported: true }, load: { reason: "not_offered", supported: false } } },
            reportedAt: 1_793_179_919_354,
            version: 1,
        };
        const live = await ingest(device, { events: [{ ...SESSION_OPEN, capabilities, nativeSessionId: "native-9" }], sessionId: "live-9" });
        const imported = await importSession(device, TURNS, { capabilities, nativeSessionId: "native-10" });

        expect(live.status).toBe(200);
        expect(imported.opened.status).toBe(200);

        const stored = await sessionRows();

        expect(stored.map((session) => session.capabilities)).toEqual([capabilities, capabilities]);
    });

    it("writes none of a post that would pass the cap", async () => {
        const device = await pair(ownerId);
        const { json } = await ingest(device, { events: [IMPORT_OPEN], sessionId: "import-1" });

        // A session that already holds all but one of the turns it may take.
        await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.acpSessions.findMany({});

            await ctx.db.patch("acpSessions", page[0]._id, { importedTurns: MAX_IMPORT_TURNS - 1 });
        });

        await expect(
            ingest(device, {
                events: [IMPORT_TURN("a", "b"), IMPORT_TURN("c", "d")],
                firstSeq: MAX_IMPORT_TURNS - 1,
                sessionId: "import-1",
                threadId: json.threadId,
            }),
        ).resolves.toMatchObject({ status: 403 });
        expect(await messagesOf(json.threadId)).toHaveLength(0);
        expect(await sessionRows()).toMatchObject([{ importedTurns: MAX_IMPORT_TURNS - 1 }]);
    });

    it("takes no more turns than the cap", async () => {
        const device = await pair(ownerId);
        const { json } = await ingest(device, { events: [IMPORT_OPEN], sessionId: "import-1" });
        const batch = Array.from({ length: 26 }, () => IMPORT_TURN("a", "b"));

        await expect(ingest(device, { events: batch, firstSeq: 0, sessionId: "import-1", threadId: json.threadId })).resolves.toMatchObject({ status: 403 });
    });
});

describe("whether the owner typed a prompt a computer saves", () => {
    const COMPUTER_MARK = [{ providerOptions: { neore: { notTyped: { draft: "computer" } } }, text: "fix the bug", type: "text" }];

    const promptsOf = async (threadId: string) => {
        const saved = await messagesOf(threadId);

        return saved
            .filter(({ message }) => message.role === "user")
            .map(({ message, typedHere }) => {
                return { content: message.content as unknown, typedHere: typedHere as unknown };
            });
    };

    it("is what the computer says, on the post that starts the turn", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await ingest(device, { events: [START(), TEXT("ok")], firstSeq: 0, threadId, turnId: "t1", typed: true });

        expect(await promptsOf(threadId)).toEqual([{ content: "fix the bug", typedHere: true }]);
    });

    it.each([
        ["a hook's prompt, or an older desktop's, which says nothing", {}],
        ["a prompt it says was not typed", { typed: false }],
    ])("is no for %s", async (_name, said) => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await ingest(device, { events: [START()], firstSeq: 0, threadId, turnId: "t1", ...said });

        expect(await promptsOf(threadId)).toEqual([{ content: COMPUTER_MARK, typedHere: undefined }]);
    });

    it.each([
        ["a server over SSH", { transport: "ssh" }, true],
        ["a machine paired by code", { transport: "headless" }, false],
        ["the person's own browser", { transport: "extension" }, false],
        ["a device another one speaks for", {}, true],
    ])("is no from %s, which has no window to type in, whatever it says", async (_name, kind, isVia) => {
        const desktop = await pair(ownerId);
        const device = await pair(ownerId);

        await harness.run(async (ctx: any) => await ctx.db.patch("devices", device.deviceId, { ...kind, ...(isVia && { viaDeviceId: desktop.deviceId }) }));

        const threadId = await openSession(device);

        await ingest(device, { events: [START()], firstSeq: 0, threadId, turnId: "t1", typed: true });

        expect(await promptsOf(threadId)).toEqual([{ content: COMPUTER_MARK, typedHere: undefined }]);
    });

    it("is never changed by a later post of the turn", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START()]);
        await ingest(device, { events: [START(), TEXT("ok")], firstSeq: 0, threadId, turnId: "t1", typed: true });

        expect(await promptsOf(threadId)).toEqual([{ content: COMPUTER_MARK, typedHere: undefined }]);
    });

    it.each([
        ["what they typed in the agent's window", { typed: true }, true],
        ["a hook's prompt, an older desktop's or words handed back from a running turn, which say nothing", {}, undefined],
        ["a prompt that had an earlier conversation in front of it", { carriesHandoff: true, typed: true }, undefined],
        ["a turn the agent began itself", { ownTurn: true, typed: true }, undefined],
    ])("notes the turn as begun by the person's own words alone for nothing but them: %s", async (_name, said, expected) => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await ingest(device, { events: [START("ownTurn" in said ? "" : undefined), TEXT("ok")], firstSeq: 0, threadId, turnId: "t1", ...said });

        const stream = await streamFor("t1");

        expect(stream).not.toBeNull();
        expect(stream?.hostOwnWords).toBe(expected);
    });

    it("is refused as anything but a yes or a no", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await expect(ingest(device, { events: [START()], firstSeq: 0, threadId, turnId: "t1", typed: "yes" as never })).resolves.toMatchObject({ status: 400 });
    });

    it("is no for every turn of an imported transcript, whatever the post says", async () => {
        const device = await pair(ownerId);
        const opened = await ingest(device, { events: [IMPORT_OPEN], sessionId: "import-1" });
        const threadId = opened.json.threadId as string;

        await ingest(device, { events: [IMPORT_TURN("fix the bug", "Done."), IMPORT_END], firstSeq: 0, sessionId: "import-1", threadId, typed: true });

        expect(await promptsOf(threadId)).toEqual([{ content: COMPUTER_MARK, typedHere: undefined }]);
    });
});

describe("a host turn", () => {
    it("shows the text so far to a second client, with the host states", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await expect(turn(device, threadId, "t1", 0, [START()])).resolves.toMatchObject({ json: { next: 1 }, status: 200 });

        const stream = await streamFor("t1");

        expect(stream).toMatchObject({ hostState: "received", producer: "host", status: "pending", threadId, userId: ownerId });

        await turn(device, threadId, "t1", 1, [TEXT("Looking at "), { kind: "reasoning", text: "hm" }, TEXT("the code")]);

        // Two clients (a reload, a second browser) read the same live queries.
        for (let client = 0; client < 2; client += 1) {
            const active = (await as(ownerId).query(streaming.getActiveStreamForThread as never, { threadId } as never)) as Record<string, any>;
            const body = (await as(ownerId).query(streaming.getStreamBody as never, { streamId: active.streamId } as never)) as Record<string, any>;

            expect(active).toMatchObject({ hostState: "running", streamId: stream?._id });
            expect(body).toMatchObject({ hostState: "running", reasoning: "hm", status: "streaming", text: "Looking at the code" });
        }
    });

    it("shows the latest plan and each tool call at its latest report while the turn runs, and keeps neither on the reply", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const plan = (status: "completed" | "in_progress") => {
            return { entries: [{ content: "Read the code", priority: "high", status }], kind: "plan" };
        };
        const tool = (status: "completed" | "in_progress") => {
            return { id: "c1", kind: "tool", status, title: "Run the tests", toolKind: "execute" };
        };

        await turn(device, threadId, "t1", 0, [START(), plan("in_progress"), tool("in_progress"), TEXT("Working"), plan("completed"), tool("completed")]);

        const stream = await streamFor("t1");
        const body = (await as(ownerId).query(streaming.getStreamBody as never, { streamId: stream?._id } as never)) as Record<string, any>;

        expect(body.hostActivity).toEqual({
            plan: [{ content: "Read the code", priority: "high", status: "completed" }],
            tools: [{ id: "c1", status: "completed", title: "Run the tests", toolKind: "execute" }],
        });

        await turn(device, threadId, "t1", 6, [{ kind: "turn_end", reason: "finished" }]);

        const after = (await as(ownerId).query(streaming.getStreamBody as never, { streamId: stream?._id } as never)) as Record<string, any>;
        const saved = ((await messagesOf(threadId)) as Record<string, any>[]).filter((message) => message.message?.role === "assistant");

        expect(after.hostActivity).toBeUndefined();
        expect(JSON.stringify(saved)).toContain("Working");
        expect(JSON.stringify(saved)).not.toContain("Read the code");
        expect(JSON.stringify(saved)).not.toContain("Run the tests");
    });

    it("shows a call's output and exit from its own event, and refuses an output past its tail or an exit code that is not whole", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const call = { id: "c1", kind: "tool", status: "completed", title: "Run", toolKind: "execute" };
        const printed = { id: "c1", kind: "tool_output" };

        await expect(turn(device, threadId, "t1", 0, [START(), call, { ...printed, output: "x".repeat(2001) }])).resolves.toMatchObject({ status: 400 });
        await expect(turn(device, threadId, "t1", 0, [START(), call, { ...printed, exit: { code: 1.5 }, output: "" }])).resolves.toMatchObject({ status: 400 });
        // The `tool` event keeps the shape its stored chunks were written in: output never rides on it.
        await expect(turn(device, threadId, "t1", 0, [START(), { ...call, output: "x" }])).resolves.toMatchObject({ status: 200 });
        await expect(
            turn(device, threadId, "t1", 1, [call, { ...printed, exit: { code: 1, signal: "SIGTERM" }, output: "x".repeat(2000) }]),
        ).resolves.toMatchObject({ status: 200 });

        const stream = await streamFor("t1");
        const body = (await as(ownerId).query(streaming.getStreamBody as never, { streamId: stream?._id } as never)) as Record<string, any>;

        expect(body.hostActivity.tools).toEqual([
            { exit: { code: 1, signal: "SIGTERM" }, id: "c1", output: "x".repeat(2000), status: "completed", title: "Run", toolKind: "execute" },
        ]);
    });

    it("refuses a plan past its limits", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const entries = Array.from({ length: 51 }, () => {
            return { content: "x", priority: "low", status: "pending" };
        });

        await expect(turn(device, threadId, "t1", 0, [START(), { entries, kind: "plan" }])).resolves.toMatchObject({ status: 400 });
        await expect(
            turn(device, threadId, "t1", 0, [START(), { entries: [{ content: "x".repeat(501), priority: "low", status: "pending" }], kind: "plan" }]),
        ).resolves.toMatchObject({ status: 400 });
        await expect(
            turn(device, threadId, "t1", 0, [START(), { entries: [{ content: "x", priority: "urgent", status: "pending" }], kind: "plan" }]),
        ).resolves.toMatchObject({ status: 400 });
    });

    it("reads back every host state through the live queries a second client uses", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const stateOf = async () => {
            const active = (await as(ownerId).query(streaming.getActiveStreamForThread as never, { threadId } as never)) as Record<string, any> | null;

            if (active === null) {
                return { active, body: null };
            }

            const body = (await as(ownerId).query(streaming.getStreamBody as never, { streamId: active.streamId } as never)) as Record<string, any>;

            return { active, body };
        };

        // `accepted`: the backend stored the turn and queued the call (the remote-control slice does this).
        const prompt = (await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("messages", {
                    message: { content: "hi", role: "user" },
                    order: 0,
                    status: "success",
                    stepOrder: 0,
                    text: "hi",
                    threadId,
                    tool: false,
                    userId: ownerId,
                }),
        )) as string;

        await harness.run(async (ctx: any) => {
            await createHostStream(ctx, { hostState: "accepted", messageId: prompt, threadId: threadId as never, turnId: "t1", userId: ownerId }, Date.now());
        });

        const accepted = await stateOf();

        expect(accepted.active).toMatchObject({ hostState: "accepted" });
        expect(accepted.body).toMatchObject({ hostState: "accepted", status: "pending" });

        // The first event the agent sends moves it to `running`.
        await turn(device, threadId, "t1", 0, [TEXT("x")]);

        const running = await stateOf();

        expect(running.body).toMatchObject({ hostState: "running", status: "streaming" });

        // The end: no active stream any more, and the row says `ended`.
        await turn(device, threadId, "t1", 1, [{ kind: "turn_end", reason: "finished" }]);

        const ended = await stateOf();

        expect(ended.active).toBeNull();
        expect(await streamField("t1", "hostState")).toBe("ended");

        // A local prompt is `received` as soon as its turn_start lands.
        await turn(device, threadId, "t2", 0, [START("again")]);

        const received = await stateOf();

        expect(received.body).toMatchObject({ hostState: "received", status: "pending" });
    });

    it("returns a host thread through the procedures the sidebar and the thread page use", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await expect(as(ownerId).query(agentThreads.getThread as never, { threadId } as never)).resolves.toMatchObject({ runner: "host" });

        const list = (await as(ownerId).query(composite.getThreadListData as never, {} as never)) as { threads?: Record<string, any>[] };

        expect(JSON.stringify(list)).toContain(threadId);
    });

    it("writes the stream row only when something it shows changed, not on every text post", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("a")]);

        const { cost } = await measureDb(async () => await turn(device, threadId, "t1", 2, [TEXT("b")]));

        // The read by turn id, and no patch: `getActiveStreamForThread` is live over this table.
        expect(cost.byTable.persistentStreams ?? 0, JSON.stringify(cost.byTable)).toBe(1);
    });

    it("drops a redelivered post and fills a gap from the 409", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("a")]);
        await turn(device, threadId, "t1", 2, [TEXT("b")]);

        const stream = await streamFor("t1");

        // The same post again, and an overlapping one: nothing is written twice.
        await expect(turn(device, threadId, "t1", 2, [TEXT("b")])).resolves.toMatchObject({ json: { next: 3 }, status: 200 });
        await expect(turn(device, threadId, "t1", 1, [TEXT("a"), TEXT("b"), TEXT("c")])).resolves.toMatchObject({ json: { next: 4 }, status: 200 });
        expect(await chunkTexts(stream?._id)).toEqual(["", "a", "b", "c"]);

        // A post that skips a seq answers 409 with where to resume, and writes nothing.
        const gap = await turn(device, threadId, "t1", 9, [TEXT("z")]);

        expect(gap).toMatchObject({ json: { next: 4 }, status: 409 });
        expect(await chunksOf(stream?._id)).toHaveLength(4);
        await expect(turn(device, threadId, "t1", 4, [TEXT("d")])).resolves.toMatchObject({ json: { next: 5 }, status: 200 });
    });

    it("saves the reply on turn_end, ends the stream and frees the session", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [
            START("hello"),
            TEXT("Done."),
            { kind: "reasoning", text: "thought" },
            { kind: "turn_end", reason: "finished" },
        ]);

        const stream = await streamFor("t1");
        const rows = await messagesOf(threadId);
        const reply = rows.find((message) => message.message.role === "assistant");

        expect(stream).toMatchObject({ hostEndReason: "finished", hostState: "ended", status: "done" });
        expect(rows.find((message) => message.message.role === "user")?.text).toBe("hello");
        expect(reply).toMatchObject({ provider: "acp-host", reasoning: "thought", status: "success" });
        expect(reply?.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "Done.", type: "text" }]);
        expect(await row(threadId)).toMatchObject({ status: "active" });
        await expect(as(ownerId).query(streaming.getActiveStreamForThread as never, { threadId } as never)).resolves.toBeNull();

        // A redelivery of the whole post, and anything after the end, changes nothing.
        await expect(turn(device, threadId, "t1", 0, [START("hello"), TEXT("Done.")])).resolves.toMatchObject({ json: { ended: true }, status: 200 });
        expect(await messagesOf(threadId)).toHaveLength(2);
    });

    it("answers a prompt the agent refused, or ended without a word, with the reason, in the chat's messages", async () => {
        const { getThreadUIMessages } = await import("../chat/functions");
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("one"), { kind: "turn_end", reason: "finished", stop: "refusal" }]);
        await turn(device, threadId, "t2", 0, [START("two"), { kind: "turn_end", reason: "finished" }]);
        // A word of a newer desktop does not cost the turn its end.
        await expect(turn(device, threadId, "t3", 0, [START("three"), { kind: "turn_end", reason: "finished", stop: "the_future" }])).resolves.toMatchObject({
            json: { ended: true },
            status: 200,
        });

        // The computer dropped the answer of a turn that thought and changed files before.
        await turn(device, threadId, "t4", 0, [
            START("four"),
            { kind: "reasoning", text: "thinking" },
            { error: "Dropped.", kind: "turn_end", reason: "finished", summary: { files: [{ added: 1, path: "a.ts", removed: 0 }] } },
        ]);

        const { page } = (await as(ownerId).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 50 }, threadId } as never)) as {
            page: Record<string, any>[];
        };
        const replies = page.filter((message) => message.role === "assistant").toSorted((a, b) => a.order - b.order);

        expect(replies.map((message) => message.hostStop)).toEqual(["refusal", "empty", "empty", "lost"]);
    });

    it("keeps whether a check ran after the last change on a reply that changed files, for the chat's owner alone", async () => {
        const { getThreadUIMessages } = await import("../chat/functions");
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const reader = await insertUser();
        const tool = (id: string, title: string, toolKind: string) => {
            return { id, kind: "tool", status: "completed", title, toolKind };
        };
        const ran = (id: string, code: number, exitOfTitle = true) => {
            return { exit: { code }, exitOfTitle, id, kind: "tool_output", output: "" };
        };
        const ended = { kind: "turn_end", reason: "finished", summary: { files: [{ added: 1, path: "a.ts", removed: 0 }] } };

        await turn(device, threadId, "t1", 0, [START("one"), tool("e", "Edit a.ts", "edit"), tool("c", "pnpm test", "execute"), ran("c", 1), ended]);
        // A check of an earlier turn says nothing about this one's changes.
        await turn(device, threadId, "t2", 0, [START("two"), tool("e", "Edit a.ts", "edit"), ended]);
        // A turn that changed no file has no line.
        await turn(device, threadId, "t3", 0, [START("three"), tool("c", "pnpm test", "execute"), ran("c", 0), { kind: "turn_end", reason: "finished" }]);
        // A computer that does not say the terminal ran the title, and one that dropped events.
        await turn(device, threadId, "t4", 0, [START("four"), tool("e", "Edit a.ts", "edit"), tool("c", "pnpm test", "execute"), ran("c", 0, false), ended]);
        await turn(device, threadId, "t5", 0, [START("five"), tool("e", "Edit a.ts", "edit"), { ...ended, dropped: true }]);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.threadAccess.insert({ grantedAt: Date.now(), grantedBy: ownerId, ownerId, permission: "read", threadId, userId: reader }),
        );

        const repliesOf = async (userId: string) => {
            const { page } = (await as(userId).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 50 }, threadId } as never)) as {
                page: Record<string, any>[];
            };

            return page.filter((message) => message.role === "assistant").toSorted((a, b) => a.order - b.order);
        };
        const owned = await repliesOf(ownerId);

        expect(owned.map((message) => message.hostCheck)).toEqual([
            { labels: ["pnpm test"], result: "failed" },
            { labels: [], result: "none" },
            undefined,
            { labels: ["pnpm test"], result: "unknown" },
            undefined,
        ]);
        // No part of a message carries it either.
        expect(JSON.stringify(owned.flatMap((message) => message.parts))).not.toContain("hostCheck");

        const read = await repliesOf(reader);

        expect(read.map((message) => message.hostChanges !== undefined)).toEqual([true, true, false, true, true]);
        expect(JSON.stringify(read)).not.toContain("hostCheck");
        expect(JSON.stringify(read)).not.toContain("pnpm test");
    });

    it("keeps the counts of a turn's tool calls on its reply, and nothing else of them, for the chat's owner alone", async () => {
        const { getThreadUIMessages } = await import("../chat/functions");
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const reader = await insertUser();
        const call = (id: string, toolKind: string, status = "completed") => {
            return { id, kind: "tool", status, title: "cat /home/me/SECRET-PATH", toolKind };
        };
        const printed = { exit: { code: 1 }, id: "c", kind: "tool_output", output: "SECRET-OUTPUT" };
        const ended = { kind: "turn_end", reason: "finished" };
        const done = [TEXT("Done."), ended];

        await turn(device, threadId, "t1", 0, [
            START("one"),
            call("a", "read", "in_progress"),
            call("a", "read"),
            call("c", "execute", "failed"),
            printed,
            call("d", "execute", "declined"),
            call("e", "SECRET-KIND"),
            { ...call("inner", "edit"), kind: "child_tool", spawnId: "e" },
            ...done,
        ]);
        // No call, events the computer dropped, an answer that did not arrive whole and a turn cut by a restart: no line.
        await turn(device, threadId, "t2", 0, [START("two"), ...done]);
        await turn(device, threadId, "t3", 0, [START("three"), call("a", "read"), TEXT("Done."), { ...ended, dropped: true }]);
        await turn(device, threadId, "t4", 0, [START("four"), call("a", "read"), TEXT("Done."), { ...ended, error: "Some output did not arrive." }]);
        await turn(device, threadId, "t5", 0, [START("five"), call("a", "read"), TEXT("Done."), { kind: "turn_end", reason: "interrupted" }]);
        // A turn that failed or was cancelled keeps its line, and more calls than the live view shows are all counted.
        await turn(device, threadId, "t6", 0, [START("six"), call("a", "edit"), TEXT("No."), { error: "broke", kind: "turn_end", reason: "failed" }]);
        await turn(device, threadId, "t7", 0, [START("seven"), ...Array.from({ length: 60 }, (_, index) => call(`r${String(index)}`, "search")), ...done]);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.threadAccess.insert({ grantedAt: Date.now(), grantedBy: ownerId, ownerId, permission: "read", threadId, userId: reader }),
        );

        const paginationOptions = { cursor: null, numItems: 50 };
        const repliesOf = async (userId: string) => {
            const { page } = (await as(userId).query(getThreadUIMessages as never, { paginationOpts: paginationOptions, threadId } as never)) as {
                page: Record<string, any>[];
            };

            return page.filter((message) => message.role === "assistant").toSorted((a, b) => a.order - b.order);
        };
        const owned = await repliesOf(ownerId);
        const counted = (kinds: Record<string, number>, failed = 0, declined = 0) => {
            return { declined, failed, kinds, unfinished: 0 };
        };

        expect(owned.map((message) => message.hostSteps)).toStrictEqual([
            counted({ other: 1, read: 1 }, 1, 1),
            undefined,
            undefined,
            undefined,
            undefined,
            counted({ edit: 1 }),
            counted({ search: 60 }),
        ]);
        // Counts only, and on the message alone: no title, path, output or word of the agent's for a kind, and no part carries it.
        expect(JSON.stringify(owned)).not.toContain("SECRET");
        expect(JSON.stringify(owned.flatMap((message) => message.parts))).not.toContain("hostSteps");

        // The first load of a chat is its own reader.
        const firstLoad = async (userId: string) => await as(userId).query(composite.getThreadWithData as never, { threadId } as never);

        expect(JSON.stringify(await firstLoad(ownerId))).toContain("hostSteps");

        for (const read of [await repliesOf(reader), await firstLoad(reader)]) {
            expect(JSON.stringify(read)).not.toContain("hostSteps");
            expect(JSON.stringify(read)).not.toContain("unfinished");
        }
    });

    it("tells a turn's helpers by name while it runs and by counts and times after, for the chat's owner alone", async () => {
        const { getThreadUIMessages } = await import("../chat/functions");
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const reader = await insertUser();
        const stranger = await insertUser();
        const spawn = (id: string, status: string) => {
            return { id, kind: "tool", status, title: `Check SECRET-${id}`, toolKind: "think" };
        };
        const said = (spawnId: string) => {
            return { field: "text", kind: "child_text", spawnId, text: "SECRET-WORDS" };
        };
        const ended = (spawnId: string, status: string, durationMs?: unknown) => {
            return { kind: "child_end", spawnId, status, ...(durationMs !== undefined && { durationMs }) };
        };
        // Seventeen helpers in one turn: every one is counted.
        const rest = Array.from({ length: 14 }, (_, index) => `x${String(index)}`);
        const running = [
            START("one"),
            spawn("a", "in_progress"),
            said("a"),
            spawn("b", "in_progress"),
            said("b"),
            spawn("c", "in_progress"),
            { id: "c1", kind: "child_tool", spawnId: "c", status: "completed", title: "cat SECRET-FILE", toolKind: "execute" },
            spawn("a", "completed"),
            ended("a", "completed", 58_000),
            ...rest.flatMap((id) => [spawn(id, "in_progress"), said(id), spawn(id, "completed"), ended(id, "completed")]),
        ];

        await turn(device, threadId, "t1", 0, running);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.threadAccess.insert({ grantedAt: Date.now(), grantedBy: ownerId, ownerId, permission: "read", threadId, userId: reader }),
        );

        const stream = await streamFor("t1");
        const bodyFor = async (userId: string) =>
            (await as(userId).query(streaming.getStreamBody as never, { streamId: stream?._id } as never)) as Record<string, any>;
        const body = await bodyFor(ownerId);
        const live = body.hostActivity.helpers;

        // The running ones first, the counts of all of them, and a bounded number of rows.
        expect(live).toMatchObject({ running: 2, total: 17 });
        expect(live.rows).toHaveLength(17);
        expect(live.rows.slice(0, 3)).toStrictEqual([
            { id: "b", status: "running", title: "Check SECRET-b" },
            { id: "c", status: "running", title: "Check SECRET-c" },
            { durationMs: 58_000, id: "a", status: "done", title: "Check SECRET-a" },
        ]);

        const granted = await bodyFor(reader);

        expect(granted.hostActivity).toBeUndefined();
        expect(JSON.stringify(granted)).not.toContain("SECRET");

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { isPublic: true }));

        expect(JSON.stringify(await bodyFor(stranger))).not.toContain("SECRET");

        // `b` failed, `c` is closed by the computer at the turn's end without its call having ended, and a bad time costs only the time.
        const finish = [
            spawn("b", "failed"),
            ended("b", "failed", -4),
            ended("c", "completed"),
            TEXT("Done."),
            { helperEvents: "whole", kind: "turn_end", reason: "finished" },
        ];

        const closed = finish.slice(0, -1);

        await expect(turn(device, threadId, "t1", running.length, closed)).resolves.toMatchObject({ status: 200 });

        const closing = await bodyFor(ownerId);

        expect(closing.hostActivity.helpers).toMatchObject({ running: 1, total: 17 });
        expect(closing.hostActivity.helpers.rows[0]).toStrictEqual({ id: "c", status: "running", title: "Check SECRET-c" });

        await expect(turn(device, threadId, "t1", running.length + closed.length, finish.slice(-1))).resolves.toMatchObject({ status: 200 });

        const repliesOf = async (userId: string) => {
            const { page } = (await as(userId).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 50 }, threadId } as never)) as {
                page: Record<string, any>[];
            };

            return page.filter((message) => message.role === "assistant");
        };
        const owned = await repliesOf(ownerId);
        const counts = { done: 15, failed: 1, stopped: 0, times: [{ durationMs: 58_000, result: "done" }], unfinished: 1 };

        expect(owned.map((message) => message.hostHelpers)).toStrictEqual([counts]);

        const [saved] = await assistantRepliesOf(threadId);

        expect(saved?.providerMetadata.neore.hostHelpers).toStrictEqual(counts);
        // The owner's read of the reply holds no name, title, word or command of a helper.
        expect(JSON.stringify(owned)).not.toContain("SECRET");

        const firstLoad = async (userId: string) => await as(userId).query(composite.getThreadWithData as never, { threadId } as never);

        expect(JSON.stringify(await firstLoad(ownerId))).toContain("hostHelpers");

        for (const read of [await repliesOf(reader), await firstLoad(reader)]) {
            expect(JSON.stringify(read)).not.toContain("hostHelpers");
            expect(JSON.stringify(read)).not.toContain("durationMs");
        }
    });

    it("names a helper with no state where none is known: left in the background, or heard again after its end", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const call = (id: string, status: string) => {
            return { id, kind: "tool", status, title: `Task ${id}`, toolKind: "think" };
        };
        const heard = (spawnId: string, text: string) => {
            return { field: "text", kind: "child_text", spawnId, text };
        };
        const events = [
            START("one"),
            call("a", "completed"),
            heard("a", "launched, and still at it"),
            call("b", "completed"),
            heard("b", "words"),
            { durationMs: 2000, kind: "child_end", spawnId: "b", status: "completed" },
            heard("b", ""),
        ];

        await expect(turn(device, threadId, "t1", 0, events)).resolves.toMatchObject({ status: 200 });

        const stream = await streamFor("t1");
        const body = (await as(ownerId).query(streaming.getStreamBody as never, { streamId: stream?._id } as never)) as Record<string, any>;

        expect(body.hostActivity.helpers).toStrictEqual({
            rows: [
                { id: "a", title: "Task a" },
                { id: "b", title: "Task b" },
            ],
            running: 0,
            total: 2,
        });

        await turn(device, threadId, "t1", events.length, [TEXT("Done."), { helperEvents: "whole", kind: "turn_end", reason: "finished" }]);

        const [reply] = await assistantRepliesOf(threadId);

        expect(reply?.providerMetadata.neore.hostHelpers).toStrictEqual({ untold: true });
    });

    it("marks a turn whose helpers ran and are not told, and counts them only on the computer's word", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const events = [
            START(),
            { id: "a", kind: "tool", status: "completed", title: "Task", toolKind: "think" },
            { field: "text", kind: "child_text", spawnId: "a", text: "words" },
            { kind: "child_end", spawnId: "a", status: "completed" },
        ];
        const ended = { kind: "turn_end", reason: "finished" };
        const ends = [
            // Output the computer dropped while the backend was out of reach, and a restart.
            { ...ended, dropped: true, helperEvents: "whole" },
            { helperEvents: "whole", kind: "turn_end", reason: "interrupted" },
            // A helper's event lost on the computer, and an app that says nothing of it.
            { ...ended, helperEvents: "lost" },
            ended,
            // The whole turn.
            { ...ended, helperEvents: "whole" },
        ];

        for (const [index, end] of ends.entries()) {
            await turn(device, threadId, `t${String(index)}`, 0, [...events, TEXT("Done."), end]);
        }

        const replies = await assistantRepliesOf(threadId);
        const untold = { untold: true };

        expect(replies.map((reply) => reply.providerMetadata.neore.hostHelpers)).toStrictEqual([
            untold,
            untold,
            untold,
            untold,
            { done: 1, failed: 0, stopped: 0, times: [], unfinished: 0 },
        ]);
        // A loss of a helper's says nothing against the turn's own steps.
        expect(replies.map((reply) => reply.providerMetadata.neore.hostSteps !== undefined)).toStrictEqual([false, false, true, true, true]);
    });

    it("saves the mark on a turn the web stopped with only helpers to show, and none on one with no helper", async () => {
        const { getThreadUIMessages } = await import("../chat/functions");
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const call = { id: "a", kind: "tool", status: "in_progress", title: "Task", toolKind: "think" };
        const stop = async () => await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

        await turn(device, threadId, "t1", 0, [START("one"), call, { field: "text", kind: "child_text", spawnId: "a", text: "words" }]);
        await stop();
        await turn(device, threadId, "t2", 0, [START("two"), call, TEXT("Hm")]);
        await stop();

        const { page } = (await as(ownerId).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 50 }, threadId } as never)) as {
            page: Record<string, any>[];
        };
        const replies = page.filter((message) => message.role === "assistant").toSorted((a, b) => a.order - b.order);

        expect(replies.map((message) => message.hostHelpers)).toStrictEqual([{ untold: true }, undefined]);
    });

    it("keeps no counts on a turn the web stopped: what the computer had not posted yet is refused", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("one"), { id: "a", kind: "tool", status: "completed", title: "t", toolKind: "read" }, TEXT("Hm")]);
        await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

        const [reply] = await repliesOfThread(threadId);

        expect(reply?.providerMetadata.neore).not.toHaveProperty("hostSteps");
    });

    it("says how long a turn was from the computer's own timing alone, and none where that is absent or no length", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const read = { id: "a", kind: "tool", status: "completed", title: "t", toolKind: "read" };
        // What is no whole number from 0 to the turn cap costs the time, never the post.
        const sent = [61_000, 0, HOST_TURN_MAX_MS, undefined, -1, 1.5, HOST_TURN_MAX_MS + 1, "61000", null];

        for (const [index, durationMs] of sent.entries()) {
            const answer = await turn(device, threadId, `t${String(index)}`, 0, [
                START(String(index)),
                read,
                TEXT("Done."),
                { kind: "turn_end", reason: "finished", ...(durationMs !== undefined && { durationMs }) },
            ]);

            expect(answer.status).toBe(200);
        }

        const replies = await repliesOfThread(threadId);

        expect(replies.map((reply) => reply.providerMetadata.neore.hostSteps.durationMs)).toStrictEqual([
            61_000,
            0,
            HOST_TURN_MAX_MS,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
        ]);
    });

    it("keeps the computer's timing of a turn whose end arrives after an outage, and of one the agent began itself", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const read = { id: "a", kind: "tool", status: "completed", title: "t", toolKind: "read" };
        const ended = { durationMs: 60_000, kind: "turn_end", reason: "finished" };

        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            await turn(device, threadId, "t1", 0, [START("one"), read]);
            // Out of reach past the reaper's window: the turn is given up, and taken up again by the post that ends it.
            vi.setSystemTime(Date.now() + HOST_STREAM_IDLE_MS + 60 * 60_000);
            await reap();
            await turn(device, threadId, "t1", 2, [TEXT("Done."), ended]);
            await ingest(device, { events: [START(""), read, TEXT("Done."), ended], firstSeq: 0, ownTurn: true, threadId, turnId: "t2" });
        } finally {
            vi.useRealTimers();
        }

        const replies = await repliesOfThread(threadId);

        expect(replies.map((reply) => reply.providerMetadata.neore.hostSteps.durationMs)).toStrictEqual([60_000, 60_000]);
    });

    it("adds nothing after a slash command of the agent's own that ended without a word, but tells any other prompt", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await ingest(device, { events: [{ at: 1000, availableCommands: [{ description: "Shorten the session", name: "compact" }], kind: "session_state" }] });
        await turn(device, threadId, "t1", 0, [START("/compact keep the plan"), { kind: "turn_end", reason: "finished" }]);

        expect(await assistantRepliesOf(threadId)).toHaveLength(0);

        await turn(device, threadId, "t2", 0, [START("/usr/bin is empty, why?"), { kind: "turn_end", reason: "finished" }]);

        const replies = await assistantRepliesOf(threadId);

        expect(replies.map((reply) => reply.providerMetadata.neore.hostStop)).toEqual(["empty"]);
    });

    it("saves no reply into a thread deleted during the turn, and ends the session when the desktop reopens it", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("hello"), TEXT("half")]);
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { deleted: true }));
        await turn(device, threadId, "t1", 2, [{ kind: "turn_end", reason: "finished" }]);

        const saved = await messagesOf(threadId);

        expect(saved.filter((message) => message.message.role === "assistant")).toHaveLength(0);

        const reopened = await ingest(device, { events: [SESSION_OPEN] });

        expect(reopened.json).toMatchObject({ ended: true, threadId });
    });

    it("ends an interrupted turn as a failed reply that says why", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("half"), { kind: "turn_end", reason: "interrupted" }]);

        const stream = await streamFor("t1");
        const [reply] = await assistantRepliesOf(threadId);

        expect(stream).toMatchObject({ hostEndReason: "interrupted", hostState: "ended", status: "error" });
        expect(reply).toMatchObject({ status: "failed" });
        expect(reply?.error).toMatch(RESTARTED);
    });

    it("saves a regenerate beside the earlier reply, as a sibling", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("question"), TEXT("first answer"), { kind: "turn_end", reason: "finished" }]);

        const first = await streamFor("t1");
        const promptId = first?.messageId as string;

        // The backend queues a regenerate for the same prompt (the remote-control slice does this through /hosts/send).
        await harness.run(async (ctx: any) => {
            await createHostStream(
                ctx,
                { hostState: "accepted", messageId: promptId, regenerate: true, threadId: threadId as never, turnId: "t2", userId: ownerId },
                Date.now(),
            );
        });
        await turn(device, threadId, "t2", 0, [TEXT("second answer"), { kind: "turn_end", reason: "finished" }]);

        const replies = await assistantRepliesOf(threadId);
        const [older, newer] = replies.toSorted((a, b) => a._creationTime - b._creationTime);

        expect(replies).toHaveLength(2);
        expect(older?.order).toBe(newer?.order);
        expect(newer?.parentMessageId).toBe(promptId);
        expect(await rowField(threadId, "activeLeafMessageId")).toBe(newer?._id);
        expect(newer?.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "second answer", type: "text" }]);
    });

    it("tracks the permission requests the agent is waiting on", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const askForTool = { kind: "permission_request", options: [{ kind: "allow_once", name: "Allow", optionId: "o1" }], requestId: "r1", tool: "Bash" };

        await turn(device, threadId, "t1", 0, [START(), askForTool]);
        expect(await streamField("t1", "hostPendingPermissions")).toEqual(["r1"]);

        // A rule on the computer answered another request, which nobody was asked about: this one still waits.
        await turn(device, threadId, "t1", 2, [{ byRule: true, kind: "permission_resolved", outcome: "allowed", requestId: "ruled" }]);
        expect(await streamField("t1", "hostPendingPermissions")).toEqual(["r1"]);
        await turn(device, threadId, "t1", 3, [{ kind: "permission_resolved", outcome: "allowed", requestId: "r1" }]);
        expect(await streamField("t1", "hostPendingPermissions")).toBeUndefined();
    });

    describe("the inbox row for a permission the agent waits on", () => {
        const ask = (requestId: string, extra: Record<string, unknown> = {}) => {
            return { kind: "permission_request", options: [{ kind: "allow_once", name: "Allow", optionId: "o1" }], requestId, tool: "Bash", ...extra };
        };
        const resolved = (requestId: string) => {
            return { kind: "permission_resolved", outcome: "allowed", requestId };
        };
        const inbox = async (userId: string = ownerId) => await pageOf(async (ctx) => await ctx.db.notifications.findMany({ where: { userId } }));
        // The harness cannot dispatch a job scheduled by reference (as in `locked-redact.test.ts`), and records no function path for a
        // procedure this suite registers. Each queued alert is the harness job whose arguments a `runAfterOnShard` call made for
        // `raiseHostPermissionAlert` carried; it is run once with them, as the scheduler would after its delay, which the first test pins separately.
        const alertKey = (args: { pauseSeq?: unknown; requestId?: unknown; streamId?: unknown }) =>
            `${String(args.streamId)}:${String(args.pauseSeq)}:${String(args.requestId)}`;
        const alertJobs = () => {
            const queued = new Set(
                scheduling.mock.calls
                    .filter((call) => call[2] === internal.acp.ingest.raiseHostPermissionAlert)
                    .map((call) => alertKey(call[3] as { pauseSeq: number; requestId: string; streamId: string })),
            );

            return harness.scheduler.list().filter((job) => queued.has(alertKey(job.args)));
        };
        let ran = new Set<string>();
        let scheduling: MockInstance<(typeof import("../lib/shard-scheduler"))["runAfterOnShard"]>;

        beforeEach(async () => {
            ran = new Set();
            scheduling = vi.spyOn(await import("../lib/shard-scheduler"), "runAfterOnShard");
        });

        afterEach(() => {
            scheduling.mockRestore();
        });

        /** The wait is over: every queued alert job that has not run yet runs. */
        const graceElapses = async () => {
            for (const job of alertJobs()) {
                if (ran.has(job.id)) {
                    continue;
                }

                ran.add(job.id);
                await harness.run(async (ctx: any) => await ctx.runMutation(raiseHostPermissionAlert, job.args as never));
            }
        };
        /** A pause is open on `t1`, its row (if any) not yet written. */
        const openPause = async (requestId = "r1") => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), ask(requestId)]);

            return { device, threadId };
        };

        it("writes nothing at once: the row comes only when the grace period has passed", async () => {
            await openPause();

            expect(await inbox()).toHaveLength(0);
            expect(alertJobs()).toHaveLength(1);
            expect(alertJobs().map((job) => job.scheduledFor - job.enqueuedAt)).toEqual([HOST_PERMISSION_ALERT_GRACE_MS]);

            await graceElapses();
            expect(await inbox()).toHaveLength(1);
        });

        it("writes one row for the owner after the grace period, with the thread's own link and title and nothing of the request", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);
            const secretLooking = {
                command: "rm -rf the-secret-folder",
                folder: "/home/me/customer-ledger",
                options: [{ kind: "allow_once", name: "Allow the-secret-option", optionId: "o1" }],
                target: "/home/me/private-notes.txt",
                tool: "ShellRunner",
            };

            await turn(device, threadId, "t1", 0, [START(), ask("r1", secretLooking)]);

            // Nothing of the request is even held by the scheduled job.
            expect(JSON.stringify(alertJobs().map((job) => job.args))).not.toMatch(REQUEST_TEXT);

            await graceElapses();

            const rows = await inbox();
            const thread = await row(threadId);

            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ link: `/chat/${threadId}`, title: thread?.title ?? "Chat", type: "tool_approval", userId: ownerId });
            const stream = await streamFor("t1");

            expect(rows[0]?.dedupeKey).toBe(`host_permission:${stream?._id}:1`);
            expect(rows[0]?.readAt).toBeUndefined();
            // A host request has no approval id: the phone's actions for it are built from the row's key, not from an approval.
            expect(rows[0]?.approvalId).toBeUndefined();
            expect(rows[0]?.body).toBeUndefined();
            expect(JSON.stringify(rows[0])).not.toMatch(REQUEST_TEXT);
        });

        it("writes no row for a post that carries no request", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), TEXT("working")]);
            await graceElapses();

            expect(alertJobs()).toHaveLength(0);
            expect(await inbox()).toHaveLength(0);
        });

        it("writes no row for a request answered within the grace period", async () => {
            const { device, threadId } = await openPause();

            await turn(device, threadId, "t1", 2, [resolved("r1")]);
            await graceElapses();

            expect(await streamField("t1", "hostPendingPermissions")).toBeUndefined();
            expect(await inbox()).toHaveLength(0);
        });

        it("marks the row read when the request is answered after it was written, and leaves a later pause's row unread", async () => {
            const { device, threadId } = await openPause();

            await graceElapses();
            const [written] = await inbox();

            expect(written?.readAt).toBeUndefined();

            await turn(device, threadId, "t1", 2, [resolved("r1")]);

            const [first] = await inbox();

            expect(first?.readAt).toEqual(expect.any(Number));

            await turn(device, threadId, "t1", 3, [ask("r2")]);
            await graceElapses();

            const rows = await inbox();
            const unread = rows.filter((r) => r.readAt === undefined);

            expect(rows).toHaveLength(2);
            expect(unread).toHaveLength(1);
            expect(unread[0]?.dedupeKey).toMatch(PAUSE_AT_SLOT_3);
        });

        it("marks the row read when the pause closes in the post that answers it and opens the next", async () => {
            const { device, threadId } = await openPause();

            await graceElapses();
            await turn(device, threadId, "t1", 2, [resolved("r1"), ask("r2")]);

            const rows = await inbox();

            expect(rows).toHaveLength(1);
            expect(rows[0]?.readAt).toEqual(expect.any(Number));
            // …and the new pause gets its own job, so its row follows after its own grace period.
            expect(alertJobs().filter((job) => !ran.has(job.id))).toHaveLength(1);

            await graceElapses();

            expect(await inbox()).toHaveLength(2);
        });

        it("marks the row read when the turn ends with the request still waiting", async () => {
            const { device, threadId } = await openPause();

            await graceElapses();
            await turn(device, threadId, "t1", 2, [{ kind: "turn_end", reason: "cancelled" }]);

            const rows = await inbox();

            expect(rows).toHaveLength(1);
            expect(rows[0]?.readAt).toEqual(expect.any(Number));
        });

        it("marks the row read when the person stops the turn", async () => {
            const { threadId } = await openPause();

            await graceElapses();
            await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

            const rows = await inbox();

            expect(rows).toHaveLength(1);
            expect(rows[0]?.readAt).toEqual(expect.any(Number));
        });

        it("writes no row once the turn ended or was stopped inside the grace period", async () => {
            const { device, threadId } = await openPause();

            await turn(device, threadId, "t1", 2, [{ kind: "turn_end", reason: "finished" }]);
            await graceElapses();

            expect(await inbox()).toHaveLength(0);

            const second = await pair(ownerId);
            const other = await openSession(second);

            await turn(second, other, "t2", 0, [START(), ask("r9")]);
            await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId: other }));
            await graceElapses();

            expect(await inbox()).toHaveLength(0);
        });

        it("writes no second row when the job runs twice", async () => {
            await openPause();

            const [job] = alertJobs();

            await graceElapses();
            await harness.run(async (ctx: any) => await ctx.runMutation(raiseHostPermissionAlert, job?.args as never));
            await harness.run(async (ctx: any) => await ctx.runMutation(raiseHostPermissionAlert, job?.args as never));

            expect(await inbox()).toHaveLength(1);
        });

        it("writes nothing for a stale job whose request was answered while a later request opened a new pause", async () => {
            const { device, threadId } = await openPause();
            const [stale] = alertJobs();

            await turn(device, threadId, "t1", 2, [resolved("r1"), ask("r2")]);

            expect(alertJobs()).toHaveLength(2);

            await graceElapses();

            const rows = await inbox();

            expect(rows).toHaveLength(1);
            const stream = await streamFor("t1");

            expect(rows[0]?.dedupeKey).toBe(`host_permission:${stream?._id}:3`);
            // The first pause's job, run late by hand, writes nothing either.
            await harness.run(async (ctx: any) => await ctx.runMutation(raiseHostPermissionAlert, stale?.args as never));
            expect(await inbox()).toHaveLength(1);
        });

        it("schedules no second job for a request made while the first still waits, in the same post or a later one", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), ask("r1"), ask("r2")]);
            await turn(device, threadId, "t1", 3, [ask("r3")]);

            expect(await streamField("t1", "hostPendingPermissions")).toEqual(["r1", "r2", "r3"]);
            expect(alertJobs()).toHaveLength(1);

            await graceElapses();

            expect(await inbox()).toHaveLength(1);
        });

        // The pause is judged by what still waits in it: r1 answered, r2 still waiting after the grace period.
        it("still writes the row when the request that opened the pause is answered while another waits", async () => {
            const { device, threadId } = await openPause();

            await turn(device, threadId, "t1", 2, [ask("r2")]);
            await turn(device, threadId, "t1", 3, [resolved("r1")]);
            await graceElapses();

            expect(await streamField("t1", "hostPendingPermissions")).toEqual(["r2"]);
            expect(await inbox()).toHaveLength(1);
        });

        it("writes one job when the same post is delivered again, and when a post is replayed with new events after it", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), ask("r1")]);
            await turn(device, threadId, "t1", 0, [START(), ask("r1")]);
            await turn(device, threadId, "t1", 0, [START(), ask("r1"), TEXT("more")]);

            // Each delivery that was dropped as a repeat scheduled nothing, so the row count below is not just `notify()` dropping a duplicate key.
            expect(alertJobs()).toHaveLength(1);

            await graceElapses();

            expect(await inbox()).toHaveLength(1);
        });

        it("writes a row for each pause: one that starts after every request was answered is a new wait", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), ask("r1")]);
            await graceElapses();
            await turn(device, threadId, "t1", 2, [resolved("r1")]);
            await turn(device, threadId, "t1", 3, [ask("r2")]);
            await graceElapses();
            // One post that answers the open request and asks for another is a new pause as well.
            await turn(device, threadId, "t1", 4, [resolved("r2"), ask("r3")]);
            await graceElapses();

            expect(await inbox()).toHaveLength(3);
        });

        it("schedules nothing for a request answered in the post that made it", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), ask("r1"), resolved("r1")]);
            await graceElapses();

            expect(alertJobs()).toHaveLength(0);
            expect(await inbox()).toHaveLength(0);
        });

        it("schedules nothing for a turn that ends in the post that made the request", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), ask("r1"), { kind: "turn_end", reason: "cancelled" }]);
            await graceElapses();

            expect(alertJobs()).toHaveLength(0);
            expect(await inbox()).toHaveLength(0);
        });

        it("names a locked chat, never its title", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now(), title: "Salary talks" }));
            await turn(device, threadId, "t1", 0, [START(), ask("r1")]);
            await graceElapses();

            const rows = await inbox();

            expect(await streamField("t1", "hostPendingPermissions")).toEqual(["r1"]);
            expect(rows).toHaveLength(1);
            expect(rows[0]?.title).toBe("Locked chat");
            expect(JSON.stringify(rows[0])).not.toContain("Salary");
        });

        it("writes no row once the owner's account deletion is underway, and the post still lands", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await harness.run(async (ctx: any) => {
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "processing",
                    userEmail: "gone@example.com",
                    userId: ownerId,
                });
            });

            const result = await turn(device, threadId, "t1", 0, [START(), ask("r1")]);

            await graceElapses();

            expect(result.status).toBe(200);
            expect(await streamField("t1", "hostPendingPermissions")).toEqual(["r1"]);
            expect(await inbox()).toHaveLength(0);
        });

        it("writes no row for a thread deleted inside the grace period", async () => {
            const { threadId } = await openPause();

            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { deleted: true }));
            await graceElapses();

            expect(await inbox()).toHaveLength(0);
        });

        it("does not fail the post when the job cannot be scheduled", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            scheduling.mockRejectedValueOnce(new Error("the scheduler refused"));

            const result = await turn(device, threadId, "t1", 0, [START(), ask("r1")]);

            // The post tried to schedule the alert, was refused, and still went through.
            expect(scheduling.mock.calls.filter((call) => (call[2] as unknown) === internal.acp.ingest.raiseHostPermissionAlert)).toHaveLength(1);
            expect(result.status).toBe(200);
            expect(await streamField("t1", "hostPendingPermissions")).toEqual(["r1"]);
            expect(alertJobs()).toHaveLength(0);
            expect(await inbox()).toHaveLength(0);
        });

        it("does not fail the job when the row cannot be written", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const guard = await import("../gdpr/deletion-guard");
            const writeFails = vi.spyOn(guard, "isAccountDeletionUnderway").mockRejectedValueOnce(new Error("the write failed"));

            const result = await turn(device, threadId, "t1", 0, [START(), ask("r1")]);

            await graceElapses();

            const warned = warn.mock.calls.some((call) => String(call[0]).includes("Failed to write a tool_approval notification"));

            writeFails.mockRestore();
            warn.mockRestore();

            expect(warned).toBe(true);
            expect(result.status).toBe(200);
            expect(await streamField("t1", "hostPendingPermissions")).toEqual(["r1"]);
            expect(await inbox()).toHaveLength(0);
        });

        it("writes no row for a device that is not the thread's owner's, nor a post into another user's thread", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);
            const strangerId = await insertUser();
            const foreign = await pair(strangerId);

            const refused = await turn(foreign, threadId, "t1", 0, [START(), ask("r1")]);

            await graceElapses();

            expect(refused.status).not.toBe(200);
            expect(alertJobs()).toHaveLength(0);
            expect(await inbox()).toHaveLength(0);
            expect(await inbox(strangerId)).toHaveLength(0);
            expect(await streamFor("t1")).toBeNull();
        });
    });
});

describe("ingest refusals", () => {
    const authFailures = async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const stranger = await insertUser();
        const other = await pair(stranger);

        return { device, other, strangerId: stranger, threadId };
    };

    it("answers 401 to an unknown device, a revoked one, a bad signature and a stale post, and moves no limit", async () => {
        const { device, other, strangerId, threadId } = await authFailures();
        const events = [START()];

        // The revoke is a client call with a limit of its own; do it first so only the posts are measured.
        await as(strangerId).mutation(devices.revokeDevice as never, { deviceId: other.deviceId } as never);
        resetOwnerCache();

        const rowsBefore = await rateLimitCount();

        const unknown = { ...device, deviceId: "no-such-device" };

        await expect(turn(unknown, threadId, "t1", 0, events)).resolves.toMatchObject({ status: 401 });

        const forged = await ingest(device, { events, firstSeq: 0, threadId, turnId: "t1" }, { secret: "f".repeat(64) });

        expect(forged.status).toBe(401);

        const stale = await ingest(device, { events, firstSeq: 0, issuedAt: Date.now() - 60 * 60_000, threadId, turnId: "t1" });

        expect(stale.status).toBe(401);

        await expect(turn(other, threadId, "t1", 0, events)).resolves.toMatchObject({ status: 401 });

        expect(await streamFor("t1")).toBeNull();
        expect(await rateLimitCount()).toBe(rowsBefore);
    });

    it("takes a server's turn under the server's own device, and only when it is signed with the server's own secret", async () => {
        const desktop = await pair(ownerId);
        const registered = (await signedIn(harness, ownerId).mutation(
            devices.registerDevice as never,
            { name: "build-box", platform: "linux", viaDeviceId: desktop.deviceId } as never,
        )) as { deviceId: string; secret: string };
        const server: Paired = { ...registered, userId: ownerId };

        // The server is a device of its own: the post names it, and it opens a host thread like any computer.
        const threadId = await openSession(server);
        const posted = await turn(server, threadId, "srv-1", 0, [START(), TEXT("built")]);

        expect(posted.status).toBe(200);
        const stream = await streamFor("srv-1");

        expect(stream?.hostState).toBe("running");

        // The desktop signs for itself with its own secret. A post naming the server and signed with that secret is
        // forged, whoever holds it, and so is a post naming the desktop signed with the server's.
        const rowsBefore = await rateLimitCount();
        const events = [TEXT("more")];

        await expect(ingest(server, { events, firstSeq: 2, threadId, turnId: "srv-1" }, { secret: desktop.secret })).resolves.toMatchObject({ status: 401 });
        await expect(ingest(desktop, { events, firstSeq: 0, threadId, turnId: "srv-2" }, { secret: server.secret })).resolves.toMatchObject({ status: 401 });
        expect(await rateLimitCount()).toBe(rowsBefore);
        expect(await streamFor("srv-2")).toBeNull();
    });

    it("answers 401 to a body that is not a signed post, 413 past the cap", async () => {
        await expect(hostIngestHttpAction(httpContext(), request("not json"))).resolves.toHaveProperty("status", 401);
        await expect(hostIngestHttpAction(httpContext(), request({ payload: "{}", signature: "x" }))).resolves.toHaveProperty("status", 401);
        await expect(hostIngestHttpAction(httpContext(), request("x".repeat(300 * 1024)))).resolves.toHaveProperty("status", 413);
    });

    it("answers 401 to a signature that is not 64 hex characters, before any device is looked up", async () => {
        const device = await pair(ownerId);
        const { payload } = await signed(device, { events: [START()] });
        let lookups = 0;
        const context = httpContext() as unknown as { runQuery: (ref: never, args: never) => Promise<unknown> };
        const counted = {
            ...context,
            runQuery: async (ref: never, args: never) => {
                lookups += 1;

                return await context.runQuery(ref, args);
            },
        } as never;

        for (const signature of ["a".repeat(65), "a".repeat(5000), "g".repeat(64), ""]) {
            const response = await hostIngestHttpAction(counted, request({ payload, signature }));

            expect(response.status).toBe(401);
        }

        expect(lookups).toBe(0);
    });

    it("answers 400 to a session, turn or thread id past 128 characters", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const long = "x".repeat(129);

        await expect(ingest(device, { events: [SESSION_OPEN], sessionId: long })).resolves.toMatchObject({ status: 400 });
        await expect(turn(device, threadId, long, 0, [START()])).resolves.toMatchObject({ status: 400 });
        await expect(turn(device, long, "t1", 0, [START()])).resolves.toMatchObject({ status: 400 });
    });

    it("counts the body, not the Content-Length the sender claims", async () => {
        const big = request("y".repeat(300 * 1024), { "content-length": "10" });

        await expect(readCappedBody(big, 256 * 1024)).resolves.toBeNull();
        await expect(readCappedBody(request("small"), 256 * 1024)).resolves.toBe("small");
    });

    it("stops an address that floods before any database is touched", () => {
        const now = Date.now();

        for (let count = 0; count < INGEST_FLOOD_LIMIT_PER_MINUTE; count += 1) {
            expect(floodAllowed(FLOODER, now)).toBe(true);
        }

        expect(floodAllowed(FLOODER, now)).toBe(false);
        expect(floodAllowed(NEIGHBOUR, now)).toBe(true);
        expect(floodAllowed(FLOODER, now + 61_000)).toBe(true);
    });

    it("refuses a post into another user's thread, and into a thread that is not a host thread", async () => {
        const { device, other, threadId } = await authFailures();
        const strangerThread = await openSession(other);
        const cloudThread = (await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "cloud", userId: ownerId }),
        )) as string;

        // The owner's device names the stranger's thread (its own session id), the stranger's device names the owner's.
        await expect(turn(device, strangerThread, "t1", 0, [START("hijack")])).resolves.toMatchObject({ status: 403 });
        await expect(turn(other, threadId, "t2", 0, [START("hijack")])).resolves.toMatchObject({ status: 403 });
        await expect(turn(device, cloudThread, "t3", 0, [START("hijack")])).resolves.toMatchObject({ status: 403 });

        expect(await streamFor("t1")).toBeNull();
        expect(await streamFor("t2")).toBeNull();
        expect(await streamFor("t3")).toBeNull();
        expect(await messagesOf(strangerThread)).toHaveLength(0);
        expect(await messagesOf(threadId)).toHaveLength(0);
    });

    it("answers 429 once the verified device spends its budget", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await spendBudget(device.deviceId);
        await expect(turn(device, threadId, "t1", 0, [START()])).resolves.toMatchObject({ status: 429 });
        expect(await streamFor("t1")).toBeNull();
    });

    it("refuses a turn that does not begin with the user's prompt", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await expect(turn(device, threadId, "t1", 0, [TEXT("no prompt")])).resolves.toMatchObject({ status: 403 });
        await expect(turn(device, threadId, "t1", 3, [START()])).resolves.toMatchObject({ status: 403 });
    });
});

const expire = async (turnId: string, at: number) =>
    await harness.run(async (ctx: any) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { hostTurnId: turnId } });

        await ctx.db.patch("persistentStreams", stream._id, { expiresAt: at });
    });

const reap = async () => await harness.run(async (ctx: any) => await ctx.runMutation(reapHostStreams, {}));

describe("the reaper", () => {
    it("times out a silent stream, sends the host a signed cancel, and drops what arrives later", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("working")]);
        await expire("t1", Date.now() - 1000);
        await reap();

        const stream = await streamFor("t1");
        const [call] = await cancelCalls();

        expect(stream).toMatchObject({ hostEndReason: "timeout", hostState: "ended", status: "timeout" });
        expect(await row(threadId)).toMatchObject({ status: "active" });

        // What the host wrote stays in the thread, as a failed reply that says why it stopped.
        const [reply, ...others] = await assistantRepliesOf(threadId);

        expect(others).toHaveLength(0);
        expect(reply).toMatchObject({ finishReason: "error", status: "failed" });
        expect(reply?.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "working", type: "text" }]);
        expect(reply?.error).toMatch(STOPPED_SENDING);
        expect(call).toMatchObject({ deviceId: device.deviceId, status: "pending", toolName: "acp_cancel" });
        expect(JSON.parse(call?.envelope)).toMatchObject({ input: { sessionId: "host-s1", turnId: "t1" }, kind: "call", tool: "acp_cancel" });
        expect(call?.signature).toMatch(HEX_SIGNATURE);

        // Once the computer has taken the stop, what it posts after is dropped (one that never took it continues the turn: "slept past the window").
        await harness.run(async (ctx: any) => await ctx.db.patch("deviceCalls", call?._id, { claimedAt: Date.now(), status: "claimed" }));

        const late = await turn(device, threadId, "t1", 2, [TEXT("late")]);

        expect(late).toMatchObject({ json: { ended: true }, status: 200 });
        expect(await chunksOf(stream?._id)).toHaveLength(2);
    });

    it("ends a silent stream whose prompt message is gone, without failing the tick", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("working")]);
        await harness.run(async (ctx: any) => {
            const stream = await ctx.db.persistentStreams.findFirst({ where: { hostTurnId: "t1" } });

            await ctx.db.delete("messages", stream.messageId);
        });
        await expire("t1", Date.now() - 1000);
        await reap();

        expect(await streamFor("t1")).toMatchObject({ hostEndReason: "timeout", status: "timeout" });
        expect(await assistantRepliesOf(threadId)).toHaveLength(0);
    });

    it("saves a failed reply even when the silent turn wrote nothing", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START()]);
        await expire("t1", Date.now() - 1000);
        await reap();

        const [reply] = await assistantRepliesOf(threadId);

        expect(reply).toMatchObject({ finishReason: "error", status: "failed" });
        expect(reply?.error).toMatch(STOPPED_SENDING);
    });

    it("a restart that follows the reaper moves the end reason to interrupted without a second reply", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("half")]);
        await expire("t1", Date.now() - 1000);
        await reap();

        const before = await messagesOf(threadId);

        // The desktop's next start ends the turn it left behind, with a probe far past the end.
        const late = await turn(device, threadId, "t1", 1_000_000_000, [{ kind: "turn_end", reason: "interrupted" }]);

        expect(late).toMatchObject({ json: { ended: true }, status: 200 });
        expect(await streamFor("t1")).toMatchObject({ hostEndReason: "interrupted", hostState: "ended", status: "timeout" });
        expect(await messagesOf(threadId)).toHaveLength(before.length);
    });

    describe("a computer that slept past the window and posts the same turn again", () => {
        const reaped = async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), TEXT("working")]);
            await expire("t1", Date.now() - 1000);
            await reap();

            return { device, threadId };
        };

        it("continues the reply with nothing lost or doubled, and undoes what the reaping wrote", async () => {
            const { device, threadId } = await reaped();
            const [stopCall] = await cancelCalls();

            expect(await assistantRepliesOf(threadId)).toHaveLength(1);
            expect(stopCall).toMatchObject({ status: "pending" });

            // The redelivery of what the backend already has is dropped by its `seq`; only the new text counts.
            const back = await turn(device, threadId, "t1", 1, [TEXT("working"), TEXT(" on")]);

            expect(back).toMatchObject({ json: { ended: false, next: 3 }, status: 200 });
            expect(await streamFor("t1")).toMatchObject({ hostState: "running", status: "streaming" });
            expect(await streamField("t1", "hostEndReason")).toBeUndefined();
            expect(await assistantRepliesOf(threadId)).toHaveLength(0);
            expect(await row(threadId)).toMatchObject({ status: "running" });
            await expect(cancelCalls()).resolves.toMatchObject([{ status: "expired" }]);
            await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "busy" });

            await turn(device, threadId, "t1", 3, [{ kind: "turn_end", reason: "finished" }]);

            const [reply, ...others] = await assistantRepliesOf(threadId);

            expect(others).toHaveLength(0);
            expect(reply).toMatchObject({ status: "success" });
            expect(reply?.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "working on", type: "text" }]);
            expect(await streamFor("t1")).toMatchObject({ hostEndReason: "finished", hostState: "ended", status: "done" });
            expect(await row(threadId)).toMatchObject({ status: "active" });
            await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({
                lastEndReason: "finished",
                status: "idle",
            });
        });

        it("takes a keepalive with nothing in it as that post", async () => {
            const { device, threadId } = await reaped();

            await expect(turn(device, threadId, "t1", 2, [])).resolves.toMatchObject({ json: { ended: false, next: 2 }, status: 200 });
            expect(await streamField("t1", "status")).toBe("streaming");
        });

        it("records the second end in the Events log, where the first said the turn failed", async () => {
            const { device, threadId } = await reaped();

            await turn(device, threadId, "t1", 2, [{ kind: "turn_end", reason: "finished" }]);

            const events = await pageOf(async (ctx) => await ctx.db.mcpEvents.findMany({ where: { threadId, userId: ownerId } }));

            const run = `run:${String(await streamField("t1", "_id"))}`;

            expect(new Set(events.map((event) => event.eventId))).toEqual(new Set([`${run}:resumed`, run]));
        });

        it.each([
            [
                "a newer turn began in the thread",
                async (device: Paired, threadId: string) => {
                    await turn(device, threadId, "t2", 0, [START("again")]);
                },
            ],
            [
                "the computer already took the stop it was sent",
                async () => {
                    await harness.run(async (ctx: any) => {
                        const { page } = await ctx.db.deviceCalls.findMany({ where: { toolName: "acp_cancel" } });

                        await ctx.db.patch("deviceCalls", page[0]._id, { claimedAt: Date.now(), status: "claimed" });
                    });
                },
            ],
            [
                "a pull request guide it was writing was marked failed",
                async (_device: Paired, threadId: string) => {
                    await harness.run(
                        async (ctx: any) =>
                            await ctx.db.insert("pullRequestGuides", {
                                createdAt: 1,
                                generatedAt: 0,
                                headSha: "a".repeat(40),
                                hostOrigin: "https://github.com",
                                instructions: "",
                                leftOut: 0,
                                number: 1,
                                proposals: [],
                                repository: "acme/app",
                                source: "host",
                                status: "failed",
                                stops: [],
                                summary: "",
                                threadId,
                                updatedAt: 1,
                                userId: ownerId,
                            }),
                    );
                },
            ],
            [
                "the lead of a worker was told that its run failed",
                async (device: Paired, threadId: string) => {
                    await harness.run(
                        async (ctx: any) =>
                            await ctx.db.insert("subAgentRuns", {
                                childThreadId: threadId,
                                createdAt: 1,
                                depth: 1,
                                hostTurnId: "t1",
                                mode: "worker",
                                name: "Coder",
                                parentThreadId: threadId,
                                runner: { deviceId: device.deviceId, kind: "host" },
                                status: "failed",
                                task: "t",
                                updatedAt: 1,
                                userId: ownerId,
                            }),
                    );
                },
            ],
            [
                "the chat was locked meanwhile",
                async (_device: Paired, threadId: string) => {
                    await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now() }));
                },
            ],
        ])("is not taken up when %s", async (_name, prepare) => {
            const { device, threadId } = await reaped();

            await prepare(device, threadId);

            const streamId = String(await streamField("t1", "_id"));
            const before = await chunksOf(streamId);
            const late = await turn(device, threadId, "t1", 2, [TEXT("late")]);

            expect(late).toMatchObject({ json: { ended: true }, status: 200 });
            expect(await streamFor("t1")).toMatchObject({ hostEndReason: "timeout", status: "timeout" });
            await expect(chunksOf(streamId)).resolves.toHaveLength(before.length);
            expect(await assistantRepliesOf(threadId)).toHaveLength(1);
        });

        it("is not taken up once the turn is older than the cap", async () => {
            const { device, threadId } = await reaped();

            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(Date.now() + HOST_TURN_MAX_MS + 1000);

            try {
                const late = await turn(device, threadId, "t1", 2, [TEXT("late")]);

                expect(late).toMatchObject({ json: { ended: true } });
                // Nobody pressed Stop.
                expect(late.json).not.toHaveProperty("stopped");
            } finally {
                vi.useRealTimers();
            }

            expect(await streamField("t1", "status")).toBe("timeout");
        });

        it("is not taken up after Stop: a stopped turn stays stopped", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), TEXT("working")]);
            await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

            // Told apart from the reaper's end, so the computer can also end what runs beside the turn.
            await expect(turn(device, threadId, "t1", 2, [TEXT("late")])).resolves.toMatchObject({ json: { ended: true, stopped: true } });
            expect(await streamField("t1", "hostEndReason")).toBe("stopped");
        });

        it("says no Stop to the computer of a worker's thread, whose queued prompts stay", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await turn(device, threadId, "t1", 0, [START(), TEXT("working")]);
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("subAgentRuns", {
                        childThreadId: threadId,
                        createdAt: 1,
                        depth: 1,
                        hostTurnId: "t1",
                        mode: "worker",
                        name: "Coder",
                        parentThreadId: threadId,
                        runner: { deviceId: device.deviceId, kind: "host" },
                        status: "running",
                        task: "t",
                        updatedAt: 1,
                        userId: ownerId,
                    }),
            );
            await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

            const late = await turn(device, threadId, "t1", 2, [TEXT("late")]);

            expect(late.json).toMatchObject({ ended: true });
            expect(late.json).not.toHaveProperty("stopped");
        });
    });

    it("keeps nothing an agent's children said or ran with the reply", async () => {
        const owner = await insertUser();
        const device = await pair(owner);
        const threadId = await openSession(device);
        const child = (text: string) => {
            return { field: "text", kind: "child_text", spawnId: "task1", text };
        };
        const events = [
            START(),
            TEXT("delegating"),
            child("child "),
            child("says hi"),
            { id: "c1", kind: "child_tool", spawnId: "task1", status: "completed", title: "cat child.env", toolKind: "execute" },
            { kind: "child_end", spawnId: "task1", status: "completed" },
        ];

        const first = await turn(device, threadId, "t1", 0, events);

        expect(first.status).toBe(200);
        // The same post again, and the end again: dropped by their `seq`, not kept twice.
        await turn(device, threadId, "t1", 0, events);
        await turn(device, threadId, "t1", 6, [
            { kind: "child_end", spawnId: "task1", status: "failed" },
            { kind: "turn_end", reason: "finished" },
        ]);

        const [reply] = await assistantRepliesOf(threadId);

        expect(reply?.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "delegating", type: "text" }]);
        expect(reply?.providerMetadata.neore).not.toHaveProperty("subagentTranscripts");
        expect(JSON.stringify(reply)).not.toContain("says hi");
        expect(JSON.stringify(reply)).not.toContain("child.env");
    });

    it("sends a reader nothing of the helper transcripts a reply stored before, while they are still stored", async () => {
        const { publicMessage } = await import("../agent/messages");
        const { getThreadUIMessages } = await import("../chat/functions");
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const reader = await insertUser();

        // A reply with reasoning: its reasoning part carries the row's whole metadata.
        await turn(device, threadId, "t1", 0, [START(), { kind: "reasoning", text: "thinking" }, TEXT("Done."), { kind: "turn_end", reason: "finished" }]);

        const [reply] = await assistantRepliesOf(threadId);

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("messages", reply?._id, {
                providerMetadata: { neore: { ...reply?.providerMetadata.neore, subagentTranscripts: [{ spawnId: "s", text: "SECRET-HELPER" }] } },
            });
            await ctx.db.threadAccess.insert({ grantedAt: Date.now(), grantedBy: ownerId, ownerId, permission: "read", threadId, userId: reader });
        });

        // The chat's download and every raw row read send a row as `publicMessage` makes it.
        const [stored] = await assistantRepliesOf(threadId);

        expect(JSON.stringify(stored)).toContain("SECRET-HELPER");

        const reads: unknown[] = [publicMessage(stored as never)];

        for (const userId of [ownerId, reader]) {
            reads.push(
                await as(userId).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 50 }, threadId } as never),
                await as(userId).query(composite.getThreadWithData as never, { threadId } as never),
            );
        }

        for (const read of reads) {
            expect(JSON.stringify(read)).toContain("thinking");
            expect(JSON.stringify(read)).not.toContain("SECRET-HELPER");
        }
    });

    it("keeps every chunk of a turn longer than one page when it saves the reply", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const texts = Array.from({ length: 450 }, (_, index) => TEXT(String(index % 10)));

        await turn(device, threadId, "t1", 0, [START(), ...texts, { kind: "turn_end", reason: "finished" }]);

        const [reply] = await assistantRepliesOf(threadId);

        expect(reply?.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: texts.map((event) => event.text).join(""), type: "text" }]);
    });

    it("keeps a stopped turn's end reason when the host's end arrives afterwards", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("x")]);
        await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));
        await turn(device, threadId, "t1", 2, [{ kind: "turn_end", reason: "interrupted" }]);

        expect(await streamField("t1", "hostEndReason")).toBe("stopped");
    });

    it("leaves a stream that is waiting on a permission answer alone, and moves its window on", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [
            START(),
            { kind: "permission_request", options: [{ kind: "allow_once", name: "Allow", optionId: "o1" }], requestId: "r1", tool: "Bash" },
        ]);
        await expire("t1", Date.now() - 1000);
        await reap();

        const stream = await streamFor("t1");

        expect(stream?.status).toBe("streaming");
        expect(stream?.expiresAt).toBeGreaterThan(Date.now());
        expect(await cancelCalls()).toHaveLength(0);

        // Not for ever: a turn older than the cap is timed out whatever it waits on.
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("persistentStreams", stream?._id, { expiresAt: Date.now() - 1000 });
        });
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + HOST_TURN_MAX_MS + 1000);

        try {
            await reap();
        } finally {
            vi.useRealTimers();
        }

        expect(await streamField("t1", "status")).toBe("timeout");
    });

    it("moves the window on only once half of it is gone, so the stream row is not written per post", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("a")]);

        const first = await streamFor("t1");

        await turn(device, threadId, "t1", 2, [TEXT("b")]);
        expect(await streamField("t1", "expiresAt")).toBe(first?.expiresAt);

        await expire("t1", Date.now() + HOST_STREAM_IDLE_MS / 4);
        await turn(device, threadId, "t1", 3, [TEXT("c")]);
        expect(await streamField("t1", "expiresAt")).toBeGreaterThan(Date.now() + HOST_STREAM_IDLE_MS / 2);
    });
});

describe("stopping and revoking", () => {
    it("Stop keeps the text written so far, ends the stream and queues a cancel for the host", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("partial")]);
        await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

        const stream = await streamFor("t1");
        const [reply] = await assistantRepliesOf(threadId);
        const calls = await cancelCalls();

        expect(stream).toMatchObject({ hostEndReason: "stopped", hostState: "ended", status: "done" });
        expect(reply?.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "partial", type: "text" }]);
        expect(calls).toHaveLength(1);
        // The host's own end arrives afterwards and changes nothing.
        await expect(turn(device, threadId, "t1", 2, [{ kind: "turn_end", reason: "cancelled" }])).resolves.toMatchObject({ json: { ended: true } });
        expect(await messagesOf(threadId)).toHaveLength(2);
    });

    it("a revoke ends the device's sessions and open host streams in the same call", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("busy")]);
        await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: device.deviceId } as never);

        expect(await streamFor("t1")).toMatchObject({ hostEndReason: "revoked", hostState: "ended", status: "error" });

        const [reply] = await assistantRepliesOf(threadId);

        expect(reply).toMatchObject({ finishReason: "error", status: "failed" });
        expect(reply?.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "busy", type: "text" }]);
        expect(reply?.error).toMatch(REMOVED);
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "ended" });
        expect(await row(threadId)).toMatchObject({ status: "active" });
    });

    describe("what a removed computer is told", () => {
        const expectNoticeHolds = async (device: Paired, { payload, signature }: Record<string, any>) => {
            expect(JSON.parse(payload)).toMatchObject({ deviceId: device.deviceId, kind: "removed", v: 1 });

            await expect(signDevicePayload(device.secret, "removed", payload)).resolves.toBe(signature);
        };

        it.each([
            ["at once, while its route is still remembered", false],
            ["at its next contact, however late", true],
        ])("is a notice signed with its own secret, %s, and its servers get theirs", async (_case, isRouteForgotten) => {
            const desktop = await pair(ownerId);
            const server = (await signedIn(harness, ownerId).mutation(
                devices.registerDevice as never,
                { name: "build-box", platform: "linux", viaDeviceId: desktop.deviceId } as never,
            )) as { deviceId: string; secret: string };
            const threadId = await openSession(desktop);

            await openSession({ ...server, userId: ownerId });
            await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: desktop.deviceId } as never);

            if (isRouteForgotten) {
                resetOwnerCache();
            }

            for (const device of [desktop, { ...server, userId: ownerId }]) {
                const answer = await turn(device, threadId, "t1", 0, [START()]);

                expect(answer).toMatchObject({ json: { error: "device_removed" }, status: 401 });
                await expectNoticeHolds(device, answer.json);
            }
        });

        it("is never said for a bad signature, a wrong clock or a computer nobody knows", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);
            const post = { events: [START()], firstSeq: 0, threadId, turnId: "t1" };
            const answers = [
                await ingest(device, post, { secret: "f".repeat(64) }),
                await ingest(device, { ...post, issuedAt: Date.now() - 60 * 60_000 }),
                await ingest({ ...device, deviceId: "no-such-device" }, post),
            ];

            expect(answers.map(({ json, status }) => [status, Object.keys(json), json.error])).toEqual(answers.map(() => [401, ["error"], "unauthorized"]));
        });

        it("is kept for what runs coding agents, and a removal drops the routes to the owner's lapsed ones and no others", async () => {
            const devicesOfKinds = { browser: await pair(ownerId), desktop: await pair(ownerId), machine: await pair(ownerId) };
            const routes = async (): Promise<string[]> =>
                await harness.run(async (ctx: any) => {
                    const { page } = await ctx.db.shardRoutes.findMany({ where: { ownerId } });

                    return page.map(({ key }: { key: string }) => key).filter((key: string) => key.startsWith("device-removed") || key.endsWith("-old"));
                });

            await harness.run(async (ctx: any) => {
                await ctx.db.patch("devices", devicesOfKinds.browser.deviceId, { transport: "extension" });
                await ctx.db.patch("devices", devicesOfKinds.machine.deviceId, { transport: "headless" });

                for (const [key, createdAt] of [
                    ["device-removed:lapsed", 1],
                    ["device-removed:kept", Date.now()],
                    ["device:paired-old", 1],
                    ["messenger:connection-old", 1],
                ] as const) {
                    await ctx.db.insert("shardRoutes", { createdAt, key, ownerId });
                }
            });

            for (const { deviceId } of Object.values(devicesOfKinds)) {
                await as(ownerId).mutation(devices.revokeDevice as never, { deviceId } as never);
            }

            await expect(routes()).resolves.toEqual(
                expect.arrayContaining([
                    "device-removed:kept",
                    `device-removed:${devicesOfKinds.desktop.deviceId}`,
                    "device:paired-old",
                    "messenger:connection-old",
                ]),
            );
            await expect(routes()).resolves.toHaveLength(4);
        });

        it("is not given out while the computer is still paired, as after a removal that did not happen", async () => {
            const device = await pair(ownerId);
            const { recordRemovalNotice } = await import("../devices/lib/removal-notice");

            await harness.run(async (ctx: any) => {
                await recordRemovalNotice({ db: ctx.db, now: Date.now() }, await ctx.db.devices.findFirst({ where: { _id: device.deviceId } }));
            });

            const stale = await ingest(device, { events: [SESSION_OPEN], issuedAt: Date.now() - 60 * 60_000 });

            expect(stale).toMatchObject({ json: { error: "unauthorized" }, status: 401 });
            expect(stale.json).not.toHaveProperty("signature");
        });
    });

    it("a coding agent's turn takes no steer", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("busy")]);

        const stream = await streamFor("t1");

        await expect(as(ownerId).mutation(steering.steerRun as never, { streamId: stream?._id, text: "also this", threadId } as never)).rejects.toThrow(
            CANNOT_STEER,
        );
    });
});

describe("device routes", () => {
    const routeOf = async (deviceId: string) =>
        (await harness.run(async (ctx: any) => await ctx.db.shardRoutes.findFirst({ where: { key: `device:${deviceId}` } }))) as Record<string, any> | null;

    it("pairing writes the route, a heartbeat restores a missing one, revoking deletes it", async () => {
        const device = await pair(ownerId);

        expect(await routeOf(device.deviceId)).toMatchObject({ ownerId });

        // A device paired before the ingest existed.
        await harness.run(async (ctx: any) => {
            const route = await ctx.db.shardRoutes.findFirst({ where: { key: `device:${device.deviceId}` } });

            await ctx.db.delete("shardRoutes", route._id);
        });
        expect(await routeOf(device.deviceId)).toBeNull();

        // The in-isolate recheck throttle is per device id; a fresh id on a fresh isolate is what a real beat is.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 11 * 60_000);

        try {
            await as(ownerId).mutation(devices.heartbeatDevice as never, { deviceId: device.deviceId } as never);
        } finally {
            vi.useRealTimers();
        }

        expect(await routeOf(device.deviceId)).toMatchObject({ ownerId });

        await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: device.deviceId } as never);
        expect(await routeOf(device.deviceId)).toBeNull();
    });

    it("a signed turn post counts as signed in, so revoking the device before any heartbeat still tells its owner", async () => {
        const device = await pair(ownerId);
        const queuedAlerts = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("sendRemovedDeviceAlert") === true);

        await openSession(device);

        const stored = (await harness.run(async (ctx: any) => await ctx.db.devices.findFirst({ where: { _id: device.deviceId } }))) as Record<string, any>;

        expect(stored.lastSeenAt).toEqual(expect.any(Number));

        await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: device.deviceId } as never);

        expect(queuedAlerts().map((job) => job.args)).toEqual([expect.objectContaining({ deviceId: device.deviceId, name: "Laptop", userId: ownerId })]);
    });

    it("a device that never sent a signed post or a heartbeat stays silent when it is revoked", async () => {
        const device = await pair(ownerId);

        await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: device.deviceId } as never);

        expect(harness.scheduler.list().filter((job) => job.functionPath?.includes("sendRemovedDeviceAlert") === true)).toHaveLength(0);
    });
});

describe("acp calls", () => {
    it("have their own claim window and open-call budget", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("x")]);
        await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

        const [call] = await cancelCalls();

        // 30 s old: past a device tool's 20 s window, inside an acp call's 60 s.
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("deviceCalls", call?._id, { createdAt: Date.now() - 30_000 });
        });
        await expect(as(ownerId).mutation(devices.claimDeviceCall as never, { callId: call?._id, deviceId: device.deviceId } as never)).resolves.toEqual({
            claimed: true,
        });
    });

    it("do not count against the device tools' budget", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("x")]);
        await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

        // The cancel is open; a device tool call is still admitted (here refused only for the missing tool).
        const result = (await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(deviceInternals.createDeviceCall, {
                    deviceId: device.deviceId,
                    input: "{}",
                    taintedBy: [],
                    threadId,
                    toolName: "fs_read",
                    userId: ownerId,
                }),
        )) as { error?: string };

        expect(result.error).not.toBe("busy");
    });
});

/** A signed session-level close, as the desktop posts it when a local session ends. */
const close = async (device: Paired, sessionId = "host-s1", extra: Partial<Body> = {}) =>
    await ingest(device, { close: true, events: [], sessionId, ...extra } as Body);

describe("a turn that begins while the session's previous turn is live", () => {
    it("is told to wait, and starts once the earlier turn's end has landed", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("first"), TEXT("working")]);

        const waiting = await turn(device, threadId, "t2", 0, [START("second")]);

        // 409 without `next`: the host reads it as "try again", not as a gap to fill.
        expect(waiting).toMatchObject({ json: { error: "turn_in_progress" }, status: 409 });
        expect(waiting.json.next).toBeUndefined();
        expect(await streamFor("t2")).toBeNull();
        const saved = await messagesOf(threadId);

        expect(saved.filter((message) => message.message.role === "user")).toHaveLength(1);

        await turn(device, threadId, "t1", 2, [{ kind: "turn_end", reason: "finished" }]);

        await expect(turn(device, threadId, "t2", 0, [START("second")])).resolves.toMatchObject({ json: { ended: false }, status: 200 });

        const second = await streamFor("t2");

        await expect(as(ownerId).query(streaming.getActiveStreamForThread as never, { threadId } as never)).resolves.toMatchObject({ streamId: second?._id });
    });

    it("keeps answering a redelivery of the live turn itself, not as busy", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("first")]);

        await expect(turn(device, threadId, "t1", 0, [START("first"), TEXT("more")])).resolves.toMatchObject({ json: { next: 2 }, status: 200 });
    });

    it("lets the reaper unblock the next turn when the earlier one's host never returned", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("first")]);
        await expect(turn(device, threadId, "t2", 0, [START("second")])).resolves.toMatchObject({ status: 409 });
        await expire("t1", Date.now() - 1000);
        await reap();

        await expect(turn(device, threadId, "t2", 0, [START("second")])).resolves.toMatchObject({ status: 200 });
    });
});

describe("a turn the agent began itself", () => {
    const own = async (device: Paired, threadId: string, turnId: string, events: unknown[]) =>
        await ingest(device, { events: [START(""), ...events], firstSeq: 0, ownTurn: true, threadId, turnId });
    const FINISHED = { kind: "turn_end", reason: "finished" };
    const ASKED = {
        complete: true,
        kind: "permission_request",
        options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
        requestId: "r1",
        tool: "Push the branch",
    };

    const shownOf = async (threadId: string) => {
        const { getThreadUIMessages } = await import("../chat/functions");
        const page = (await as(ownerId).query(
            getThreadUIMessages as never,
            {
                paginationOpts: { cursor: null, numItems: 50 },
                threadId,
            } as never,
        )) as { page: Record<string, any>[] };

        return page.page
            .toSorted((a, b) => a.order - b.order || a.stepOrder - b.stepOrder)
            .map((message) => [message.role, message.parts[0]?.type === "data-ownTurn" ? message.parts[0].data : message.text]);
    };

    it("is shown between the turns with a divider for its start, and no message of the person's", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("run the build"), TEXT("It runs."), FINISHED]);
        await expect(own(device, threadId, "t2", [TEXT("The build is green.")])).resolves.toMatchObject({ json: { ended: false, next: 2 }, status: 200 });

        // Live like any other turn: every viewer finds it, and a message waits for it.
        await expect(as(ownerId).query(streaming.getActiveStreamForThread as never, { threadId } as never)).resolves.toMatchObject({ hostState: "running" });

        await turn(device, threadId, "t2", 2, [FINISHED]);
        await turn(device, threadId, "t3", 0, [START("thanks"), TEXT("Any time."), FINISHED]);

        await expect(shownOf(threadId)).resolves.toStrictEqual([
            ["user", "run the build"],
            ["assistant", "It runs."],
            ["system", { agentLabel: "Claude Code" }],
            ["assistant", "The build is green."],
            ["user", "thanks"],
            ["assistant", "Any time."],
        ]);
    });

    it("stands at the end of the path on screen in a chat with branches", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("first"), TEXT("one"), FINISHED]);

        const [reply] = await assistantRepliesOf(threadId);

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: reply?._id }));
        await own(device, threadId, "t2", [TEXT("two"), FINISHED]);

        await expect(shownOf(threadId)).resolves.toStrictEqual([
            ["user", "first"],
            ["assistant", "one"],
            ["system", { agentLabel: "Claude Code" }],
            ["assistant", "two"],
        ]);
    });

    it("is made once however often its post is sent again, and puts a request before the person like any turn", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), FINISHED]);
        await own(device, threadId, "t2", [ASKED]);
        await own(device, threadId, "t2", [ASKED]);

        const rows = await messagesOf(threadId);

        expect(rows.filter((message) => message.message.role === "system")).toHaveLength(1);
        await expect(streamField("t2", "hostPendingPermissions")).resolves.toStrictEqual(["r1"]);
    });

    it("waits while an earlier turn is live, and while the chat is being moved", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START()]);
        await expect(own(device, threadId, "t2", [TEXT("x")])).resolves.toMatchObject({ status: 409 });
        await turn(device, threadId, "t1", 1, [FINISHED]);

        const move = async (state: unknown) =>
            await harness.run(async (ctx: any) => {
                const session = await ctx.db.acpSessions.findFirst({ where: { threadId } });

                await ctx.db.replace("acpSessions", session._id, { ...session, move: state });
            });

        await move({ at: Date.now(), callId: "call", requestId: "req", state: "copying", until: Date.now() + 60_000, worktreeId: "0a1b2c3d" });
        await expect(own(device, threadId, "t2", [TEXT("x")])).resolves.toMatchObject({ status: 409 });
        await expect(streamFor("t2")).resolves.toBeNull();
    });

    it("saves no reply for an empty turn the agent began itself, where an empty turn on a prompt gets one", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await own(device, threadId, "t2", [FINISHED]);
        expect(await assistantRepliesOf(threadId)).toHaveLength(0);

        await turn(device, threadId, "t3", 0, [START("a prompt"), FINISHED]);
        expect(await assistantRepliesOf(threadId)).toHaveLength(1);
    });

    it("stays barred from the person's accounts when an admin acting as them began the work", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), FINISHED]);
        await own(device, threadId, "t2", [FINISHED]);
        await expect(streamField("t2", "hostImpersonated")).resolves.toBeUndefined();

        const before = await streamFor("t2");

        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", before?._id, { hostImpersonated: true }));
        await own(device, threadId, "t3", [FINISHED]);
        await expect(streamField("t3", "hostImpersonated")).resolves.toBe(true);

        // The person's own next prompt is theirs again.
        await turn(device, threadId, "t4", 0, [START(), FINISHED]);
        await expect(streamField("t4", "hostImpersonated")).resolves.toBeUndefined();
    });

    it("leaves an archived chat put away, and brings it back only for a request that waits", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const status = async () => await rowField(threadId, "status");

        await turn(device, threadId, "t1", 0, [START(), FINISHED]);
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { status: "archived" }));
        await own(device, threadId, "t2", [TEXT("The build is green.")]);
        await expect(status()).resolves.toBe("archived");
        await turn(device, threadId, "t2", 2, [FINISHED]);
        await expect(status()).resolves.toBe("archived");
        // The reason the first prompt has no answer, and the agent's own turn.
        await expect(assistantRepliesOf(threadId)).resolves.toHaveLength(2);

        await own(device, threadId, "t3", [ASKED]);

        const stream = await streamFor("t3");

        await harness.run(
            async (ctx: any) => await ctx.runMutation(raiseHostPermissionAlert as never, { pauseSeq: 1, requestId: "r1", streamId: stream?._id } as never),
        );
        await expect(status()).resolves.toBe("running");
    });

    it("leaves a pull request's guide to the turn that writes it", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), FINISHED]);
        settleGuide.mockClear();
        await own(device, threadId, "t2", [TEXT("done"), FINISHED]);
        expect(settleGuide).not.toHaveBeenCalled();
        await turn(device, threadId, "t3", 0, [START(), FINISHED]);
        expect(settleGuide).toHaveBeenCalledTimes(1);
    });

    it("refuses a flag that is not a yes or no", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await expect(ingest(device, { events: [START("")], firstSeq: 0, ownTurn: "yes" as never, threadId, turnId: "t1" })).resolves.toMatchObject({
            status: 400,
        });
    });
});

describe("a long turn read live", () => {
    it("shows every chunk to a second client, however many pages the turn has", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const texts = Array.from({ length: 300 }, (_, index) => TEXT(String(index % 10)));

        await turn(device, threadId, "t1", 0, [START(), ...texts.slice(0, 150)]);
        await turn(device, threadId, "t1", 151, texts.slice(150));

        const stream = await streamFor("t1");
        const body = (await harness.run(async (ctx: any) => await ctx.runQuery(library.getStreamText, { streamId: stream?._id }))) as {
            status: string;
            text: string;
        };

        expect(body.status).toBe("streaming");
        expect(body.text).toBe(texts.map((event) => event.text).join(""));
        expect(body.text).toHaveLength(300);
    });
});

describe("a session the desktop closed", () => {
    it("ends the session at once, and refuses turn posts into it", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("done"), { kind: "turn_end", reason: "finished" }]);

        const closed = await close(device);

        expect(closed).toMatchObject({ json: { ended: true }, status: 200 });
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "ended" });
        await expect(turn(device, threadId, "t2", 0, [START("again")])).resolves.toMatchObject({ status: 403 });
        // The thread and its saved reply are untouched.
        expect(await row(threadId)).toMatchObject({ runner: "host", status: "active" });
        expect(await assistantRepliesOf(threadId)).toHaveLength(1);
    });

    it.each([
        ["app_stopped", "app_stopped"],
        ["stop_unanswered", "stop_unanswered"],
        // A word of a newer desktop, or one of another type, is a plain close: never a refusal.
        ["the_future", undefined],
        [7, undefined],
        [undefined, undefined],
    ])("keeps the reason a signed close names (%s) only when it is one of the two", async (reason, stoppedBy) => {
        const device = await pair(ownerId);

        await openSession(device);

        const closed = await ingest(device, { close: true, events: [], ...(reason !== undefined && { reason }) });

        expect(closed).toMatchObject({ json: { ended: true }, status: 200 });

        const [session] = await sessionRows();

        expect(session?.status).toBe("ended");
        expect(session?.stoppedBy).toBe(stoppedBy);
    });

    it("is idempotent, and a session it does not know is not an error", async () => {
        const device = await pair(ownerId);

        await openSession(device);

        await expect(close(device)).resolves.toMatchObject({ json: { ended: true }, status: 200 });
        await expect(close(device)).resolves.toMatchObject({ json: { ended: true }, status: 200 });
        await expect(close(device, "never-opened")).resolves.toMatchObject({ json: { ended: true }, status: 200 });
    });

    it("ends a turn the host never finished as interrupted, so no stream stays live", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("half")]);
        await close(device);

        expect(await streamFor("t1")).toMatchObject({ hostEndReason: "interrupted", hostState: "ended", status: "error" });
        await expect(as(ownerId).query(streaming.getActiveStreamForThread as never, { threadId } as never)).resolves.toBeNull();
        expect(await assistantRepliesOf(threadId)).toHaveLength(1);
    });

    it("ends only the sessions of the device that signed it", async () => {
        const device = await pair(ownerId);
        const other = await pair(ownerId);
        const threadId = await openSession(device);

        await close(other);

        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "idle" });
    });

    it("refuses a close that carries events or a thread", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await expect(close(device, "host-s1", { events: [SESSION_OPEN] })).resolves.toMatchObject({ status: 403 });
        await expect(close(device, "host-s1", { threadId })).resolves.toMatchObject({ status: 403 });
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "idle" });
    });

    it("answers 400 to a close flag that is not a boolean", async () => {
        const device = await pair(ownerId);

        await openSession(device);

        await expect(ingest(device, { close: "yes", events: [] } as never)).resolves.toMatchObject({ status: 400 });
    });
});

describe("whether the web may resume a fork", () => {
    const setSession = async (threadId: string, patch: Record<string, unknown>) => {
        await harness.run(async (ctx: any) => {
            const session = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.patch("acpSessions", session._id, patch);
        });
    };

    const read = async (threadId: string) => (await as(ownerId).query(getHostSession as never, { threadId } as never)) as Record<string, unknown>;

    it("reports it for an ended fork that still awaits its agent's report", async () => {
        const device = await pair(ownerId);

        await offerSessionPair(device);
        const threadId = await openSession(device);

        await setSession(threadId, { awaitingForkResult: true, status: "ended" });

        await expect(read(threadId)).resolves.toMatchObject({ canResumeFork: true, status: "ended" });
    });

    it("does not report it for an ended session that is not a fork", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await setSession(threadId, { status: "ended" });

        const view = await read(threadId);

        expect(view).toMatchObject({ status: "ended" });
        expect(view).not.toHaveProperty("canResumeFork");
    });

    it("does not report it for a fork still starting, which is not ended", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await setSession(threadId, { awaitingForkResult: true, status: "starting" });

        expect(await read(threadId)).not.toHaveProperty("canResumeFork");
    });
});

describe("deleting a host thread", () => {
    const hardDelete = async (threadId: string) =>
        await harness.run(async (ctx: any) => await ctx.runMutation(agentThreads.deleteAllForThreadIdAsync, { threadId }));
    const softDelete = async (threadId: string) => await harness.run(async (ctx: any) => await ctx.runMutation(agentThreads.softDeleteThread, { threadId }));

    it.each([
        ["soft", softDelete, 1],
        ["hard", hardDelete, 0],
    ])("a %s delete during a live turn ends the turn without a reply, asks the host to cancel, and ends the session", async (_kind, remove, rowsLeft) => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("half")]);
        await remove(threadId);

        expect(await streamFor("t1")).toMatchObject({ hostEndReason: "stopped", hostState: "ended", status: "done" });
        expect(await assistantRepliesOf(threadId)).toHaveLength(0);
        expect(await cancelCalls()).toHaveLength(1);

        const sessions = await pageOf(async (ctx) => await ctx.db.acpSessions.findMany({ where: { userId: ownerId } }));

        // A chat in the trash keeps its session as an ended row; one deleted for good takes the row with it.
        expect(sessions).toHaveLength(rowsLeft);

        if (rowsLeft > 0) {
            expect(sessions[0]).toMatchObject({ status: "ended", threadId });
        }

        // The desktop's next post is refused, and a reopen is told the session is over (not given a new thread).
        await expect(turn(device, threadId, "t1", 2, [TEXT("more")])).resolves.toMatchObject({ status: 403 });
        await expect(ingest(device, { events: [SESSION_OPEN] })).resolves.toMatchObject({ json: { ended: true, threadId } });
    });

    it("undoing a soft delete lets the desktop that still holds the session post into the thread again", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("half")]);
        await softDelete(threadId);
        await expect(turn(device, threadId, "t2", 0, [START("again")])).resolves.toMatchObject({ status: 403 });

        await harness.run(async (ctx: any) => await ctx.runMutation(agentThreads.restoreThread, { threadId }));

        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "offline" });
        // A redelivered open is no longer told the session is over, and the next turn is taken.
        await expect(ingest(device, { events: [SESSION_OPEN] })).resolves.toMatchObject({ json: { ended: false, threadId } });
        await expect(turn(device, threadId, "t2", 0, [START("again")])).resolves.toMatchObject({ json: { ended: false }, status: 200 });
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "busy" });
        // The turn the delete cut short stays ended.
        expect(await streamFor("t1")).toMatchObject({ hostEndReason: "stopped", hostState: "ended" });
    });

    it("undoing a soft delete leaves the session ended when its device was removed meanwhile", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await softDelete(threadId);
        await as(ownerId).mutation(devices.revokeDevice as never, { deviceId: device.deviceId } as never);
        await harness.run(async (ctx: any) => await ctx.runMutation(agentThreads.restoreThread, { threadId }));

        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "ended" });
    });

    /** What the computer asks about an idle session, a while after the chat went to the trash. */
    const isOver = async (device: Paired, threadId?: string) => {
        if (threadId !== undefined) {
            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { deletedAt: Date.now() - 61_000 }));
        }

        return await ingest(device, { check: true, events: [] } as Body);
    };

    it("tells the computer to end an idle session's agent once an undo is no longer likely, and a restore then leaves the session ended", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await expect(isOver(device)).resolves.toMatchObject({ json: { ended: false }, status: 200 });

        await softDelete(threadId);
        // Just deleted: the agent stays for an undo.
        await expect(isOver(device)).resolves.toMatchObject({ json: { ended: false }, status: 200 });
        await expect(isOver(device, threadId)).resolves.toMatchObject({ json: { ended: true }, status: 200 });

        await harness.run(async (ctx: any) => await ctx.runMutation(agentThreads.restoreThread, { threadId }));

        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "ended" });
        // The answer may have been lost: the computer is told again.
        await expect(isOver(device)).resolves.toMatchObject({ json: { ended: true }, status: 200 });
    });

    it("tells the computer that the agent of a chat deleted for good may end, and answers nothing about a session it never knew", async () => {
        const device = await pair(ownerId);
        const other = await pair(ownerId);
        const threadId = await openSession(device);

        await hardDelete(threadId);

        await expect(isOver(device)).resolves.toMatchObject({ json: { ended: true }, status: 200 });
        await expect(isOver(other)).resolves.toMatchObject({ status: 403 });
        await expect(ingest(device, { check: true, events: [], sessionId: "never-opened" } as Body)).resolves.toMatchObject({ status: 403 });
    });

    it("a hard delete removes the thread and leaves no live stream behind", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("half")]);
        await hardDelete(threadId);

        expect(await row(threadId)).toBeNull();
        expect(await pageOf(async (ctx) => await ctx.db.persistentStreams.findMany({ where: { status: { in: ["pending", "streaming"] } } }))).toHaveLength(0);
    });

    it("a hard delete leaves the computer one record per worktree of the chat while its sessions still exist, and a soft delete leaves none", async () => {
        const device = await pair(ownerId);
        const inWorktree = await openSession(device);
        const plain = await openSession(await pair(ownerId));

        await harness.run(async (ctx: any) => {
            const session = await ctx.db.acpSessions.findFirst({ where: { threadId: inWorktree } });

            await ctx.db.patch("acpSessions", session._id, { worktreeBranch: "neore/0a1b2c3d", worktreeId: "0a1b2c3d", worktreeState: "active" });
        });

        // The day the chat went to the trash, held still so the record can be compared with it exactly.
        const TRASHED_AT = Date.UTC(2026, 11, 2, 9, 30);

        vi.useFakeTimers({ now: TRASHED_AT, toFake: ["Date"] });

        try {
            await softDelete(inWorktree);
        } finally {
            vi.useRealTimers();
        }

        expect(await pageOf(async (ctx) => await ctx.db.idempotencyClaims.findMany({ where: { scope: "worktree-gone" } }))).toHaveLength(0);

        await hardDelete(inWorktree);
        await hardDelete(plain);

        const records = await pageOf(async (ctx) => await ctx.db.idempotencyClaims.findMany({ where: { scope: "worktree-gone" } }));

        expect(records).toHaveLength(1);
        // The chat was in the trash first: the record keeps the day it went there.
        expect(records[0]).toMatchObject({ key: `${device.deviceId}:0a1b2c3d`, userId: ownerId });
        expect(JSON.parse(records[0]?.result ?? "{}").trashedAt).toBe(TRASHED_AT);
    });

    it("leaves an ordinary thread and a host thread without a live turn alone", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const cloud = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Chat", userId: ownerId }))) as string;

        await softDelete(cloud);
        await softDelete(threadId);

        expect(await cancelCalls()).toHaveLength(0);
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ status: "ended" });
    });
});

describe("the cancel a stop or a delete sends", () => {
    const fillOpenCalls = async (device: { deviceId: string }, threadId: string, toolName: string, count: number) => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert("deviceCalls", {
                    createdAt: Date.now(),
                    deadline: Date.now() + 600_000,
                    deviceId: device.deviceId,
                    deviceName: "Laptop",
                    envelope: "",
                    input: "{}",
                    signature: "",
                    status: "claimed",
                    taintedBy: [],
                    threadId,
                    toolName,
                    userId: ownerId,
                });
            }
        });
    };

    it("still reaches the agent when the device's send budget is spent", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START(), TEXT("x")]);
        await fillOpenCalls(device, threadId, "acp_send", MAX_OPEN_ACP_CALLS_PER_DEVICE);
        await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

        expect(await streamFor("t1")).toMatchObject({ hostEndReason: "stopped", status: "done" });
        expect(await cancelCalls()).toHaveLength(1);
    });

    it("is logged, not lost silently, when the device's cancel budget is spent", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const warn = vi.spyOn(streamLogger, "warn").mockImplementation(() => {});

        await turn(device, threadId, "t1", 0, [START(), TEXT("x")]);
        await fillOpenCalls(device, threadId, "acp_cancel", MAX_OPEN_ACP_CANCELS_PER_DEVICE);
        await harness.run(async (ctx: any) => await ctx.runMutation(library.stopActiveForThread, { threadId }));

        expect(await streamFor("t1")).toMatchObject({ hostEndReason: "stopped", status: "done" });
        expect(await cancelCalls()).toHaveLength(MAX_OPEN_ACP_CANCELS_PER_DEVICE);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("busy"));
        warn.mockRestore();
    });
});

describe("pauseAfter", () => {
    const ask = (requestId: string) => ({ kind: "permission_request", options: [], requestId, tool: "Bash" }) as never;
    const resolved = (requestId: string) => ({ kind: "permission_resolved", outcome: "allowed", requestId }) as never;

    it("opens a pause, at the slot of the request, when the list goes from empty to non-empty", () => {
        expect(pauseAfter([], ask("r1"), 4)).toEqual({ closed: false, opened: { requestId: "r1", seq: 4 }, pending: ["r1"] });
    });

    it("opens nothing for a second request while a pause is open, or for the same request again", () => {
        expect(pauseAfter(["r1"], ask("r2"), 5)).toEqual({ closed: false, pending: ["r1", "r2"] });
        expect(pauseAfter(["r1"], ask("r1"), 5)).toEqual({ closed: false, pending: ["r1"] });
    });

    it("closes the pause only when the last request is answered", () => {
        expect(pauseAfter(["r1", "r2"], resolved("r1"), 6)).toEqual({ closed: false, pending: ["r2"] });
        expect(pauseAfter(["r2"], resolved("r2"), 7)).toEqual({ closed: true, pending: [] });
    });

    it("changes nothing for an event that is no request, or an answer to a request that is not waiting", () => {
        expect(pauseAfter([], TEXT("hi") as never, 1)).toEqual({ closed: false, pending: [] });
        expect(pauseAfter([], resolved("r9"), 1)).toEqual({ closed: false, pending: [] });
        expect(pauseAfter(["r1"], TEXT("hi") as never, 2)).toEqual({ closed: false, pending: ["r1"] });
    });

    it("closes one pause and opens the next inside one fold of two events", () => {
        const closing = pauseAfter(["r1"], resolved("r1"), 2);
        const reopening = pauseAfter(closing.pending, ask("r2"), 3);

        expect(closing).toEqual({ closed: true, pending: [] });
        expect(reopening).toEqual({ closed: false, opened: { requestId: "r2", seq: 3 }, pending: ["r2"] });
    });

    it("does not mutate the list it is given", () => {
        const pending = ["r1"];

        pauseAfter(pending, resolved("r1"), 3);
        pauseAfter(pending, ask("r2"), 3);

        expect(pending).toEqual(["r1"]);
    });
});

describe("the apply mutation", () => {
    it("is rate limited per device before it reads anything else", async () => {
        const device = await pair(ownerId);

        await spendBudget(device.deviceId);

        const result = await harness.run(
            async (ctx: any) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: "s" }),
        );

        expect(result).toEqual({ outcome: "limited" });
    });
});

describe("a turn on a linked server", () => {
    it("is marked on its reply, and a wait before the prompt is not the agent speaking", async () => {
        const { toUIMessages } = await import("../agent/ui-messages");
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("edit"), { kind: "linked_server", waiting: false }, { kind: "linked_server", waiting: true }]);

        const stream = await harness.run(async (ctx: any) => await ctx.db.persistentStreams.findFirst({ where: { threadId } }));

        expect(stream?.hostState).toBe("received");

        await turn(device, threadId, "t1", 3, [{ kind: "linked_server", waiting: false }, TEXT("Done."), { kind: "turn_end", reason: "finished" }]);
        await turn(device, threadId, "t2", 0, [START("again"), TEXT("Done too."), { kind: "turn_end", reason: "finished" }]);

        const replies = toUIMessages((await messagesOf(threadId)) as never).filter((message) => message.role === "assistant");

        expect(replies.map((reply) => reply.linkedServer)).toEqual([true, undefined]);
        expect(replies[0]).not.toHaveProperty("cost");
    });
});

describe("what a turn changed", () => {
    const SUMMARY = {
        files: [
            { added: 2, path: "src/a.ts", removed: 1 },
            { added: 4, path: "b.md", removed: 0 },
        ],
        patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n-old\n+new\n+more\n",
    };

    /** The UI message a client reads for the thread's reply. */
    const replyFor = async (threadId: string) => {
        const { toUIMessages } = await import("../agent/ui-messages");
        const ui = toUIMessages((await messagesOf(threadId)) as never);

        return ui.find((message) => message.role === "assistant");
    };

    it("shows the two files a turn wrote with their counts, and the patch, on the reply a client reads", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("edit"), TEXT("Done."), { kind: "turn_end", reason: "finished", summary: SUMMARY }]);

        const reply = await replyFor(threadId);

        expect(reply?.hostChanges).toEqual(SUMMARY);
        expect(reply?.text).toBe("Done.");
    });

    it("keeps the mark of a file the computer diffed from its recorded states, and nothing else it adds to a file", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const [first, second] = SUMMARY.files;
        const files = [{ ...first, extra: "dropped", recorded: true }, second];

        await turn(device, threadId, "t1", 0, [START("edit"), { kind: "turn_end", reason: "finished", summary: { files, patch: SUMMARY.patch } }]);

        const reply = await replyFor(threadId);

        expect(reply?.hostChanges?.files).toStrictEqual([{ ...first, recorded: true }, second]);
    });

    it("saves a reply for a turn that only changed files, and for a cancelled one", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [
            START("edit"),
            { kind: "turn_end", reason: "cancelled", summary: { files: SUMMARY.files, patch: SUMMARY.patch } },
        ]);

        const replies = await assistantRepliesOf(threadId);

        expect(replies).toHaveLength(1);
        expect(replies[0]?.providerMetadata.neore.hostChanges.files).toEqual(SUMMARY.files);
    });

    it("keeps the file list and counts of a patch the host could not keep", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [
            START("edit"),
            TEXT("ok"),
            { kind: "turn_end", reason: "finished", summary: { files: SUMMARY.files, patch: { tooLarge: true } } },
        ]);

        const reply = await replyFor(threadId);

        expect(reply?.hostChanges).toEqual({ files: SUMMARY.files, patch: { tooLarge: true } });
    });

    it("leaves an earlier reply's patch as it was when a later turn changes the same file", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const later = { files: [{ added: 9, path: "src/a.ts", removed: 9 }], patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,9 +1,9 @@\n" };

        await turn(device, threadId, "t1", 0, [START("one"), TEXT("first"), { kind: "turn_end", reason: "finished", summary: SUMMARY }]);
        await turn(device, threadId, "t2", 0, [START("two"), TEXT("second"), { kind: "turn_end", reason: "finished", summary: later }]);

        const { toUIMessages } = await import("../agent/ui-messages");
        const replies = toUIMessages((await messagesOf(threadId)) as never).filter((message) => message.role === "assistant");

        expect(replies.map((reply) => reply.hostChanges)).toEqual([SUMMARY, later]);

        // A redelivery of the first turn's end, even with a different summary, is dropped.
        await turn(device, threadId, "t1", 0, [START("one"), TEXT("first"), { kind: "turn_end", reason: "finished", summary: later }]);
        expect(toUIMessages((await messagesOf(threadId)) as never).find((message) => message.role === "assistant")?.hostChanges).toEqual(SUMMARY);
    });

    it("ignores a summary that lists no file, so a turn that said nothing saves only the reason", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("edit"), { kind: "turn_end", reason: "finished", summary: { files: [] } }]);

        const [reply] = await assistantRepliesOf(threadId);

        expect(reply?.message.content).toEqual([]);
        expect(reply?.providerMetadata.neore).toStrictEqual({ billed: false, hostStop: "empty", runtime: "acp-host" });
    });

    it("keeps each turn's summary on its own reply, not on the next turn's", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("one"), TEXT("first"), { kind: "turn_end", reason: "finished", summary: SUMMARY }]);
        await turn(device, threadId, "t2", 0, [START("two"), TEXT("second"), { kind: "turn_end", reason: "finished" }]);

        const { toUIMessages } = await import("../agent/ui-messages");
        const ui = toUIMessages((await messagesOf(threadId)) as never);

        expect(ui.map((message) => `${message.role}:${message.text}`)).toEqual(["user:one", "assistant:first", "user:two", "assistant:second"]);
        expect(ui[1]?.hostChanges).toEqual(SUMMARY);
        expect(ui[3]?.hostChanges).toBeUndefined();
    });

    it("keeps the patch out of the stream's chunks, which every reader of the stream pays for", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await turn(device, threadId, "t1", 0, [START("edit"), { kind: "turn_end", reason: "finished", summary: SUMMARY }]);

        const stream = await streamFor("t1");
        const chunks = await chunksOf(stream?._id);

        expect(JSON.stringify(chunks)).not.toContain("+more");
        expect(chunks.at(-1)?.event).toEqual({ kind: "turn_end", reason: "finished" });
    });

    it("refuses a whole post whose summary is outside the bounds", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const bad = [
            { files: [{ added: 1, path: "/etc/passwd", removed: 0 }] },
            { files: [{ added: 1, path: "../outside.txt", removed: 0 }] },
            { files: [{ added: 1, path: String.raw`C:\Windows\x`, removed: 0 }] },
            { files: [{ added: 1, path: "a\n+++ b/forged", removed: 0 }] },
            { files: [{ added: -1, path: "a.ts", removed: 0 }] },
            { files: [{ added: 1.5, path: "a.ts", removed: 0 }] },
            { files: [{ added: 1, path: "x".repeat(1025), removed: 0 }] },
            {
                files: Array.from({ length: 201 }, (_, index) => {
                    return { added: 1, path: `f${String(index)}.ts`, removed: 0 };
                }),
            },
            { files: SUMMARY.files, patch: "x".repeat(256 * 1024 + 1) },
            { files: SUMMARY.files, patch: { tooLarge: false } },
        ];

        await turn(device, threadId, "t1", 0, [START("edit")]);

        for (const summary of bad) {
            const result = await turn(device, threadId, "t1", 1, [{ kind: "turn_end", reason: "finished", summary }]);

            // A patch past the post's body cap is refused by the route itself (413) before the validator sees it.
            expect([400, 413]).toContain(result.status);
        }

        expect(await assistantRepliesOf(threadId)).toHaveLength(0);
        // The accepted bounds themselves are not refused.
        const edge = {
            files: Array.from({ length: 200 }, (_, index) => {
                return { added: 0, path: `${"d/".repeat(5)}f${String(index)}.ts`, removed: 0 };
            }),
            patch: "x".repeat(100 * 1024),
        };

        await expect(turn(device, threadId, "t1", 1, [{ kind: "turn_end", reason: "finished", summary: edge }])).resolves.toMatchObject({ status: 200 });
    });
});

describe("files a reply refers to", () => {
    const KEY = `agent-files/${"b".repeat(64)}`;

    const insertFile = async (): Promise<string> =>
        (await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("chatFiles", {
                    filename: "chart.png",
                    hash: "b".repeat(64),
                    lastTouchedAt: 0,
                    mediaType: "image/png",
                    refcount: 0,
                    storageId: KEY,
                }),
        )) as string;

    const MEDIA = { contentType: "image/png", kind: "media", name: "chart.png", reference: "out/chart.png", size: 1234, uploadId: "u".repeat(21) };

    /** The thread's `index`th assistant reply; a test that expects it fails here, not on a later `undefined`. */
    const replyAt = async (threadId: string, index: number): Promise<Record<string, any>> => {
        const replies = await assistantRepliesOf(threadId);
        const reply = replies[index];

        if (reply === undefined) {
            throw new Error(`expected a reply at ${String(index)}`);
        }

        return reply;
    };

    const setUp = async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const fileId = await insertFile();
        const finalize = vi.fn(async () => {
            return { fileId, mediaType: "image/png", storageKey: KEY };
        });

        finalizeStub = finalize;

        return { device, fileId, finalize, threadId };
    };

    it("finalizes the upload for the device's owner and saves the file on the reply, counted once", async () => {
        const { device, fileId, finalize, threadId } = await setUp();
        const sent = await turn(device, threadId, "t1", 0, [
            START(),
            TEXT("Here is the chart: ![c](out/chart.png)"),
            MEDIA,
            { kind: "turn_end", reason: "finished" },
        ]);

        expect(sent.status).toBe(200);
        expect(finalize).toHaveBeenCalledExactlyOnceWith({ filename: "chart.png", uploadId: MEDIA.uploadId, userId: ownerId });

        const stream = await streamFor("t1");
        const chunks = await chunksOf(stream!._id);
        const mediaChunk = chunks.find((chunk) => chunk.event?.kind === "media");

        // What is kept is the stored file, never the upload id.
        expect(mediaChunk!.event).toEqual({
            contentType: "image/png",
            fileId,
            kind: "media",
            name: "chart.png",
            reference: "out/chart.png",
            size: 1234,
            storageKey: KEY,
        });

        const reply = await replyAt(threadId, 0);

        expect(reply.message.content).toEqual([
            { providerMetadata: HOST_TEXT, text: "Here is the chart: c", type: "text" },
            { data: `storage:${KEY}`, filename: "chart.png", mediaType: "image/png", type: "file" },
        ]);
        expect(reply.fileIds).toEqual([fileId]);
        expect(await rowField(fileId, "refcount")).toBe(1);
    });

    it("drops a file id and a storage key a device sends: it cannot name stored bytes", async () => {
        const { device, finalize, threadId } = await setUp();
        const forged = { ...MEDIA, fileId: "someone-elses", storageKey: `agent-files/${"c".repeat(64)}`, uploadId: undefined };

        await turn(device, threadId, "t1", 0, [START(), { ...forged }, { kind: "turn_end", reason: "finished" }]);

        const stream = await streamFor("t1");
        const chunks = await chunksOf(stream!._id);
        const mediaChunk = chunks.find((chunk) => chunk.event?.kind === "media");

        expect(finalize).not.toHaveBeenCalled();
        expect(mediaChunk!.event).not.toHaveProperty("storageKey");
        expect(mediaChunk!.event).not.toHaveProperty("fileId");

        const reply = await replyAt(threadId, 0);

        expect(reply.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "`chart.png` (1 KiB) could not be attached.", type: "text" }]);
        expect(reply.fileIds).toBeUndefined();
    });

    it("does not fail the post when a finalize fails: the file is shown as not attached", async () => {
        const { device, threadId } = await setUp();

        finalizeStub = async () => null;

        const sent = await turn(device, threadId, "t1", 0, [START(), MEDIA, { kind: "turn_end", reason: "finished" }]);

        expect(sent.status).toBe(200);

        const reply = await replyAt(threadId, 0);

        expect(reply.message.content).toEqual([{ providerMetadata: HOST_TEXT, text: "`chart.png` (1 KiB) could not be attached.", type: "text" }]);
    });

    it("names a file over the cap with its size, without an upload", async () => {
        const { device, finalize, threadId } = await setUp();

        await turn(device, threadId, "t1", 0, [
            START(),
            { kind: "media", name: "dump.json", reference: "dump.json", size: 30 * 1024 * 1024 },
            { kind: "turn_end", reason: "finished" },
        ]);

        const reply = await replyAt(threadId, 0);

        expect(finalize).not.toHaveBeenCalled();
        expect(reply.message.content).toEqual([
            { providerMetadata: HOST_TEXT, text: "`dump.json` (30.0 MiB) is over the 20.0 MiB limit and was not attached.", type: "text" },
        ]);
    });

    it("finalizes a redelivered post's file once, and not at all for a post the backend answers gap to", async () => {
        const { device, finalize, threadId } = await setUp();

        await turn(device, threadId, "t1", 0, [START(), TEXT("a")]);

        const first = await turn(device, threadId, "t1", 2, [MEDIA]);
        const again = await turn(device, threadId, "t1", 2, [MEDIA]);
        const gap = await turn(device, threadId, "t1", 9, [{ ...MEDIA, uploadId: "v".repeat(21) }]);

        expect(first.json.next).toBe(3);
        expect(again.json.next).toBe(3);
        expect(gap.status).toBe(409);
        expect(finalize).toHaveBeenCalledTimes(1);
    });

    it("leaves an earlier message as it was when the file changes and is attached again", async () => {
        const { device, fileId, threadId } = await setUp();
        const NEW_KEY = `agent-files/${"d".repeat(64)}`;

        await turn(device, threadId, "t1", 0, [START(), MEDIA, { kind: "turn_end", reason: "finished" }]);

        // The file was edited; the next turn uploads the new bytes, which are stored under their own key.
        finalizeStub = async () => {
            return { fileId, mediaType: "image/png", storageKey: NEW_KEY };
        };

        await turn(device, threadId, "t2", 0, [START("again"), { ...MEDIA, uploadId: "w".repeat(21) }, { kind: "turn_end", reason: "finished" }]);

        const first = await replyAt(threadId, 0);
        const second = await replyAt(threadId, 1);
        const keysOf = (reply: Record<string, any>) => reply.message.content.filter((part: any) => part.type === "file").map((part: any) => part.data);

        expect(keysOf(first)).toEqual([`storage:${KEY}`]);
        expect(keysOf(second)).toEqual([`storage:${NEW_KEY}`]);
    });

    it("answers 200 and shows the file as not attached when a finalize throws, or the upload id is malformed", async () => {
        const { device, threadId } = await setUp();

        finalizeStub = async () => {
            throw new Error("storage is down");
        };

        const thrown = await turn(device, threadId, "t1", 0, [START(), { ...MEDIA, name: "n".repeat(255) }]);
        const malformed = await turn(device, threadId, "t1", 2, [
            { ...MEDIA, uploadId: "../x" },
            { kind: "turn_end", reason: "finished" },
        ]);

        expect(thrown.status).toBe(200);
        expect(malformed.status).toBe(200);

        const reply = await replyAt(threadId, 0);

        expect(reply.message.content[0].text).toContain("could not be attached");
        expect(reply.fileIds).toBeUndefined();
    });

    it("finalizes the files of one post one at a time", async () => {
        const { device, fileId, threadId } = await setUp();
        let running = 0;
        let overlapped = false;

        finalizeStub = async () => {
            running += 1;
            overlapped ||= running > 1;
            await new Promise((resolve) => {
                setTimeout(resolve, 5);
            });
            running -= 1;

            return { fileId, mediaType: "image/png", storageKey: KEY };
        };

        await turn(device, threadId, "t1", 0, [START(), MEDIA, { ...MEDIA, uploadId: "x".repeat(21) }, { ...MEDIA, uploadId: "y".repeat(21) }]);

        expect(overlapped).toBe(false);
    });

    it("keeps a finalized file for the resend of a post whose mutation failed: one finalize, one file row, the file attached", async () => {
        const { device, fileId, threadId } = await setUp();
        const { finalizeHostUpload } = await import("./upload");
        const actionContext = {
            runMutation: async (ref: never, args: never) => await harness.run(async (ctx: any) => await ctx.runMutation(ref, args)),
            runQuery: async (ref: never, args: never) => await harness.run(async (ctx: any) => await ctx.runQuery(ref, args)),
            storage: {},
        };

        // The staging object is deleted by the first finalize: a second one throws, as the real one does.
        stagedFinalize.mockResolvedValueOnce({ fileId, mediaType: "image/png", storageId: KEY, url: "https://signed" });
        stagedFinalize.mockRejectedValue(new Error("the upload expired"));
        finalizeStub = async (args) =>
            await (finalizeHostUpload as unknown as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }).handler(actionContext, args);
        failApply = true;

        await expect(turn(device, threadId, "t1", 0, [START(), MEDIA, { kind: "turn_end", reason: "finished" }])).rejects.toThrow("the mutation failed");

        const resent = await turn(device, threadId, "t1", 0, [START(), MEDIA, { kind: "turn_end", reason: "finished" }]);

        expect(resent.status).toBe(200);
        expect(stagedFinalize).toHaveBeenCalledTimes(1);

        const reply = await replyAt(threadId, 0);

        expect(reply.message.content[0]).toMatchObject({ data: `storage:${KEY}`, type: "file" });
        expect(reply.fileIds).toEqual([fileId]);

        const rows = await pageOf(async (ctx) => await ctx.db.chatFiles.findMany({}));

        expect(rows).toHaveLength(1);
    });

    it("spends the device's budget before finalizing a file, and answers 429 without using the upload up", async () => {
        const { device, finalize, threadId } = await setUp();

        await spendBudget(device.deviceId);

        const sent = await turn(device, threadId, "t1", 0, [START(), MEDIA]);

        expect(sent.status).toBe(429);
        expect(finalize).not.toHaveBeenCalled();
    });

    it("charges the device's budget once for a post that names a file: the apply skips what the route already spent", async () => {
        const device = await pair(ownerId);
        const apply = async (budgetSpent?: boolean) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(applyHostEvents, {
                        ...(budgetSpent && { budgetSpent }),
                        deviceId: device.deviceId,
                        events: [SESSION_OPEN],
                        sessionId: "s",
                    }),
            );

        const rowsOf = async () => {
            const all = await rateLimitRows();

            return all.filter((limit) => JSON.stringify(limit).includes(device.deviceId)).length;
        };

        await apply(true);
        expect(await rowsOf()).toBe(0);

        await apply();
        expect(await rowsOf()).toBe(1);
    });

    it("refuses a post carrying more files than one turn may attach", async () => {
        const { device, finalize, threadId } = await setUp();
        const sent = await turn(device, threadId, "t1", 0, [
            START(),
            ...Array.from({ length: 9 }, () => {
                return { ...MEDIA };
            }),
        ]);

        expect(sent.status).toBe(400);
        expect(finalize).not.toHaveBeenCalled();
    });
});

describe("what the agent reports about itself", () => {
    const usage = (used: number) => {
        return { size: 200_000, used };
    };
    const report = (device: Paired, at: number, body: Record<string, unknown>, sessionId?: string) =>
        ingest(device, { events: [{ at, kind: "session_state", ...body }], ...(sessionId !== undefined && { sessionId }) });
    const rowOf = async (threadId: string) => await harness.run(async (ctx: any) => await ctx.db.acpSessions.findFirst({ where: { threadId } }));

    it("stores the usage the host reports on the session row, and the owner reads it back with the session", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const result = await report(device, 1000, { usage: usage(10) });

        expect(result.status).toBe(200);
        expect(result.json).toEqual({ ended: false, next: 0 });
        expect(await rowOf(threadId)).toMatchObject({ agentState: { usage: usage(10) }, agentStateAt: 1000 });
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ agentState: { usage: usage(10) } });
    });

    it("keeps a field a later report leaves out, and replaces one it sends", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, { usage: { cost: { amount: 0.5, currency: "USD" }, size: 200_000, used: 10 } });
        await report(device, 2000, {});
        await report(device, 3000, { usage: usage(20) });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { usage: usage(20) }, agentStateAt: 3000 });
    });

    it("drops a report older than the one applied, so a late post cannot roll the state back", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 3000, { usage: usage(30) });
        const late = await report(device, 2000, { usage: usage(20) });

        expect(late.status).toBe(200);
        expect(await rowOf(threadId)).toMatchObject({ agentState: { usage: usage(30) }, agentStateAt: 3000 });
    });

    it("moves the ordering time on a newer report that repeats the stored usage, so an older report cannot overwrite the newest", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, { usage: usage(10) });
        await report(device, 3000, { usage: usage(10) });
        await report(device, 2000, { usage: usage(7) });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { usage: usage(10) }, agentStateAt: 3000 });
    });

    it("stores a report that arrives after the session closed: the final usage is not lost", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, { usage: usage(10) });
        await ingest(device, { close: true, events: [] } as Body);
        const late = await report(device, 2000, { usage: usage(12) });

        expect(late.status).toBe(200);
        expect(await rowOf(threadId)).toMatchObject({ agentState: { usage: usage(12) }, agentStateAt: 2000, status: "ended" });
    });

    it("keeps the cost reported before when a later usage report leaves it out", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const cost = { amount: 0.4, currency: "USD" };

        await report(device, 1000, { usage: { ...usage(10), cost } });
        await report(device, 2000, { usage: usage(12) });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { usage: { cost, size: 200_000, used: 12 } } });
    });

    it("drops an estimate the computer takes back, and never a cost the agent named", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const usageOf = async () => {
            const reported = await rowOf(threadId);

            return reported?.agentState?.usage;
        };

        await report(device, 1000, { usage: { ...usage(10), cost: { amount: 0.4, currency: "USD", estimated: true } } });
        await report(device, 2000, { usage: { ...usage(12), noEstimate: true } });

        expect(await usageOf()).toEqual(usage(12));

        await report(device, 3000, { usage: { ...usage(13), cost: { amount: 0.5, currency: "USD" } } });
        await report(device, 4000, { usage: { ...usage(14), noEstimate: true } });

        expect(await usageOf()).toEqual({ ...usage(14), cost: { amount: 0.5, currency: "USD" } });
    });

    it("orders a report stamped ahead of the server clock at the server's time, so a current report is still applied", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, Number.MAX_SAFE_INTEGER - 1, { usage: usage(10) });
        const current = await report(device, Date.now(), { usage: usage(11) });

        expect(current.status).toBe(200);
        const stored = await rowOf(threadId);

        expect(stored?.agentStateAt).toBeLessThanOrEqual(Date.now() + 1000);
        expect(stored).toMatchObject({ agentState: { usage: usage(11) } });
    });

    it("keeps the newer report by its sequence number when a clock ahead has capped the time of the older one", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        // The desktop's clock runs ahead: both reports are stamped past the server clock, so both are capped to now. The newer one
        // (sequence 2) arrives first, and the older one (sequence 1) after it: the older one must not replace it.
        await report(device, Date.now() + 600_000, { seq: 2, usage: usage(11) });
        const older = await report(device, Date.now() + 500_000, { seq: 1, usage: usage(10) });

        expect(older.status).toBe(200);
        expect(await rowOf(threadId)).toMatchObject({ agentState: { usage: usage(11) }, agentStateSeq: 2 });
    });

    it("keeps the newest sequence when a report repeats the stored values, so a delayed older report cannot overwrite them", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const at = Date.now() - 2000;

        await report(device, at, { seq: 1, usage: usage(10) });
        await report(device, at + 500, { seq: 3, usage: usage(10) });

        // An older report arrives after the repeat: it is older than the newest observation, so it is dropped.
        await report(device, at + 100, { seq: 2, usage: usage(11) });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { usage: usage(10) }, agentStateSeq: 3 });
    });

    it("confirms a refused option change once the agent reports the value it asked for, and not a refusal it gave", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const option = { category: "model", choices: [{ name: "Deep", value: "deep" }], currentValue: "deep", id: "model", name: "Model" };
        const refusedBy = async (reason: string) => {
            const session = await rowOf(threadId);

            await harness.run(async (ctx: any) => {
                await ctx.db.patch("acpSessions", session._id, {
                    optionResult: { at: 1, callId: "c1", optionId: "model", outcome: "refused", reason, valueId: "deep" },
                });
            });
        };
        const resultOf = async () => {
            const session = await rowOf(threadId);

            return session.optionResult;
        };

        // A late answer: the desktop had given up on the change, the agent applied it.
        await refusedBy("the agent did not answer");
        await report(device, Date.now(), { configOptions: [option], seq: 1 });
        expect(await resultOf()).toMatchObject({ callId: "c1", outcome: "confirmed", valueId: "deep" });
        expect(await resultOf()).not.toHaveProperty("reason");

        // A restart before the answer was recorded: the same report settles it.
        await refusedBy("the app restarted before the agent answered, so the change may or may not have been made");
        await report(device, Date.now(), { configOptions: [option], seq: 2 });
        expect(await resultOf()).toMatchObject({ outcome: "confirmed" });

        // A refusal the agent gave is not settled by a report that happens to show the value.
        await refusedBy("the agent did not accept the change");
        await report(device, Date.now(), { configOptions: [option], seq: 3 });
        expect(await resultOf()).toMatchObject({ outcome: "refused" });
    });

    const commands = (...names: string[]) =>
        names.map((name) => {
            return { description: `Does ${name}`, name };
        });

    it("stores the agent's commands, with an input hint, and the owner reads them back", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const list = [{ description: "Review", hint: "a branch", name: "review" }, ...commands("compact")];

        const result = await report(device, 1000, { availableCommands: list });

        expect(result.status).toBe(200);
        expect(await rowOf(threadId)).toMatchObject({ agentState: { availableCommands: list }, agentStateAt: 1000 });
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ agentState: { availableCommands: list } });
    });

    it("replaces the commands with a newer list and keeps the usage a later report leaves out", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, { availableCommands: commands("a", "b"), usage: usage(5) });
        await report(device, 2000, { availableCommands: commands("c") });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { availableCommands: commands("c"), usage: usage(5) }, agentStateAt: 2000 });
    });

    it("keeps the stored list when the same commands arrive again, and a reordered list replaces it", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, { availableCommands: commands("a", "b") });
        await report(device, 2000, { availableCommands: commands("a", "b") });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { availableCommands: commands("a", "b") }, agentStateAt: 2000 });

        await report(device, 3000, { availableCommands: commands("b", "a") });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { availableCommands: commands("b", "a") }, agentStateAt: 3000 });
    });

    it("stores a commands-only report, leaves the usage alone, and advances the watermark", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, { usage: usage(5) });
        await report(device, 2000, { availableCommands: commands("a") });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { availableCommands: commands("a"), usage: usage(5) }, agentStateAt: 2000 });
    });

    it("drops an older commands report that arrives after a newer one", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 3000, { availableCommands: commands("new") });
        const late = await report(device, 2000, { availableCommands: commands("old") });

        expect(late.status).toBe(200);
        expect(await rowOf(threadId)).toMatchObject({ agentState: { availableCommands: commands("new") }, agentStateAt: 3000 });
    });

    it("refuses commands past the bounds", async () => {
        const device = await pair(ownerId);

        await openSession(device);

        const entry = { description: "d", name: "n" };

        for (const bad of [
            Array.from({ length: 101 }, (_, index) => {
                return { ...entry, name: `n${index}` };
            }),
            [{ ...entry, name: "n".repeat(65) }],
            [{ ...entry, name: "" }],
            [{ ...entry, description: "d".repeat(301) }],
            [{ ...entry, hint: "h".repeat(201) }],
        ]) {
            const result = await report(device, 1000, { availableCommands: bad });

            expect(result.status).toBe(400);
        }
    });

    it("refuses a report for a session the device does not hold", async () => {
        const device = await pair(ownerId);

        await openSession(device);
        const result = await report(device, 1000, { usage: usage(10) }, "no-such-session");

        // Refused as any unknown session is (403): not 401, which counts toward a device's revocation streak.
        expect(result.status).toBe(403);
    });

    it("refuses a report with another event beside it", async () => {
        const device = await pair(ownerId);

        await openSession(device);
        const result = await ingest(device, { events: [{ at: 1000, kind: "session_state", usage: usage(10) }, SESSION_OPEN] });

        expect(result.status).toBe(403);
    });

    it("refuses a report sent inside a turn, or beside other events of an import, so it is never stored as a turn chunk", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const state = { at: 1000, kind: "session_state", usage: usage(10) };

        const inTurn = await ingest(device, { events: [{ kind: "turn_start", text: "hi" }, state], firstSeq: 0, threadId, turnId: "t9" });
        const inImport = await ingest(device, { events: [{ kind: "import_end" }, state], firstSeq: 0, threadId, turnId: "t9" });

        expect(inTurn.status).toBe(403);
        expect(inImport.status).toBe(403);
        expect(await rowOf(threadId)).not.toHaveProperty("agentStateAt");
    });

    it("keeps the state in the GDPR export and on every reader of the session row", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, { usage: usage(10) });

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(collectAcpSessionsForExport, { userId: ownerId }))) as {
            sessions: Record<string, unknown>[];
        };

        expect(exported.sessions.find((session) => session.threadId === threadId)).toMatchObject({ agentState: { usage: usage(10) } });
        await expect(as(ownerId).query(listHostSessions as never, {} as never)).resolves.toEqual(
            expect.arrayContaining([expect.objectContaining({ threadId })]),
        );
        // A host thread that sent no capability report reads as all unknown, and the state never leaks into it.
        await expect(as(ownerId).query(getThreadCapabilities as never, { threadId } as never)).resolves.toEqual({ groups: {}, reportedAt: 0, version: 1 });
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({ agentState: { usage: usage(10) } });
    });

    it("refuses a report whose counts are not whole non-negative numbers", async () => {
        const device = await pair(ownerId);

        await openSession(device);

        for (const bad of [
            { size: 10, used: 1.5 },
            { size: 10, used: -1 },
        ]) {
            const result = await report(device, 1000, { usage: bad });

            expect(result.status).toBe(400);
        }
    });
});

describe("what the agent reports about its options", () => {
    const option = (current: string, extra: Record<string, unknown> = {}) => {
        return {
            category: "model",
            choices: [
                { name: "Fast", value: "fast" },
                { name: "Deep", value: "deep" },
            ],
            currentValue: current,
            id: "model",
            name: "Model",
            ...extra,
        };
    };
    const report = (device: Paired, at: number, body: Record<string, unknown>) => ingest(device, { events: [{ at, kind: "session_state", ...body }] });
    const rowOf = async (threadId: string) => await harness.run(async (ctx: any) => await ctx.db.acpSessions.findFirst({ where: { threadId } }));

    it("stores the options, the legacy modes and the legacy models, and the owner reads them back", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const modes = { available: [{ id: "ask", name: "Ask" }], current: "ask" };
        const models = { available: [{ id: "m1", name: "M1" }], current: "m1" };

        const posted = await report(device, 1000, { configOptions: [option("fast")], models, modes });

        expect(posted.status).toBe(200);
        expect(await rowOf(threadId)).toMatchObject({ agentState: { configOptions: [option("fast")], models, modes }, agentStateAt: 1000 });
        await expect(as(ownerId).query(getHostSession as never, { threadId } as never)).resolves.toMatchObject({
            agentState: { configOptions: [option("fast")], models, modes },
        });
    });

    it("replaces a field it carries and keeps the ones it leaves out", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, { configOptions: [option("fast")], usage: { size: 100, used: 1 } });
        await report(device, 2000, { configOptions: [option("deep")] });

        expect(await rowOf(threadId)).toMatchObject({ agentState: { configOptions: [option("deep")], usage: { size: 100, used: 1 } }, agentStateAt: 2000 });
    });

    it("reports the models and the reasoning support of options whatever the case of their categories", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);

        await report(device, 1000, {
            configOptions: [
                { ...option("fast"), category: "Model" },
                { category: "Thought_Level", choices: [{ name: "Low", value: "low" }], currentValue: "low", id: "effort", name: "Effort" },
            ],
        });

        await expect(as(ownerId).query(getThreadCapabilities as never, { threadId } as never)).resolves.toMatchObject({
            groups: {
                identity: {
                    models: [
                        { id: "fast", name: "Fast" },
                        { id: "deep", name: "Deep" },
                    ],
                    reasoningEffort: { degradation: "none", supported: true },
                },
            },
        });
    });

    it("writes nothing when the options repeat, whatever order the keys arrive in", async () => {
        const device = await pair(ownerId);
        const threadId = await openSession(device);
        const reordered = {
            category: "model",
            choices: [
                { name: "Fast", value: "fast" },
                { name: "Deep", value: "deep" },
            ],
            currentValue: "fast",
            id: "model",
            name: "Model",
        };

        await report(device, 1000, { configOptions: [option("fast")] });
        await report(device, 2000, { configOptions: [reordered] });

        // The values are stored, so only the watermark moves.
        expect(await rowOf(threadId)).toMatchObject({ agentState: { configOptions: [option("fast")] }, agentStateAt: 2000 });

        // A different choice list is a change, even with the same current value.
        await report(device, 3000, { configOptions: [option("fast", { choices: [{ name: "Fast", value: "fast" }] })] });

        expect(await rowOf(threadId)).toMatchObject({ agentStateAt: 3000 });
    });

    it("refuses more than 20 options, more than 100 choices and text past the bounds", async () => {
        const device = await pair(ownerId);

        await openSession(device);

        const many = Array.from({ length: 21 }, (_unused, index) => option("fast", { id: `o${String(index)}` }));
        const choices = Array.from({ length: 101 }, (_unused, index) => {
            return { name: "C", value: `c${String(index)}` };
        });

        for (const body of [
            { configOptions: many },
            { configOptions: [option("fast", { choices })] },
            { configOptions: [option("fast", { id: "x".repeat(129) })] },
            { configOptions: [option("fast", { name: "x".repeat(201) })] },
            { modes: { available: [], current: "x".repeat(129) } },
        ]) {
            const refused = await report(device, 1000, body);

            expect(refused.status).toBe(400);
        }
    });
});

describe("the question for the account's repository key", () => {
    const ask = async (device: Paired, secret = device.secret, check = "repo_key") => {
        const payload = JSON.stringify({ check, deviceId: device.deviceId, issuedAt: Date.now(), kind: "turn", v: 1 });
        const body = JSON.stringify({ payload, signature: await signDevicePayload(secret, "turn", payload) });
        const response = await hostRepoKeyHttpAction(httpContext(), new Request("https://example.test/hosts/repo-key", { body, method: "POST" }));

        return { json: (await response.json()) as { key?: string; offers?: boolean }, status: response.status };
    };

    it("gives each account's computers one key of their own, and nobody without the computer's signature any", async () => {
        const [laptop, desk] = [await pair(ownerId), await pair(ownerId)];
        const stranger = await pair(await insertUser());
        const mine = await ask(laptop);
        const sibling = await ask(desk);
        const theirs = await ask(stranger);

        expect(mine).toEqual({ json: { key: expect.stringMatching(REPO_KEY), offers: false }, status: 200 });
        expect(sibling).toEqual(mine);
        expect(theirs.status).toBe(200);
        expect(theirs.json.key).not.toBe(mine.json.key);

        await expect(ask(laptop, stranger.secret)).resolves.toMatchObject({ status: 401 });
        // Whether the folders are to be named is the owner's own flag.
        flags.on = ownerId;
        await expect(ask(laptop)).resolves.toMatchObject({ json: { key: mine.json.key, offers: true } });
        await expect(ask(stranger)).resolves.toMatchObject({ json: { offers: false } });
        flags.isDown = true;
        await expect(ask(laptop)).resolves.toEqual({ json: { key: mine.json.key }, status: 200 });
        flags.isDown = false;
        flags.on = undefined;

        // Another signed question of the same computer is not this one.
        await expect(ask(laptop, laptop.secret, "fork_hold")).resolves.toMatchObject({ status: 400 });
    });

    it("refuses a server and a machine paired by code", async () => {
        const device = await pair(ownerId);

        await harness.run(async (ctx: any) => await ctx.db.patch("devices", device.deviceId, { transport: "headless" }));
        expect(await ask(device)).toEqual({ json: { error: "refused" }, status: 403 });
    });
});

describe("the fork hold question", () => {
    const forkHoldRequest = (body: unknown): Request =>
        new Request("https://example.test/hosts/fork-hold", { body: typeof body === "string" ? body : JSON.stringify(body), method: "POST" });

    const HOLD_CHECK = { check: "fork_hold" };

    /** What a computer sends before it hands its agent a prompt typed in its own window: signed like a turn post, naming its own session. */
    const holdQuestion = async (device: Paired, sessionId = "host-s1", fields: Record<string, unknown> | undefined = HOLD_CHECK, secret = device.secret) => {
        const payload = JSON.stringify({ deviceId: device.deviceId, issuedAt: Date.now(), kind: "turn", sessionId, v: 1, ...fields });
        const response = await hostForkHoldHttpAction(httpContext(), forkHoldRequest({ payload, signature: await signDevicePayload(secret, "turn", payload) }));

        return { json: (await response.json()) as Record<string, unknown>, status: response.status };
    };

    /** A fork of `sourceThreadId`, queued but not yet decided: its chat and its `starting` session carry the marks `forkChat` leaves. */
    const queueFork = async (device: Paired, sourceThreadId: string, hostSessionId: string): Promise<string> =>
        (await harness.run(async (ctx: any) => {
            const child = await ctx.db.insert("threads", { runner: "host", status: "active", title: "fork", userId: device.userId } as never);

            await ctx.db.insert("acpSessions", {
                agentKey: "claude",
                agentLabel: "Claude Code",
                awaitingForkResult: true,
                createdAt: Date.now(),
                deviceId: device.deviceId,
                folderId: "f1",
                folderLabel: "neore",
                forkSourceThreadId: sourceThreadId,
                hostSessionId,
                status: "starting",
                threadId: child,
                updatedAt: Date.now(),
                userId: device.userId,
            } as never);

            return child;
        })) as string;

    it("lets the web resume a fork whose start failed, but not one whose agent opened", async () => {
        const device = await pair(ownerId);

        await offerSessionPair(device);

        const source = await openSession(device);
        const failed = await queueFork(device, source, "fork-s1");
        const opened = await queueFork(device, source, "fork-s2");
        const view = async (threadId: string) => (await as(ownerId).query(getHostSession as never, { threadId } as never)) as Record<string, unknown>;
        const end = async (threadId: string) =>
            await harness.run(async (ctx: any) => {
                const session = await ctx.db.acpSessions.findFirst({ where: { threadId } });

                await ctx.db.patch("acpSessions", session._id, { status: "ended" });
            });

        // The second fork's agent reports that it forked: the real `session_open`, which takes the wait mark off.
        const reported = await ingest(device, { events: [{ ...SESSION_OPEN, fork: { forked: true } }], sessionId: "fork-s2" });

        expect(reported.status).toBe(200);
        await end(failed);
        await end(opened);

        expect(await view(failed)).toMatchObject({ canResumeFork: true, status: "ended" });
        expect(await view(opened)).toMatchObject({ status: "ended" });
        expect(await view(opened)).not.toHaveProperty("canResumeFork");
    });

    it("says a chat is held while a fork of it waits for its agent, and not once the fork's agent has reported", async () => {
        const device = await pair(ownerId);
        const source = await openSession(device);

        expect(await holdQuestion(device)).toMatchObject({ json: { pending: false }, status: 200 });

        await queueFork(device, source, "fork-s1");

        expect(await holdQuestion(device)).toMatchObject({ json: { pending: true }, status: 200 });

        // The fork's own agent reports that it forked: the real `session_open`, not an edit of the row.
        const opened = await ingest(device, { events: [{ ...SESSION_OPEN, fork: { forked: true } }], sessionId: "fork-s1" });

        expect(opened.status).toBe(200);
        expect(await holdQuestion(device)).toMatchObject({ json: { pending: false }, status: 200 });
    });

    /**
     * The chat's agent is owed a handoff, as after a fork that fell back to a new chat: a copied message and a divider after it that carries `text`
     * (`settleForkFallback`), the chat marked as handed over. `marked: false` leaves the mark off, as for a chat that never was.
     */
    const oweHandoff = async (threadId: string, text: string, marked = true): Promise<void> => {
        const { insertAgentSwitchRow } = await import("../agent/table-writes");

        await harness.run(async (ctx: any) => {
            const copied = await ctx.db.insert("messages", {
                message: { content: "an earlier question", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                threadId,
                tool: false,
                userId: ownerId,
            });
            const agent = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore", hostId: "h1", kind: "host" as const };

            await insertAgentSwitchRow(ctx.db, {
                order: 1,
                parentMessageId: copied,
                part: { from: agent, handoff: text, mode: "portable", startMessageId: "first", to: agent },
                threadId: threadId as never,
                userId: ownerId,
            });

            if (marked) {
                await ctx.db.patch("threads", threadId, { hasHandoff: true });
            }
        });
    };

    /** The body of the answer to the fork-hold question. */
    const holdAnswer = async (device: Paired): Promise<Record<string, unknown>> => {
        const { json } = await holdQuestion(device);

        return json;
    };

    const userTexts = async (threadId: string): Promise<unknown[]> => {
        const rows = await messagesOf(threadId);

        return rows.filter((message) => message.message.role === "user").map((message) => message.message.content);
    };

    const sessionField = async (threadId: string, field: string): Promise<unknown> =>
        (await harness.run(async (ctx: any) => {
            const session = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            return session?.[field];
        })) as unknown;

    /** The post that starts a turn typed on the computer, which says its prompt had the chat's pending handoff in front of it. */
    const handedOver = async (device: Paired, threadId: string, events: unknown[]) =>
        await ingest(device, { carriesHandoff: true, events, firstSeq: 0, threadId, turnId: "t1", typed: true });

    describe("a chat whose agent is still owed a handoff", () => {
        it("carries it in the clear answer, with the reservation, and nothing in a chat that is owed none", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            expect(await holdQuestion(device)).not.toMatchObject({ json: { pendingHandoff: expect.anything() } });

            await oweHandoff(threadId, "Earlier: an earlier question");

            const { json, status } = await holdQuestion(device);

            expect(status).toBe(200);
            expect(json).toMatchObject({ pending: false, pendingHandoff: { text: "Earlier: an earlier question" }, reservationId: expect.any(String) });
        });

        it("reads nothing of a chat that was never marked as handed over, and gives none while a fork is pending", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await oweHandoff(threadId, "Earlier: an earlier question", false);
            expect(await holdAnswer(device)).not.toHaveProperty("pendingHandoff");

            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { hasHandoff: true }));
            expect(await holdAnswer(device)).toHaveProperty("pendingHandoff");

            await queueFork(device, threadId, "fork-s1");
            expect(await holdAnswer(device)).toEqual({ pending: true });
        });

        it("stays pending when the question is not followed by a prompt, or the hold is released", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await oweHandoff(threadId, "Earlier: an earlier question");

            const first = await holdQuestion(device);

            await holdQuestion(device, "host-s1", { check: "fork_release", reservationId: first.json.reservationId });

            // A second question while the first reservation is live gets its own reservation, so the desktop always has one to hold the chat with.
            const second = await holdAnswer(device);

            expect(second).toMatchObject({ pendingHandoff: { text: "Earlier: an earlier question" }, reservationId: expect.any(String) });
            expect(second.reservationId).not.toBe(first.json.reservationId);
            expect(await userTexts(threadId)).toEqual(["an earlier question"]);
        });

        it("is delivered by the turn start that says its prompt carried it: saved as the typed words alone, answered once", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await oweHandoff(threadId, "Earlier: an earlier question");

            const posted = await handedOver(device, threadId, [START("typed here"), TEXT("done")]);

            expect(posted.status).toBe(200);
            expect(await userTexts(threadId)).toEqual(["an earlier question", "typed here"]);
            expect(await streamField("t1", "carriesHandoff")).toBe(true);
            expect(await sessionField(threadId, "handoffSentAt")).toEqual(expect.any(Number));
            expect(await holdAnswer(device)).not.toHaveProperty("pendingHandoff");
        });

        it("is not delivered twice, nor lost, when the same post arrives again", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            await oweHandoff(threadId, "Earlier: an earlier question");

            const events = [START("typed here"), TEXT("done")];

            await handedOver(device, threadId, events);

            const sentAt = await sessionField(threadId, "handoffSentAt");
            const again = await handedOver(device, threadId, events);

            expect(again.status).toBe(200);
            expect(await userTexts(threadId)).toEqual(["an earlier question", "typed here"]);
            expect(await sessionField(threadId, "handoffSentAt")).toBe(sentAt);
            expect(await streamField("t1", "carriesHandoff")).toBe(true);
            expect(await holdAnswer(device)).not.toHaveProperty("pendingHandoff");
        });

        it("marks nothing for a turn start that claims a handoff when none is owed", async () => {
            const device = await pair(ownerId);
            const threadId = await openSession(device);

            const posted = await handedOver(device, threadId, [START("typed here")]);

            expect(posted.status).toBe(200);
            expect(await streamField("t1", "carriesHandoff")).toBeUndefined();
            expect(await sessionField(threadId, "handoffSentAt")).toBeUndefined();
        });
    });

    it("answers only for the asking computer's own chats, and refuses a session row that is another user's", async () => {
        const device = await pair(ownerId);
        const source = await openSession(device);
        const stranger = await pair(await insertUser());
        const strangerSource = await openSession(stranger);

        await queueFork(stranger, strangerSource, "fork-s1");

        // The stranger's own computer is told its chat is held; the owner's computer, naming the same session id, is asked about its own chat.
        expect(await holdQuestion(stranger)).toMatchObject({ json: { pending: true }, status: 200 });
        expect(await holdQuestion(device)).toMatchObject({ json: { pending: false }, status: 200 });

        // A session row this computer's id holds for a chat that is not its owner's (never written by the ingest) is refused, not answered.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("acpSessions", {
                agentKey: "claude",
                agentLabel: "Claude Code",
                createdAt: Date.now(),
                deviceId: device.deviceId,
                folderId: "f1",
                folderLabel: "neore",
                hostSessionId: "not-mine",
                status: "idle",
                threadId: strangerSource,
                updatedAt: Date.now(),
                userId: stranger.userId,
            } as never);
        });

        expect(source).not.toBe(strangerSource);
        expect(await holdQuestion(device, "not-mine")).toMatchObject({ json: { error: "refused" }, status: 403 });
    });

    /** Whether the chat of the computer's session is held against a fork: the same read the fork start makes (`hasForkReservation`). */
    /** The reservation id a clear answer carries. */
    const reservationOf = async (device: Paired): Promise<string> => {
        const { json } = await holdQuestion(device);

        return json.reservationId as string;
    };

    const reserved = async (threadId: string): Promise<boolean> =>
        (await harness.run(async (ctx: any) => await hasForkReservation(ctx, threadId as never))) as boolean;

    it("reserves the chat on a clear answer, gives the id back, and reserves nothing while a fork waits", async () => {
        const device = await pair(ownerId);
        const source = await openSession(device);

        const clear = await holdQuestion(device);

        expect(clear).toMatchObject({ json: { pending: false }, status: 200 });
        expect(typeof clear.json.reservationId).toBe("string");
        expect(await reserved(source)).toBe(true);

        // A second question holds the chat on its own: the first one's release leaves it held.
        const second = await holdQuestion(device);

        expect(second.json.reservationId).not.toBe(clear.json.reservationId);

        await queueFork(device, source, "fork-s1");

        const held = await holdQuestion(device);

        expect(held).toMatchObject({ json: { pending: true }, status: 200 });
        expect(held.json).not.toHaveProperty("reservationId");
    });

    it("releases a reservation when its computer says so, and only that one", async () => {
        const device = await pair(ownerId);
        const source = await openSession(device);
        const first = await reservationOf(device);
        const second = await reservationOf(device);
        const release = async (reservationId: unknown, from = device) => await holdQuestion(from, "host-s1", { check: "fork_release", reservationId });

        expect(await release(first)).toMatchObject({ json: { released: true }, status: 200 });
        expect(await reserved(source)).toBe(true);

        // Releasing a gone reservation again, or an id nobody took, changes nothing and is not an error.
        expect(await release(first)).toMatchObject({ json: { released: true }, status: 200 });
        expect(await release("nobody-took-this")).toMatchObject({ json: { released: true }, status: 200 });
        expect(await reserved(source)).toBe(true);

        expect(await release(second)).toMatchObject({ json: { released: true }, status: 200 });
        expect(await reserved(source)).toBe(false);

        // A release names its reservation; one without it, or too long, is malformed.
        expect(await release(undefined)).toMatchObject({ status: 400 });
        expect(await release("x".repeat(1000))).toMatchObject({ status: 400 });
    });

    it("extends a live reservation's lease when its computer renews it, and refuses to bring back one that was released or lapsed", async () => {
        const device = await pair(ownerId);
        const source = await openSession(device);
        const renew = async (id: unknown, from = device) => await holdQuestion(from, "host-s1", { check: "fork_renew", reservationId: id });

        // One that was released, or one nobody took, is not brought back.
        const released = await reservationOf(device);

        await holdQuestion(device, "host-s1", { check: "fork_release", reservationId: released });
        expect(await renew(released)).toMatchObject({ json: { renewed: false }, status: 200 });
        expect(await renew("nobody-took-this")).toMatchObject({ json: { renewed: false }, status: 200 });
        expect(await reserved(source)).toBe(false);

        // A renewal names its reservation; one without it, or too long, is malformed.
        expect(await renew(undefined)).toMatchObject({ status: 400 });
        expect(await renew("x".repeat(1000))).toMatchObject({ status: 400 });

        const reservationId = await reservationOf(device);

        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            // Renewed 20 s in, the reservation is still live 40 s in, which the original 30 s lease would not be.
            vi.setSystemTime(Date.now() + FORK_RESERVATION_TTL_MS - 10_000);
            expect(await renew(reservationId)).toMatchObject({ json: { renewed: true }, status: 200 });
            vi.setSystemTime(Date.now() + FORK_RESERVATION_TTL_MS - 10_000);
            expect(await reserved(source)).toBe(true);

            // A renewal of a reservation that has lapsed does not bring it back.
            vi.setSystemTime(Date.now() + FORK_RESERVATION_TTL_MS + 1000);
            expect(await reserved(source)).toBe(false);
            expect(await renew(reservationId)).toMatchObject({ json: { renewed: false }, status: 200 });
            expect(await reserved(source)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("renews only a reservation of the computer's own, and only with its signature", async () => {
        const device = await pair(ownerId);
        const source = await openSession(device);
        const stranger = await pair(await insertUser());
        const reservationId = await reservationOf(device);

        // Another computer naming the same session id resolves no such session on its device: nothing is renewed.
        expect(await holdQuestion(stranger, "host-s1", { check: "fork_renew", reservationId })).toMatchObject({ json: { renewed: false }, status: 200 });

        // A bad signature is refused before anything is read.
        expect(await holdQuestion(device, "host-s1", { check: "fork_renew", reservationId }, "00".repeat(32))).toMatchObject({ status: 401 });
        expect(await reserved(source)).toBe(true);
    });

    it("lets a lapsed reservation go on its own, and never lets another computer release one", async () => {
        const device = await pair(ownerId);
        const source = await openSession(device);
        const stranger = await pair(await insertUser());
        const reservationId = await reservationOf(device);

        // The stranger's computer names the same session id: it is resolved from ITS device, which has no such session.
        expect(await holdQuestion(stranger, "host-s1", { check: "fork_release", reservationId })).toMatchObject({ json: { released: false }, status: 200 });
        expect(await reserved(source)).toBe(true);

        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            vi.setSystemTime(Date.now() + FORK_RESERVATION_TTL_MS + 1000);
            expect(await reserved(source)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("refuses a question that is not signed by the computer, or is not a hold question", async () => {
        const device = await pair(ownerId);

        await openSession(device);

        const badSignature = await holdQuestion(device, "host-s1", HOLD_CHECK, "00".repeat(32));
        const notAHoldQuestion = await holdQuestion(device, "host-s1", {});
        const noSession = await holdQuestion(device, "");
        const notJson = await hostForkHoldHttpAction(httpContext(), forkHoldRequest("not json"));

        expect([badSignature.status, notAHoldQuestion.status, noSession.status, notJson.status]).toEqual([401, 400, 400, 401]);
    });
});
