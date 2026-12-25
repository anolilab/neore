/**
 * The background refresh of connector sign-ins.
 *
 * The first block is the race the design rests on: a run and the sweep refreshing one grant at once, against a provider
 * that rotates its refresh token (a second use of a token is `invalid_grant`). Then the rules for which grants are picked
 * up, what a refusal and a transient failure do, and the storage-side steps against the in-memory harness.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../_generated/dataModel";
import { LAST_USED_WRITE_INTERVAL_MS, RECENT_USE_WINDOW_MS, REFRESH_AHEAD_MS, REFRESH_BATCH, REFRESH_RETRY_AFTER_MS } from "./lib/refresh-timing";

const { enqueueJob } = vi.hoisted(() => {
    return { enqueueJob: vi.fn(async () => {}) };
});

vi.mock("../lib/job-queue", () => {
    return { enqueueJob };
});

vi.mock("../lib/shard-context", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/shard-context")>()), currentUserShard: () => "alice" };
});

const { default: schema } = await import("../schema");
const { oauthHooksFor, obtainAccessToken } = await import("./lib/grant-runtime");
const { deferredAttemptAt, isDueForBackgroundRefresh } = await import("./lib/refresh-timing");
const { decryptConnectorTokens, encryptConnectorTokens } = await import("./lib/token-crypto");
const { deferGrants, getGrantForRefresh, markGrantSignedOut, refreshGrantInBackground, revokeDropped, runRefreshJob, sweepConnectorRefresh } =
    await import("./refresh-sweep");
const {
    claimRefreshLease,
    getCurrentEncryptedTokens,
    grantIsSignedInAgain,
    markConnectorStatus,
    releaseRefreshLease,
    saveMcpServerGrant,
    storeRefreshedTokens,
    touchGrantUsed,
} = await import("./store");

beforeAll(() => {
    vi.stubEnv("CONNECTOR_ENCRYPTION_KEY", btoa("k".repeat(32)));
});

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const oauthClient = {
    clientId: "cid",
    clientSource: "dcr" as const,
    issuer: "https://mcp.example.com",
    resource: "https://mcp.example.com/mcp",
    tokenEndpoint: "https://mcp.example.com/token",
    tokenEndpointAuthMethod: "none" as const,
};

describe("isDueForBackgroundRefresh", () => {
    const now = 1_000_000_000_000;
    const due = { connectedAt: now - DAY, hasRefreshToken: true, lastUsedAt: now - DAY, status: "connected", tokenExpiresAt: now + 10 * MINUTE };

    it("picks up a grant that expires inside the window, or already has", () => {
        expect(isDueForBackgroundRefresh(due, now)).toBe(true);
        expect(isDueForBackgroundRefresh({ ...due, tokenExpiresAt: now - MINUTE }, now)).toBe(true);
    });

    it("leaves alone a grant outside the window", () => {
        expect(isDueForBackgroundRefresh({ ...due, tokenExpiresAt: now + REFRESH_AHEAD_MS + MINUTE }, now)).toBe(false);
    });

    it("leaves alone a grant no run has used for 14 days, counting a recent connection as use", () => {
        const idle = { ...due, connectedAt: now - RECENT_USE_WINDOW_MS - DAY, lastUsedAt: now - RECENT_USE_WINDOW_MS - DAY };

        expect(isDueForBackgroundRefresh(idle, now)).toBe(false);
        expect(isDueForBackgroundRefresh({ ...idle, lastUsedAt: undefined }, now)).toBe(false);
        expect(isDueForBackgroundRefresh({ ...idle, connectedAt: now - DAY, lastUsedAt: undefined }, now)).toBe(true);
    });

    it("leaves alone a grant with no refresh token, no expiry or a status other than connected", () => {
        expect(isDueForBackgroundRefresh({ ...due, hasRefreshToken: false }, now)).toBe(false);
        expect(isDueForBackgroundRefresh({ ...due, hasRefreshToken: undefined }, now)).toBe(false);
        expect(isDueForBackgroundRefresh({ ...due, tokenExpiresAt: undefined }, now)).toBe(false);

        for (const status of ["expired", "disconnected"]) {
            expect(isDueForBackgroundRefresh({ ...due, status }, now)).toBe(false);
        }
    });

    it("picks up a grant whose last refresh failed transiently, as a run would retry it", () => {
        expect(isDueForBackgroundRefresh({ ...due, status: "error" }, now)).toBe(true);
    });

    it("waits after an attempt, whatever its outcome", () => {
        expect(isDueForBackgroundRefresh({ ...due, refreshAttemptedAt: now - REFRESH_RETRY_AFTER_MS + MINUTE }, now)).toBe(false);
        expect(isDueForBackgroundRefresh({ ...due, refreshAttemptedAt: now - REFRESH_RETRY_AFTER_MS }, now)).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// The race: one grant, a run and the sweep, a provider that rotates its refresh token
// ---------------------------------------------------------------------------

interface World {
    ctx: Parameters<typeof obtainAccessToken>[0];
    fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
    provider: { exchanges: number; rejected: number; transient: boolean; validRefresh: string };
    record: Parameters<typeof obtainAccessToken>[1];
    ref: { id: Id<"userConnectors">; table: "userConnectors" };
    row: { encryptedTokens: string; lease: boolean; signedOut: number; status: string; tokenExpiresAt: number; touched: number };
}

const procedureName = (reference: { __lunoraRef: string }): string => reference.__lunoraRef.slice(reference.__lunoraRef.indexOf(":") + 1);

const makeWorld = async (expiresInMs = 4 * MINUTE): Promise<World> => {
    const ref = { id: "c1" as Id<"userConnectors">, table: "userConnectors" as const };
    const row = {
        encryptedTokens: await encryptConnectorTokens({ accessToken: "a0", refreshToken: "r0" }),
        lease: false,
        signedOut: 0,
        status: "connected",
        tokenExpiresAt: Date.now() + expiresInMs,
        touched: 0,
    };
    const provider = { exchanges: 0, rejected: 0, transient: false, validRefresh: "r0" };

    const fetchImpl = async (_url: string, init: RequestInit): Promise<Response> => {
        if (provider.transient) {
            return new Response("unavailable", { status: 503 });
        }

        const token = new URLSearchParams(String(init.body)).get("refresh_token");

        if (token === provider.validRefresh) {
            provider.exchanges += 1;
            provider.validRefresh = `r${provider.exchanges}`;

            return Response.json({ access_token: `a${provider.exchanges}`, expires_in: 3600, refresh_token: provider.validRefresh, token_type: "Bearer" });
        }

        provider.rejected += 1;

        return Response.json({ error: "invalid_grant" }, { status: 400 });
    };

    const ctx = {
        runMutation: vi.fn(async (reference: { __lunoraRef: string }, args: Record<string, any>) => {
            const name = procedureName(reference);

            if (name === "claimRefreshLease") {
                if (args["expectedEncryptedTokens"] !== row.encryptedTokens || row.lease) {
                    return { claimed: false, current: row.encryptedTokens };
                }

                row.lease = true;

                return { claimed: true, current: row.encryptedTokens };
            }

            if (name === "releaseRefreshLease") {
                row.lease = false;

                return null;
            }

            if (name === "storeRefreshedTokens") {
                if (args["expectedEncryptedTokens"] !== row.encryptedTokens) {
                    return { applied: false, current: row.encryptedTokens };
                }

                row.encryptedTokens = args["encryptedTokens"];
                row.tokenExpiresAt = args["tokenExpiresAt"] ?? row.tokenExpiresAt;
                row.lease = false;

                return { applied: true, current: row.encryptedTokens };
            }

            if (name === "markGrantSignedOut") {
                if (row.status !== "connected" || row.encryptedTokens !== args["expectedEncryptedTokens"]) {
                    return false;
                }

                row.signedOut += 1;
                row.status = "expired";

                return true;
            }

            if (name === "deferGrants") {
                return null;
            }

            if (name === "touchGrantUsed") {
                row.touched += 1;

                return null;
            }

            throw new Error(`unexpected mutation ${name}`);
        }),
        runQuery: vi.fn(async (reference: { __lunoraRef: string }) => {
            const name = procedureName(reference);

            if (name === "getCurrentEncryptedTokens") {
                return row.encryptedTokens;
            }

            if (name === "getGrantForRefresh") {
                return {
                    encryptedTokens: row.encryptedTokens,
                    hasRefreshToken: true,
                    oauthClient,
                    ref,
                    status: row.status,
                    tokenExpiresAt: row.tokenExpiresAt,
                };
            }

            throw new Error(`unexpected query ${name}`);
        }),
    } as unknown as World["ctx"];

    return {
        ctx,
        fetchImpl,
        provider,
        record: { encryptedTokens: row.encryptedTokens, oauthClient, ref, tokenExpiresAt: row.tokenExpiresAt },
        ref,
        row,
    };
};

describe("a run and the sweep refreshing one grant at once", () => {
    // Each caller's request waits at its own gate once it holds the right to exchange, so the test chooses who is mid-exchange.
    const gatedCallers = (world: World) => {
        const gates = { run: Promise.withResolvers<void>(), sweep: Promise.withResolvers<void>() };
        const arrived = { run: Promise.withResolvers<void>(), sweep: Promise.withResolvers<void>() };
        const reached: string[] = [];
        const through = (caller: "run" | "sweep") => async (url: string, init: RequestInit) => {
            reached.push(caller);
            arrived[caller].resolve();
            await gates[caller].promise;

            return await world.fetchImpl(url, init);
        };

        return { arrived, gates, reached, through };
    };

    it("sends the refresh token once: the caller that holds the lease exchanges, the other never reaches the provider (run first)", async () => {
        const world = await makeWorld();
        const { arrived, gates, reached, through } = gatedCallers(world);

        const run = obtainAccessToken(world.ctx, world.record, through("run"));

        // The run is at the provider, so it holds the lease.
        await arrived.run.promise;

        // The sweep finds a run mid-exchange and the grant's own token still alive: it changes nothing, and needs no gate to finish.
        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: through("sweep") })).resolves.toBe("transient");
        gates.run.resolve();
        await expect(run).resolves.toStrictEqual({ accessToken: "a1", encryptedTokens: expect.any(String) });
        expect(reached).toStrictEqual(["run"]);
        expect(world.provider.exchanges).toBe(1);
        expect(world.provider.rejected).toBe(0);
        expect(world.row.signedOut).toBe(0);
        expect(world.row.status).toBe("connected");
        expect(world.row.lease).toBe(false);
        await expect(decryptConnectorTokens(world.row.encryptedTokens)).resolves.toStrictEqual({ accessToken: "a1", refreshToken: "r1" });
    });

    it("the run does not exchange, expire or drop the grant when the sweep is mid-exchange (sweep first)", async () => {
        const world = await makeWorld();
        const { arrived, gates, reached, through } = gatedCallers(world);

        const sweep = refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: through("sweep") });

        await arrived.sweep.promise;

        // The run takes the token it holds, which still lives, instead of sending the refresh token a second time.
        await expect(obtainAccessToken(world.ctx, world.record, through("run"))).resolves.toStrictEqual({
            accessToken: "a0",
            encryptedTokens: expect.any(String),
            stale: true,
        });
        gates.sweep.resolve();
        await expect(sweep).resolves.toBe("refreshed");
        expect(reached).toStrictEqual(["sweep"]);
        expect(world.provider.exchanges).toBe(1);
        expect(world.provider.rejected).toBe(0);
        expect(world.row.signedOut).toBe(0);
        expect(world.row.status).toBe("connected");
        await expect(decryptConnectorTokens(world.row.encryptedTokens)).resolves.toStrictEqual({ accessToken: "a1", refreshToken: "r1" });
    });

    it("a run whose token the server refused waits for the sweep's pair and uses it", async () => {
        const world = await makeWorld();
        const { arrived, gates, through } = gatedCallers(world);

        const sweep = refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: through("sweep") });

        await arrived.sweep.promise;

        // The forced refresh cannot fall back to the refused token; its pause is where the sweep finishes.
        const run = await obtainAccessToken(world.ctx, world.record, world.fetchImpl, {
            force: true,
            sleep: async () => {
                gates.sweep.resolve();
                await sweep;
            },
        });

        expect(run).toStrictEqual({ accessToken: "a1", encryptedTokens: expect.any(String) });
        expect(world.provider.exchanges).toBe(1);
        expect(world.row.signedOut).toBe(0);
    });

    it("never sends the refresh token when the lease cannot be claimed, and keeps a token that still lives", async () => {
        const world = await makeWorld();
        const failing = {
            ...world.ctx,
            runMutation: async (reference: { __lunoraRef: string }, args: unknown) => {
                if (procedureName(reference) === "claimRefreshLease") {
                    throw new Error("storage unavailable");
                }

                return await (world.ctx.runMutation as (reference: unknown, args: unknown) => Promise<unknown>)(reference, args);
            },
        } as unknown as World["ctx"];

        await expect(obtainAccessToken(failing, world.record, world.fetchImpl)).resolves.toStrictEqual({
            accessToken: "a0",
            encryptedTokens: expect.any(String),
            stale: true,
        });
        // A token the server just refused cannot be kept: that run reports a transient error, never throws.
        await expect(obtainAccessToken(failing, world.record, world.fetchImpl, { force: true })).resolves.toStrictEqual({
            error: "The refresh of this connection could not be started",
            expired: false,
        });
        expect(world.provider.exchanges).toBe(0);
        expect(world.provider.rejected).toBe(0);
    });

    it("reports a transient error, not a rejection, when waiting for the holder cannot read the grant", async () => {
        const world = await makeWorld();
        const failing = {
            ...world.ctx,
            runQuery: async () => {
                throw new Error("storage unavailable");
            },
        } as unknown as World["ctx"];

        world.row.lease = true;

        await expect(obtainAccessToken(failing, world.record, world.fetchImpl, { force: true, sleep: async () => {} })).resolves.toStrictEqual({
            error: "The connection could not be read",
            expired: false,
        });
        expect(world.provider.exchanges).toBe(0);
    });

    it("gives up with a transient error when the holder never finishes", async () => {
        const world = await makeWorld();

        world.row.lease = true;

        await expect(obtainAccessToken(world.ctx, world.record, world.fetchImpl, { force: true, sleep: async () => {} })).resolves.toStrictEqual({
            error: "Another refresh of this connection is still running",
            expired: false,
        });
        expect(world.provider.exchanges).toBe(0);
    });
});

describe("the background refresh of one grant", () => {
    it("renews a grant inside the window and stores the new pair", async () => {
        const world = await makeWorld(20 * MINUTE);

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl })).resolves.toBe("refreshed");
        expect(world.provider.exchanges).toBe(1);
        await expect(decryptConnectorTokens(world.row.encryptedTokens)).resolves.toStrictEqual({ accessToken: "a1", refreshToken: "r1" });
    });

    it("does nothing for a grant a run renewed since it was picked up", async () => {
        const world = await makeWorld(2 * 60 * MINUTE);

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl })).resolves.toBe("skipped");
        expect(world.provider.exchanges).toBe(0);
    });

    it("marks the grant expired once when the provider refuses the refresh token", async () => {
        const world = await makeWorld();

        world.provider.validRefresh = "rotated-elsewhere";

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl })).resolves.toBe("signed_out");
        expect(world.row.signedOut).toBe(1);
        expect(world.row.status).toBe("expired");

        // The next pass finds it expired and does not mark or tell again.
        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl })).resolves.toBe("skipped");
        expect(world.row.signedOut).toBe(1);
    });

    it("does not sign anyone out for credentials this deploy cannot read", async () => {
        const world = await makeWorld();

        world.row.encryptedTokens = "c1:not-base64-ciphertext";

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl })).resolves.toBe("transient");
        expect(world.row.signedOut).toBe(0);
        expect(world.row.status).toBe("connected");
        expect(world.provider.exchanges).toBe(0);
    });

    it("changes nothing on a transient failure", async () => {
        const world = await makeWorld();
        const before = world.row.encryptedTokens;

        world.provider.transient = true;

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl })).resolves.toBe("transient");
        expect(world.row.encryptedTokens).toBe(before);
        expect(world.row.status).toBe("connected");
        expect(world.row.signedOut).toBe(0);
        expect(world.row.lease).toBe(false);
    });
});

describe("recording that a run used a grant", () => {
    it("stamps once an hour, from the run's paths only", async () => {
        const world = await makeWorld(2 * 60 * MINUTE);

        await obtainAccessToken(world.ctx, world.record, world.fetchImpl, { touch: true });
        await obtainAccessToken(world.ctx, { ...world.record, lastUsedAt: Date.now() - MINUTE }, world.fetchImpl, { touch: true });
        await obtainAccessToken(world.ctx, { ...world.record, lastUsedAt: Date.now() - LAST_USED_WRITE_INTERVAL_MS - MINUTE }, world.fetchImpl, {
            touch: true,
        });
        await obtainAccessToken(world.ctx, world.record, world.fetchImpl);

        expect(world.row.touched).toBe(2);
    });

    it("never stamps for the background refresh", async () => {
        const world = await makeWorld(20 * MINUTE);

        await refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl });

        expect(world.row.touched).toBe(0);
    });
});

describe("the queued job", () => {
    it("refreshes the grants it was handed when the flag is on", async () => {
        const world = await makeWorld(20 * MINUTE);
        const counts = await runRefreshJob(
            world.ctx,
            { grants: [world.ref], pickedAt: 1, userId: "alice" },
            { fetchImpl: world.fetchImpl, flagEnabled: async () => true },
        );

        expect(counts).toStrictEqual({ refreshed: 1, signedOut: 0, skipped: 0, transient: 0 });
        expect(world.provider.exchanges).toBe(1);
    });

    it("defers the grants and spends no refresh token when the flag is off", async () => {
        const world = await makeWorld(20 * MINUTE);
        const counts = await runRefreshJob(
            world.ctx,
            { grants: [world.ref], pickedAt: 1, userId: "alice" },
            { fetchImpl: world.fetchImpl, flagEnabled: async () => false },
        );

        expect(counts).toStrictEqual({ refreshed: 0, signedOut: 0, skipped: 1, transient: 0 });
        expect(world.provider.exchanges).toBe(0);
        expect(world.ctx.runMutation).toHaveBeenCalledTimes(1);
        expect(procedureName((vi.mocked(world.ctx.runMutation).mock.calls[0] as unknown as [{ __lunoraRef: string }])[0])).toBe("deferGrants");
    });
});

// ---------------------------------------------------------------------------
// The storage side, against the in-memory harness
// ---------------------------------------------------------------------------

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    enqueueJob.mockClear();
});

afterEach(() => {
    harness.close();
});

const mutate = async (reference: unknown, args: unknown): Promise<any> => await harness.run(async (context: any) => await context.runMutation(reference, args));

const rowOf = async (table: "mcpServerGrants" | "userConnectors", id: string): Promise<any> =>
    await harness.run(async (context: any) => await context.db.get(table, id));

const fieldOf = async (table: "mcpServerGrants" | "userConnectors", id: string, field: string): Promise<any> => {
    const row = await rowOf(table, id);

    return row?.[field];
};

const insertServerGrant = async (overrides: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (context: any) =>
            await context.db.insert("mcpServerGrants", {
                connectedAt: Date.now() - DAY,
                encryptedTokens: "c1:first",
                hasRefreshToken: true,
                oauthClient,
                scopes: [],
                serverName: `server-${Math.random().toString(36).slice(2)}`,
                serverUrl: "https://mcp.example.com/mcp",
                status: "connected",
                tokenExpiresAt: Date.now() + 10 * MINUTE,
                userId: "alice",
                ...overrides,
            }),
    );

const insertConnectorGrant = async (overrides: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (context: any) =>
            await context.db.insert("userConnectors", {
                connectedAt: Date.now() - DAY,
                connectorDefinitionId: "definition-notion",
                encryptedTokens: "c1:first",
                hasRefreshToken: true,
                oauthClient,
                scopes: [],
                status: "connected",
                tokenExpiresAt: Date.now() + 10 * MINUTE,
                userId: "alice",
                ...overrides,
            }),
    );

describe("sweepConnectorRefresh", () => {
    it("stamps and queues the grants that are due, in both tables, and nothing else", async () => {
        const dueConnector = await insertConnectorGrant();
        const dueServer = await insertServerGrant();
        const fresh = await insertServerGrant({ tokenExpiresAt: Date.now() + 3 * 60 * MINUTE });
        const noRefreshToken = await insertServerGrant({ hasRefreshToken: false });
        const unused = await insertServerGrant({ connectedAt: Date.now() - RECENT_USE_WINDOW_MS - DAY });
        const justTried = await insertServerGrant({ refreshAttemptedAt: Date.now() - MINUTE });
        const expired = await insertServerGrant({ status: "expired" });

        await mutate(sweepConnectorRefresh, {});

        expect(enqueueJob).toHaveBeenCalledTimes(1);

        const [, args] = enqueueJob.mock.calls[0] as unknown as [unknown, { grants: { id: string; table: string }[]; userId: string }];

        expect(args.userId).toBe("alice");
        expect(args.grants.map((grant) => grant.id).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(
            [dueConnector, dueServer].toSorted((a, b) => a.localeCompare(b)),
        );
        expect(await fieldOf("userConnectors", dueConnector, "refreshAttemptedAt")).toBeGreaterThan(0);
        expect(await fieldOf("mcpServerGrants", dueServer, "refreshAttemptedAt")).toBeGreaterThan(0);

        for (const id of [fresh, noRefreshToken, unused, expired]) {
            expect(await fieldOf("mcpServerGrants", id, "refreshAttemptedAt")).toBeUndefined();
        }

        expect(await fieldOf("mcpServerGrants", justTried, "refreshAttemptedAt")).toBeLessThan(Date.now() - 30 * 1000);
    });

    it("does not queue the same grants again on the next pass", async () => {
        await insertServerGrant();

        await mutate(sweepConnectorRefresh, {});
        await mutate(sweepConnectorRefresh, {});

        expect(enqueueJob).toHaveBeenCalledTimes(1);
    });

    it("queues nothing when nothing is due", async () => {
        await insertServerGrant({ tokenExpiresAt: Date.now() + 3 * 60 * MINUTE });

        await mutate(sweepConnectorRefresh, {});

        expect(enqueueJob).not.toHaveBeenCalled();
    });

    it("takes at most the batch cap in one pass, soonest expiry first, and the rest on the next", async () => {
        const ids: string[] = [];

        for (let index = 0; index < REFRESH_BATCH + 5; index += 1) {
            ids.push(await insertServerGrant({ tokenExpiresAt: Date.now() + (index + 1) * 1000 }));
        }

        await mutate(sweepConnectorRefresh, {});

        const [, first] = enqueueJob.mock.calls[0] as unknown as [unknown, { grants: { id: string }[] }];

        expect(first.grants).toHaveLength(REFRESH_BATCH);
        expect(first.grants.map((grant) => grant.id)).toStrictEqual(ids.slice(0, REFRESH_BATCH));

        await mutate(sweepConnectorRefresh, {});

        const [, second] = enqueueJob.mock.calls[1] as unknown as [unknown, { grants: { id: string }[] }];

        expect(second.grants.map((grant) => grant.id)).toStrictEqual(ids.slice(REFRESH_BATCH));
    });
});

describe("deferGrants", () => {
    it("holds back the grants the sweep picked, and leaves alone one signed in again or no longer waiting on the sweep", async () => {
        const pickedAt = Date.now() - 1000;
        const picked = await insertServerGrant({ refreshAttemptedAt: pickedAt });
        const expired = await insertServerGrant({ refreshAttemptedAt: pickedAt, status: "expired" });
        const signedInAgain = await insertServerGrant();
        const grants = [picked, expired, signedInAgain].map((id) => {
            return { id, table: "mcpServerGrants" };
        });

        await mutate(deferGrants, { grants, pickedAt });
        await mutate(sweepConnectorRefresh, {});

        expect(enqueueJob).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ grants: expect.arrayContaining([expect.objectContaining({ id: picked })]) }),
            expect.anything(),
        );
        expect(await fieldOf("mcpServerGrants", picked, "refreshAttemptedAt")).toBeGreaterThanOrEqual(deferredAttemptAt(Date.now() - 5000));
        expect(await fieldOf("mcpServerGrants", expired, "refreshAttemptedAt")).toBe(pickedAt);
        expect(await fieldOf("mcpServerGrants", signedInAgain, "refreshAttemptedAt")).toBeGreaterThan(pickedAt);
    });
});

describe("markGrantSignedOut", () => {
    const notices = async (): Promise<any[]> =>
        await harness.run(async (context: any) => {
            const found = await context.db.notifications.findMany({ where: { type: "connector_sign_in", userId: "alice" } });

            return found.page;
        });

    it("marks a server grant expired and tells the person once", async () => {
        const id = await insertServerGrant({ serverName: "Linear" });
        const grant = { id, table: "mcpServerGrants" };

        await expect(mutate(markGrantSignedOut, { expectedEncryptedTokens: "c1:first", grant })).resolves.toBe(true);

        const row = await rowOf("mcpServerGrants", id);

        expect(row.status).toBe("expired");
        expect(row.lastError).toBe("The provider revoked this connection; reconnect it");

        const sent = await notices();

        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ link: "/dashboard/settings/chat/mcp", title: "Linear", type: "connector_sign_in" });

        // A second attempt on the same connection adds no second notice.
        await expect(mutate(markGrantSignedOut, { expectedEncryptedTokens: "c1:first", grant })).resolves.toBe(true);
        expect(await notices()).toHaveLength(1);
    });

    it("still tells the person when a run marked the grant expired first", async () => {
        const id = await insertServerGrant({ serverName: "Notion", status: "expired" });

        await expect(mutate(markGrantSignedOut, { expectedEncryptedTokens: "c1:first", grant: { id, table: "mcpServerGrants" } })).resolves.toBe(true);

        expect(await notices()).toHaveLength(1);
    });

    it("says nothing about a grant the person disconnected", async () => {
        const id = await insertServerGrant({ status: "disconnected" });

        await expect(mutate(markGrantSignedOut, { expectedEncryptedTokens: "c1:first", grant: { id, table: "mcpServerGrants" } })).resolves.toBe(false);

        expect(await notices()).toHaveLength(0);
    });

    it("tells the person about a connector grant, linking to the connectors settings", async () => {
        const id = await insertConnectorGrant();

        await expect(mutate(markGrantSignedOut, { expectedEncryptedTokens: "c1:first", grant: { id, table: "userConnectors" } })).resolves.toBe(true);

        expect(await fieldOf("userConnectors", id, "status")).toBe("expired");
        const [notice] = await notices();

        expect(notice).toMatchObject({ link: "/dashboard/settings/connectors", type: "connector_sign_in" });
    });

    it("leaves a grant alone once its stored pair has changed", async () => {
        const id = await insertServerGrant({ encryptedTokens: "c1:renewed" });

        await expect(mutate(markGrantSignedOut, { expectedEncryptedTokens: "c1:first", grant: { id, table: "mcpServerGrants" } })).resolves.toBe(false);

        expect(await fieldOf("mcpServerGrants", id, "status")).toBe("connected");
        expect(await notices()).toHaveLength(0);
    });
});

describe("the refresh lease", () => {
    const grantRef = (id: string) => {
        return { id, table: "mcpServerGrants" };
    };

    it("goes to one caller at a time, and to nobody once the stored pair has changed", async () => {
        const id = await insertServerGrant();

        await expect(mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(id) })).resolves.toStrictEqual({
            claimed: true,
            current: "c1:first",
            leaseUntil: expect.any(Number),
            server: { clientId: "cid", issuer: oauthClient.issuer, serverName: expect.any(String), userId: expect.any(String) },
        });
        await expect(mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(id) })).resolves.toStrictEqual({
            claimed: false,
            current: "c1:first",
        });

        // The holder stores the new pair: the lease ends, and a caller still holding the old pair is told what is stored now.
        await mutate(storeRefreshedTokens, {
            encryptedTokens: "c1:second",
            expectedEncryptedTokens: "c1:first",
            grant: grantRef(id),
            hasRefreshToken: true,
        });
        expect(await fieldOf("mcpServerGrants", id, "refreshLeaseUntil")).toBeUndefined();
        await expect(mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(id) })).resolves.toStrictEqual({
            claimed: false,
            current: "c1:second",
        });
    });

    it("tells a late save that the person has signed in to the server again, and not when they only signed out or point elsewhere", async () => {
        const id = await insertServerGrant({ serverName: "Linear" });
        const { server } = await mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(id) });
        const late = { encryptedTokens: "c1:second", expectedEncryptedTokens: "c1:first", grant: grantRef(id), hasRefreshToken: true, server };
        const dropped = { grant: grantRef(id), server };
        const signedInAgain = async () => await harness.run(async (context: any) => await context.runQuery(grantIsSignedInAgain, dropped));
        const remove = async (row: string) => await harness.run(async (context: any) => await context.db.delete("mcpServerGrants", row));

        await remove(id);
        await expect(mutate(storeRefreshedTokens, late)).resolves.toStrictEqual({ applied: false, current: null });

        const elsewhere = await insertServerGrant({ oauthClient: { ...oauthClient, issuer: "https://other.example.com" }, serverName: "Linear" });

        await expect(signedInAgain()).resolves.toBe(false);
        await remove(elsewhere);
        await insertServerGrant({ encryptedTokens: "c1:new-sign-in", serverName: "Linear" });
        await expect(signedInAgain()).resolves.toBe(true);
        await expect(mutate(storeRefreshedTokens, late)).resolves.toStrictEqual({ applied: false, current: null, superseded: true });
    });

    it("revokes a dropped pair on a later try, and not once the person has signed in again", async () => {
        const asked: string[] = [];
        const answers = [503, 200];
        const fetchImpl = async (url: string) => {
            asked.push(url);

            return new Response(null, { status: answers.shift() });
        };
        const client = { ...oauthClient, revocationEndpoint: "https://mcp.example.com/revoke" };
        const pair = {
            encryptedTokens: await encryptConnectorTokens({ accessToken: "a", refreshToken: "r" }),
            grant: grantRef("gone") as never,
            oauthClient: client,
        };
        const answering = (signedIn: boolean) => ({ runQuery: async () => signedIn }) as never;

        enqueueJob.mockClear();
        await revokeDropped(answering(false), pair, 0, fetchImpl);
        expect(enqueueJob).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...pair, attempt: 1 }, { delayMs: 2000 });
        await revokeDropped(answering(false), pair, 1, fetchImpl);
        expect(enqueueJob).toHaveBeenCalledTimes(1);
        await revokeDropped(answering(true), pair, 1, fetchImpl);
        expect(asked).toHaveLength(2);

        // A try that cannot be queued is let out, so that the queue delivers this job again.
        enqueueJob.mockRejectedValueOnce(new Error("the queue is down"));
        answers.push(503);
        await expect(revokeDropped(answering(false), pair, 0, fetchImpl)).rejects.toThrow("the queue is down");
    });

    it("lapses by itself when its holder died, and is given back when the exchange failed", async () => {
        const lapsed = await insertServerGrant({ refreshLeaseUntil: Date.now() - 1000 });
        const failed = await insertServerGrant();

        await expect(mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(lapsed) })).resolves.toMatchObject({ claimed: true });

        const { leaseUntil } = await mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(failed) });

        await mutate(releaseRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(failed), leaseUntil });
        await expect(mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(failed) })).resolves.toMatchObject({ claimed: true });
    });

    it("is given back only by its owner, on the pair it was claimed for", async () => {
        const id = await insertServerGrant();
        const a = await mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(id) });

        // A's exchange is still pending when a sign-in replaces the pair (which ends A's lease) and B claims the new pair.
        await mutate(saveMcpServerGrant, {
            encryptedTokens: "c1:signed-in-again",
            hasRefreshToken: true,
            oauthClient,
            scopes: [],
            serverName: await fieldOf("mcpServerGrants", id, "serverName"),
            serverUrl: "https://mcp.example.com/mcp",
            userId: "alice",
        });
        const b = await mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:signed-in-again", grant: grantRef(id) });

        expect(b.claimed).toBe(true);

        // A fails and cleans up: B's lease stays, so no third caller can claim the pair B is exchanging.
        await mutate(releaseRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef(id), leaseUntil: a.leaseUntil });
        expect(await fieldOf("mcpServerGrants", id, "refreshLeaseUntil")).toBe(b.leaseUntil);
        await expect(mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:signed-in-again", grant: grantRef(id) })).resolves.toMatchObject({
            claimed: false,
        });

        // Nor does a lease of the right pair but another claim's end release it.
        await mutate(releaseRefreshLease, { expectedEncryptedTokens: "c1:signed-in-again", grant: grantRef(id), leaseUntil: (a.leaseUntil as number) - 1 });
        expect(await fieldOf("mcpServerGrants", id, "refreshLeaseUntil")).toBe(b.leaseUntil);
    });

    it("is not claimed for a grant that is gone", async () => {
        await expect(mutate(claimRefreshLease, { expectedEncryptedTokens: "c1:first", grant: grantRef("missing") })).resolves.toStrictEqual({
            claimed: false,
            current: null,
        });
    });
});

describe("markConnectorStatus with the ciphertext that failed", () => {
    it("marks the grant only while it still holds that ciphertext", async () => {
        const renewed = await insertServerGrant({ encryptedTokens: "c1:renewed" });
        const same = await insertServerGrant();

        await mutate(markConnectorStatus, { expectedEncryptedTokens: "c1:first", grant: { id: renewed, table: "mcpServerGrants" }, status: "expired" });
        await mutate(markConnectorStatus, { expectedEncryptedTokens: "c1:first", grant: { id: same, table: "mcpServerGrants" }, status: "expired" });

        expect(await fieldOf("mcpServerGrants", renewed, "status")).toBe("connected");
        expect(await fieldOf("mcpServerGrants", same, "status")).toBe("expired");
    });
});

describe("the refusal handler of a grant's oauth hooks", () => {
    // The hooks run in an action, which reaches storage only through these two procedures.
    const procedures: Record<string, unknown> = {
        claimRefreshLease,
        getCurrentEncryptedTokens,
        getGrantForRefresh,
        markConnectorStatus,
        markGrantSignedOut,
        releaseRefreshLease,
        storeRefreshedTokens,
    };
    const ctx = {
        runMutation: async (reference: { __lunoraRef: string }, args: unknown) => await mutate(procedures[procedureName(reference)], args),
        runQuery: async (reference: { __lunoraRef: string }, args: unknown) =>
            await harness.run(async (context: any) => await context.runQuery(procedures[procedureName(reference)], args)),
    } as unknown as Parameters<typeof oauthHooksFor>[0];
    const hooksFor = (id: string) =>
        oauthHooksFor(ctx, { encryptedTokens: "c1:first", oauthClient, ref: { id, table: "mcpServerGrants" } as never }, "Sign in to Linear again");

    it("tells the person when a run learns first that the provider revoked the grant", async () => {
        const first = await encryptConnectorTokens({ accessToken: "a0", refreshToken: "r0" });
        const id = await insertServerGrant({ encryptedTokens: first, serverName: "Linear" });
        const refused = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
        const hooks = oauthHooksFor(
            ctx,
            { encryptedTokens: first, oauthClient, ref: { id, table: "mcpServerGrants" } as never },
            "Sign in to Linear again",
            refused,
        );

        await expect(hooks.refresh()).resolves.toBeNull();

        expect(await fieldOf("mcpServerGrants", id, "status")).toBe("expired");

        const sent = await harness.run(async (context: any) => {
            const found = await context.db.notifications.findMany({ where: { type: "connector_sign_in", userId: "alice" } });

            return found.page;
        });

        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ link: "/dashboard/settings/chat/mcp", title: "Linear" });
        // The queued job that was already on its way finds the grant expired and the person already told.
        await expect(refreshGrantInBackground(ctx as never, { id, table: "mcpServerGrants" } as never, { fetchImpl: refused })).resolves.toBe("skipped");
    });

    it("marks the grant expired when it still holds the pair that was refused", async () => {
        const id = await insertServerGrant({ serverName: "Linear" });

        await hooksFor(id).markExpired();

        expect(await fieldOf("mcpServerGrants", id, "status")).toBe("expired");
    });

    it("leaves a grant alone that the person signed in to again before the write", async () => {
        const id = await insertServerGrant({ serverName: "Linear" });
        const hooks = hooksFor(id);

        await mutate(saveMcpServerGrant, {
            encryptedTokens: "c1:signed-in-again",
            hasRefreshToken: true,
            oauthClient,
            scopes: [],
            serverName: "Linear",
            serverUrl: "https://mcp.example.com/mcp",
            userId: "alice",
        });
        await hooks.markExpired();

        expect(await fieldOf("mcpServerGrants", id, "status")).toBe("connected");
        expect(await fieldOf("mcpServerGrants", id, "encryptedTokens")).toBe("c1:signed-in-again");
    });
});

describe("a provider that does not answer invalid_grant for a dead sign-in", () => {
    const START = 1_800_000_000_000;
    const procedures: Record<string, unknown> = {
        claimRefreshLease,
        getCurrentEncryptedTokens,
        getGrantForRefresh,
        markGrantSignedOut,
        releaseRefreshLease,
        storeRefreshedTokens,
    };
    const ctx = {
        runMutation: async (reference: { __lunoraRef: string }, args: unknown) => await mutate(procedures[procedureName(reference)], args),
        runQuery: async (reference: { __lunoraRef: string }, args: unknown) =>
            await harness.run(async (context: any) => await context.runQuery(procedures[procedureName(reference)], args)),
    } as unknown as Parameters<typeof refreshGrantInBackground>[0];

    beforeEach(() => {
        vi.useFakeTimers({ now: START, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const deadGrant = async (over: Record<string, unknown> = {}): Promise<string> =>
        await insertServerGrant({
            encryptedTokens: await encryptConnectorTokens({ accessToken: "a0", refreshToken: "r0" }),
            serverName: "Linear",
            tokenExpiresAt: START - DAY,
            ...over,
        });
    const refresh = async (id: string, answer: () => Response): Promise<string> =>
        await refreshGrantInBackground(ctx, { id, table: "mcpServerGrants" } as never, { fetchImpl: async () => answer() });

    it.each([
        ["AWS's expired session", () => Response.json({ error: "TOKEN_EXPIRED", message: "The refresh token has expired." }, { status: 401 })],
        ["AWS's changed password", () => Response.json({ error: "USER_CREDENTIALS_CHANGED" }, { status: 403 })],
        ["GitHub's code in a 200", () => Response.json({ error: "bad_refresh_token" })],
        ["Slack's code in a 200", () => Response.json({ error: "token_revoked", ok: false })],
    ])("signs the person out at once for %s", async (_case, answer) => {
        const id = await deadGrant();

        await expect(refresh(id, answer)).resolves.toBe("signed_out");
        expect(await fieldOf("mcpServerGrants", id, "status")).toBe("expired");
    });

    const refusedFor = async (id: string, hours: number[], answer: () => Response): Promise<string[]> => {
        const results: string[] = [];

        for (const hour of hours) {
            vi.setSystemTime(START + hour * 60 * MINUTE);
            results.push(await refresh(id, answer));
        }

        return results;
    };

    it("gives a refusal with no known name a day, then signs the person out", async () => {
        const id = await deadGrant();
        const unnamed = () => new Response("<h1>Unauthorized</h1>", { status: 401 });

        expect(new Set(await refusedFor(id, [0, 6, 12, 18, 23], unnamed))).toStrictEqual(new Set(["transient"]));
        await expect(refusedFor(id, [24], unnamed)).resolves.toStrictEqual(["signed_out"]);
        expect(await fieldOf("mcpServerGrants", id, "status")).toBe("expired");
    });

    it("needs several refusals, not two that lie a day apart", async () => {
        const id = await deadGrant();

        await expect(refusedFor(id, [0, 30], () => new Response("no", { status: 401 }))).resolves.toStrictEqual(["transient", "transient"]);
    });

    it("starts counting again once a refresh works", async () => {
        const id = await deadGrant();
        const no = () => new Response("no", { status: 400 });

        await refusedFor(id, [0, 1, 2, 3], no);
        await expect(refusedFor(id, [4], () => Response.json({ access_token: "a1", expires_in: 60, refresh_token: "r1" }))).resolves.toStrictEqual([
            "refreshed",
        ]);
        expect(await fieldOf("mcpServerGrants", id, "refreshRefusals")).toBeUndefined();
        await expect(refusedFor(id, [30], no)).resolves.toStrictEqual(["transient"]);
    });

    it.each([
        ["a server error", () => new Response("down", { status: 503 })],
        ["a rate limit", () => Response.json({ error: "slow_down" }, { status: 429 })],
        ["an outage named in a 200", () => Response.json({ error: "internal_error", ok: false })],
        ["a page instead of an answer", () => new Response("<html>", { status: 200 })],
    ])("never takes %s for a refusal", async (_case, answer) => {
        const id = await deadGrant();

        expect(new Set(await refusedFor(id, [0, 10, 20, 30, 40, 50, 60], answer))).toStrictEqual(new Set(["transient"]));
        expect(await fieldOf("mcpServerGrants", id, "status")).toBe("connected");
    });

    it("does not ask the person to mend the operator's own client", async () => {
        const id = await deadGrant({ oauthClient: { ...oauthClient, clientEnvPrefix: "NOTION_CONNECTOR", clientSource: "env" } });
        const results = await refusedFor(id, [0, 10, 20, 30, 40, 50], () => Response.json({ error: "invalid_client" }, { status: 401 }));

        expect(new Set(results)).toStrictEqual(new Set(["transient"]));
    });
});

describe("a refusal after a forced refresh", () => {
    it("is about the pair that produced the token, even when a sign-in lands before the row is read again", async () => {
        const first = await encryptConnectorTokens({ accessToken: "a0", refreshToken: "r0" });
        const id = await insertServerGrant({ encryptedTokens: first, serverName: "Linear" });
        let signedIn = false;
        let reads = 0;

        const signIn = async () => {
            if (signedIn) {
                return;
            }

            signedIn = true;
            await mutate(saveMcpServerGrant, {
                encryptedTokens: "c1:signed-in-again",
                hasRefreshToken: true,
                oauthClient,
                scopes: [],
                serverName: "Linear",
                serverUrl: "https://mcp.example.com/mcp",
                userId: "alice",
            });
        };
        const procedures: Record<string, unknown> = {
            claimRefreshLease,
            getCurrentEncryptedTokens,
            markConnectorStatus,
            releaseRefreshLease,
            storeRefreshedTokens,
        };
        // The sign-in lands at the second read of the row: where a read after the refresh would have taken it for the refreshed pair.
        const ctx = {
            runMutation: async (reference: { __lunoraRef: string }, args: unknown) => await mutate(procedures[procedureName(reference)], args),
            runQuery: async (reference: { __lunoraRef: string }, args: unknown) => {
                reads += 1;

                if (reads === 2) {
                    await signIn();
                }

                return await harness.run(async (context: any) => await context.runQuery(procedures[procedureName(reference)], args));
            },
        } as unknown as Parameters<typeof oauthHooksFor>[0];
        const provider = async () => Response.json({ access_token: "a1", expires_in: 3600, refresh_token: "r1", token_type: "Bearer" });
        const hooks = oauthHooksFor(
            ctx,
            { encryptedTokens: first, oauthClient, ref: { id, table: "mcpServerGrants" } as never },
            "Sign in to Linear again",
            provider,
        );

        await expect(hooks.refresh()).resolves.toBe("a1");
        await signIn();
        await hooks.markExpired();

        expect(await fieldOf("mcpServerGrants", id, "status")).toBe("connected");
        expect(await fieldOf("mcpServerGrants", id, "encryptedTokens")).toBe("c1:signed-in-again");
    });
});

describe("a new sign-in", () => {
    it("starts the background refresh's bookkeeping over", async () => {
        const id = await insertServerGrant({ refreshAttemptedAt: Date.now(), refreshLeaseUntil: Date.now() + MINUTE, serverName: "Linear" });

        await mutate(saveMcpServerGrant, {
            encryptedTokens: "c1:signed-in-again",
            hasRefreshToken: true,
            oauthClient,
            scopes: [],
            serverName: "Linear",
            serverUrl: "https://mcp.example.com/mcp",
            userId: "alice",
        });

        expect(await fieldOf("mcpServerGrants", id, "encryptedTokens")).toBe("c1:signed-in-again");
        expect(await fieldOf("mcpServerGrants", id, "refreshAttemptedAt")).toBeUndefined();
        expect(await fieldOf("mcpServerGrants", id, "refreshLeaseUntil")).toBeUndefined();
    });
});

describe("touchGrantUsed", () => {
    it("stamps a grant with no stamp and one older than an hour, and leaves a recent one", async () => {
        const never = await insertServerGrant();
        const old = await insertServerGrant({ lastUsedAt: Date.now() - LAST_USED_WRITE_INTERVAL_MS - MINUTE });
        const recentAt = Date.now() - MINUTE;
        const recent = await insertServerGrant({ lastUsedAt: recentAt });

        for (const id of [never, old, recent]) {
            await mutate(touchGrantUsed, { grant: { id, table: "mcpServerGrants" } });
        }

        expect(await fieldOf("mcpServerGrants", never, "lastUsedAt")).toBeGreaterThan(Date.now() - 10 * 1000);
        expect(await fieldOf("mcpServerGrants", old, "lastUsedAt")).toBeGreaterThan(Date.now() - 10 * 1000);
        expect(await fieldOf("mcpServerGrants", recent, "lastUsedAt")).toBe(recentAt);
    });
});
