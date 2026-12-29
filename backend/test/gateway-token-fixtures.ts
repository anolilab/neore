/**
 * Fixtures for the suites of the host sessions' gateway tokens (`acp/gateway-token*.test.ts`): a harness with two accounts in one organization, paired
 * computers, host sessions as a start from the web leaves them, a ledger row builder, and the fakes the code under test reaches outward through (the
 * jobs queue, the gateway's binding, the shard crossing of a signed route). A suite keeps its own `vi.mock` calls and points each at a `*Mock`
 * here; the modules under test are imported on first use, after those mocks and `vi.stubEnv`.
 */
import { lunoraTest } from "@lunora/testing";
import type { GatewayTokenSpend } from "@neore/ai/gateway";
import { vi } from "vitest";
import { signedIn } from "./signed-in";

export type Harness = ReturnType<typeof lunoraTest>;
export type Row = Record<string, any>;

export const FOLDER = "f1";

/** What the fakes saw and what they answer next. One instance per suite file: vitest gives each file its own module graph. */
export const fakes = {
    /** How many gateway responses had their body cancelled instead of read. */
    cancelledBodies: 0,
    /** Runs while the issuer call is in flight, as a revoke arriving at that moment would. */
    duringIssue: undefined as undefined | (() => Promise<void>),
    /** Runs while the gateway answers a spend read, as a rival mint writing a row would. */
    duringSpend: undefined as undefined | (() => Promise<void>),
    /** The gateway's answers for the erase route, in order; an empty list answers a complete page. */
    eraseAnswers: [] as { body?: unknown; status?: number }[],
    gatewayCalls: [] as { body: Record<string, unknown>; path: string }[],
    issueStatus: 201,
    /** The jobs the code under test queued. */
    jobs: [] as { args: Record<string, unknown>; ref: string }[],
    registry: new Map<string, unknown>(),
    /** Makes every queue send reject, as a queue that is down does. */
    rejectQueue: false,
    revokeStatus: 200,
    /** What the gateway says of a token's spend, by hash; a hash with no entry is unknown to it. An issued token is active with nothing spent, and a revoke it is sent makes it inactive. */
    spend: {} as Record<string, { isActive?: boolean; openReservations?: number; settledSpend?: number }>,
    spendStatus: 200,
    /** Makes the gateway unreachable for a spend read. */
    spendUnreachable: false,
};

export const state = { harness: undefined as unknown as Harness, nonce: 0, orgId: "", other: "", owner: "" };

export const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await state.harness.run(read)) as T;
export const action = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await state.harness.action(work)) as T;
export const as = (userId: string) => state.harness.withIdentity({ userId } as never);

// ─── the mocks a suite points its `vi.mock` calls at ──────────────────────────────────────────────────────────────────

const signedInAs = async (context: { auth: { userId?: string | null } }) =>
    context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null;

export const authHelpersMock = (original: object) => {
    return { ...original, getSessionUser: signedInAs, getSessionUserForQuery: signedInAs, getSessionUserForQueryLite: signedInAs };
};

const registeredKeyOf = (procedure: unknown): string => {
    for (const [key, registered] of fakes.registry) {
        if (registered === procedure) {
            return key;
        }
    }

    return "unregistered";
};

export const jobQueueMock = (original: object) => {
    return {
        ...original,
        // The registered procedure stands in for its reference here; a job is named by the key it was registered under (`registerModules`).
        enqueueJob: async (ref: unknown, args: Record<string, unknown>) => {
            if (fakes.rejectQueue) {
                throw new Error("the queue is down");
            }

            fakes.jobs.push({ args, ref: registeredKeyOf(ref) });
        },
        // Recorded where it is asked for; that it waits for the commit is `lib/job-queue.test.ts`'s to prove. A queue that is down does not reach the caller.
        enqueueJobAfterCommit: async (_ctx: unknown, ref: unknown, args: Record<string, unknown>) => {
            fakes.jobs.push({ args, ref: registeredKeyOf(ref) });
        },
    };
};

/** A gateway answer whose body counts when it is cancelled rather than read: the stream ends only once its one chunk has been read. */
const answer = (body: unknown, status: number): Response => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    let sent = false;
    const stream = new ReadableStream({
        cancel: () => {
            fakes.cancelledBodies += 1;
        },
        pull: (controller) => {
            if (sent) {
                controller.close();

                return;
            }

            sent = true;
            controller.enqueue(bytes);
        },
    });

    return new Response(stream, { headers: { "Content-Type": "application/json" }, status });
};

export const servicesMock = (original: object) => {
    return {
        ...original,
        gatewayFetch: () => async (input: Request | string | URL, init?: RequestInit) => {
            const path = new URL(String(input)).pathname;

            fakes.gatewayCalls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, path });

            if (path === "/internal/keys") {
                await fakes.duringIssue?.();

                fakes.spend[(JSON.parse(String(init?.body)) as { keyHash: string }).keyHash] = {};

                return answer({ ok: true }, fakes.issueStatus);
            }

            if (path === "/internal/keys/revoke") {
                const { keyHash } = JSON.parse(String(init?.body)) as { keyHash: string };

                if (fakes.revokeStatus === 200 && fakes.spend[keyHash] !== undefined) {
                    fakes.spend[keyHash] = { ...fakes.spend[keyHash], isActive: false };
                }

                return answer({ revoked: 1 }, fakes.revokeStatus);
            }

            if (path === "/internal/keys/spend") {
                const { keyHashes } = JSON.parse(String(init?.body)) as { keyHashes: string[] };
                const tokens: Record<string, GatewayTokenSpend> = {};

                await fakes.duringSpend?.();

                if (fakes.spendUnreachable) {
                    throw new Error("the gateway cannot be reached");
                }

                for (const keyHash of keyHashes) {
                    const entry = fakes.spend[keyHash];

                    tokens[keyHash] =
                        entry === undefined
                            ? { status: "unknown" }
                            : {
                                  isActive: entry.isActive ?? true,
                                  openReservations: entry.openReservations ?? 0,
                                  settledSpend: entry.settledSpend ?? 0,
                                  status: "known",
                              };
                }

                return fakes.spendStatus === 200 ? answer({ tokens }, 200) : answer({ error: "down" }, fakes.spendStatus);
            }

            const next = fakes.eraseAnswers.shift() ?? { body: { complete: true, deleted: {} } };

            return answer(next.body, next.status ?? 200);
        },
    };
};

/** An `HttpActionCtx` over the harness: every shard is the one database. */
export const httpContext = () => {
    const runners = {
        runAction: async (ref: never, args: never) => await action(async (ctx) => await ctx.runAction(ref, args)),
        runMutation: async (ref: never, args: never) => await run(async (ctx) => await ctx.runMutation(ref, args)),
        runQuery: async (ref: never, args: never) => await run(async (ctx) => await ctx.runQuery(ref, args)),
    };

    return { ...runners, auth: { getIdentity: async () => null, userId: null }, forShard: () => runners } as never;
};

/** Signed routes cross to the owner's shard as the system (`callOnShard`); here that is the harness's one database. */
export const crossShardMock = () => {
    return {
        callOnShard: async (reference: { __lunoraRef?: string; kind?: string }, args: never) => {
            const registered = reference.kind === undefined ? await import("../lunora/_generated/functions") : undefined;
            const kind = reference.kind ?? registered?.LUNORA_FUNCTIONS[reference.__lunoraRef ?? ""]?.kind;
            const runners = httpContext() as unknown as Record<"runAction" | "runMutation" | "runQuery", (r: unknown, a: never) => Promise<unknown>>;
            const methods: Record<string, "runAction" | "runMutation"> = { action: "runAction", mutation: "runMutation" };

            return await runners[methods[kind ?? ""] ?? "runQuery"](reference, args);
        },
    };
};

export const internalMock = async (original: object) => {
    const { registeredApi } = await import("./registered-api");

    return registeredApi(original, fakes.registry);
};

// ─── setup ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Registers the modules the code under test calls through `internal.*`. */
export const registerModules = async (extra: Record<string, Record<string, unknown>> = {}) => {
    const { registerModule } = await import("./registered-api");

    registerModule(fakes.registry, "lib_shard_routes", await import("../lunora/lib/shard-routes"));
    registerModule(fakes.registry, "lib_shard_housekeeping", await import("../lunora/lib/shard-housekeeping"));
    registerModule(fakes.registry, "acp_ingest", await import("../lunora/acp/ingest"));
    registerModule(fakes.registry, "acp_gateway_token", await import("../lunora/acp/gateway-token"));
    registerModule(fakes.registry, "acp_gateway_token_eligibility", await import("../lunora/acp/gateway-token-eligibility"));

    for (const [key, module] of Object.entries(extra)) {
        registerModule(fakes.registry, key, module);
    }
};

/** A fresh harness with two accounts that are members of one organization, and the fakes reset. `now` pins `ctx.now`, for a test that tells the transaction's clock from the wall clock. */
export const setupAt = async (now?: number) => {
    const keyBytes = new Uint8Array(32);

    crypto.getRandomValues(keyBytes);
    vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

    const { default: schema } = await import("../lunora/schema");

    state.harness = lunoraTest(schema as never, now === undefined ? {} : { now });
    fakes.cancelledBodies = 0;
    fakes.duringIssue = undefined;
    fakes.duringSpend = undefined;
    fakes.eraseAnswers.length = 0;
    fakes.gatewayCalls.length = 0;
    fakes.issueStatus = 201;
    fakes.jobs.length = 0;
    fakes.rejectQueue = false;
    fakes.revokeStatus = 200;
    fakes.spend = {};
    fakes.spendStatus = 200;
    fakes.spendUnreachable = false;

    const insertUser = async (): Promise<string> =>
        await run(
            async (ctx) =>
                await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
        );

    state.owner = await insertUser();
    state.other = await insertUser();
    state.orgId = await run(async (ctx) => await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, name: "Org", slug: "org" }));

    for (const userId of [state.owner, state.other]) {
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: state.orgId, role: "member", userId }));
    }
};

export const setup = async () => await setupAt();

export const teardown = () => {
    state.harness.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
};

// ─── rows ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Paired {
    deviceId: string;
    secret: string;
    userId: string;
}

export const pair = async (userId: string): Promise<Paired> => {
    const devices = await import("../lunora/devices/functions");
    const { deviceId, secret } = (await signedIn(state.harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as {
        deviceId: string;
        secret: string;
    };

    return { deviceId, secret, userId };
};

export interface SeedSession {
    creditOverride?: number;
    folderId?: string;
    /** The thread's organization: this suite's, or none (a personal thread), or only a temporary chat's `capOrganizationId`. */
    organization?: "cap-only" | "none" | "org" | string;
    status?: "ended" | "starting";
    usedCredits?: number;
    withCredits?: boolean;
}

/** An organization, a member with credits, a host thread and its `starting` session on `device`, as a start from the web leaves them. */
export const seedSession = async (device: Paired, hostSessionId: string, seed: SeedSession = {}): Promise<{ sessionRow: string; threadId: string }> =>
    await run(async (ctx) => {
        const organization = seed.organization ?? "org";
        const organizationId = organization === "org" || organization === "cap-only" ? state.orgId : organization;
        const threadId = await ctx.db.insert("threads", {
            runner: "host",
            status: "active",
            title: "T",
            userId: device.userId,
            ...(organization === "org" && { organizationId }),
            ...(organization === "cap-only" && { capOrganizationId: organizationId }),
            ...(organization !== "none" && organization !== "cap-only" && organization !== "org" && { organizationId }),
        });

        if (
            seed.withCredits !== false &&
            organization !== "none" &&
            !(await ctx.db.memberCredits.findFirst({ where: { organizationId, userId: device.userId } }))
        ) {
            await ctx.db.insert("memberCredits", {
                creditOverride: seed.creditOverride ?? 100_000,
                memberId: "m",
                organizationId,
                usedCredits: seed.usedCredits ?? 0,
                userId: device.userId,
            });
        }

        const sessionRow = await ctx.db.insert("acpSessions", {
            agentKey: "neore",
            agentLabel: "Neore",
            createdAt: 1,
            deviceId: device.deviceId,
            folderId: seed.folderId ?? FOLDER,
            folderLabel: "neore",
            hostSessionId,
            status: seed.status ?? "starting",
            threadId,
            updatedAt: 1,
            userId: device.userId,
        });

        return { sessionRow: sessionRow as string, threadId: threadId as string };
    });

const EIGHT_HOURS = 8 * 60 * 60 * 1000;
const SETTLE = 16 * 60 * 1000;

/** A full ledger row with its defaults (a live token of the suite's organization, given out now), overridden field by field. */
export const tokenRow = (over: Row): Row => {
    const now = Date.now();

    state.nonce += 1;

    return {
        budget: 1,
        createdAt: now,
        expiresAt: now + EIGHT_HOURS,
        heldUntil: now + EIGHT_HOURS + SETTLE,
        hostSessionId: `seeded-${String(state.nonce)}`,
        keyHash: `hash-${String(state.nonce)}`,
        organizationId: state.orgId,
        state: "active",
        userId: state.owner,
        ...over,
    };
};

/** Inserts a ledger row for `device`'s account; a thread of its own unless `threadId` is given. */
export const seedToken = async (device: Paired, over: Row = {}): Promise<Row> =>
    await run(async (ctx) => {
        const threadId = over.threadId ?? (await ctx.db.insert("threads", { runner: "host", status: "active", title: "T", userId: device.userId }));
        const id = await ctx.db.insert("acpGatewayTokens", tokenRow({ deviceId: device.deviceId, threadId, userId: device.userId, ...over }));

        return await ctx.db.get("acpGatewayTokens", id);
    });

export const ledger = async (): Promise<Row[]> => await run(async (ctx) => await ctx.db.query("acpGatewayTokens").collect());

/** The newest ledger row of a session. */
export const ledgerRowOf = async (hostSessionId: string): Promise<Row | undefined> => {
    const rows = await ledger();

    return rows.find((row) => row.hostSessionId === hostSessionId);
};

export const mintArgs = (device: Paired, sessionId: string, over: Row = {}) => {
    state.nonce += 1;

    return { deviceId: device.deviceId, folderId: FOLDER, keyHash: `hash-${String(state.nonce)}`, mintId: `mint-${String(state.nonce)}`, sessionId, ...over };
};

/** The mint action, as the signed route runs it. */
export const mint = async (device: Paired, sessionId: string, over: Row = {}) => {
    const tokens = await import("../lunora/acp/gateway-token");

    return await action(async (ctx) => await ctx.runAction(tokens.mintHostGatewayToken, mintArgs(device, sessionId, over)));
};

/** The gateway's issuer calls the fake saw. */
export const issued = () => fakes.gatewayCalls.filter((call) => call.path === "/internal/keys");

/** Another organization the owner is a member of, with a session in it. */
export const secondOrganization = async (device: Paired, sessionId: string, creditOverride: number): Promise<string> => {
    const organizationId = await run(async (ctx) => await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, name: "Second", slug: "second" }));

    await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: device.userId }));
    await seedSession(device, sessionId, { creditOverride, organization: organizationId });

    return organizationId;
};
