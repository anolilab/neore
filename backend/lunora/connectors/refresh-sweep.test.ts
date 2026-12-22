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
const { obtainAccessToken } = await import("./lib/grant-runtime");
const { deferredAttemptAt, isDueForBackgroundRefresh } = await import("./lib/refresh-timing");
const { decryptConnectorTokens, encryptConnectorTokens } = await import("./lib/token-crypto");
const { deferGrants, markGrantSignedOut, refreshGrantInBackground, runRefreshJob, sweepConnectorRefresh } = await import("./refresh-sweep");
const { touchGrantUsed } = await import("./store");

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

const macrotask = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
    });
};

interface World {
    ctx: Parameters<typeof obtainAccessToken>[0];
    fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
    gate: { release: () => void; wait: Promise<void> };
    holdStore: { on: boolean };
    provider: { exchanges: number; rejected: number; transient: boolean; validRefresh: string };
    record: Parameters<typeof obtainAccessToken>[1];
    ref: { id: Id<"userConnectors">; table: "userConnectors" };
    row: { encryptedTokens: string; signedOut: number; status: string; tokenExpiresAt: number; touched: number };
}

const procedureName = (reference: { __lunoraRef: string }): string => reference.__lunoraRef.slice(reference.__lunoraRef.indexOf(":") + 1);

const makeWorld = async (expiresInMs = 4 * MINUTE): Promise<World> => {
    const ref = { id: "c1" as Id<"userConnectors">, table: "userConnectors" as const };
    const row = {
        encryptedTokens: await encryptConnectorTokens({ accessToken: "a0", refreshToken: "r0" }),
        signedOut: 0,
        status: "connected",
        tokenExpiresAt: Date.now() + expiresInMs,
        touched: 0,
    };
    const provider = { exchanges: 0, rejected: 0, transient: false, validRefresh: "r0" };
    const { promise: wait, resolve: release } = Promise.withResolvers<void>();
    const gate = { release, wait };
    const holdStore = { on: false };

    // The loser's refusal arrives after the winner's own chain of calls has run, as it does when the winner answered first.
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
        await macrotask();
        await macrotask();

        return Response.json({ error: "invalid_grant" }, { status: 400 });
    };

    const ctx = {
        runMutation: vi.fn(async (reference: { __lunoraRef: string }, args: Record<string, any>) => {
            const name = procedureName(reference);

            if (name === "storeRefreshedTokens") {
                if (holdStore.on) {
                    await gate.wait;
                }

                if (args["expectedEncryptedTokens"] !== row.encryptedTokens) {
                    return { applied: false, current: row.encryptedTokens };
                }

                row.encryptedTokens = args["encryptedTokens"];
                row.tokenExpiresAt = args["tokenExpiresAt"] ?? row.tokenExpiresAt;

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
        gate,
        holdStore,
        provider,
        record: { encryptedTokens: row.encryptedTokens, oauthClient, ref, tokenExpiresAt: row.tokenExpiresAt },
        ref,
        row,
    };
};

const settleNothing = async (): Promise<void> => {};

describe("a run and the sweep refreshing one grant at once", () => {
    it.each(["run", "sweep"] as const)("spends the refresh token once and both end on the winner's pair, the %s exchanging first", async (winner) => {
        const world = await makeWorld();
        const gates = { run: Promise.withResolvers<void>(), sweep: Promise.withResolvers<void>() };
        const exchangedBy: string[] = [];

        // Each caller's request waits at its own gate, so the test chooses who reaches the provider first.
        const through = (caller: "run" | "sweep") => async (url: string, init: RequestInit) => {
            await gates[caller].promise;

            const before = world.provider.exchanges;
            const answer = world.fetchImpl(url, init);

            if (world.provider.exchanges > before) {
                exchangedBy.push(caller);
            }

            return await answer;
        };

        const run = obtainAccessToken(world.ctx, world.record, through("run"));
        const sweep = refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: through("sweep"), settle: settleNothing });

        await macrotask();
        gates[winner].resolve();
        await macrotask();
        await macrotask();
        gates[winner === "run" ? "sweep" : "run"].resolve();

        await expect(run).resolves.toStrictEqual({ accessToken: "a1" });
        await expect(sweep).resolves.toBe("refreshed");
        expect(exchangedBy).toStrictEqual([winner]);
        expect(world.provider.exchanges).toBe(1);
        expect(world.provider.rejected).toBe(1);
        expect(world.row.signedOut).toBe(0);
        expect(world.row.status).toBe("connected");
        await expect(decryptConnectorTokens(world.row.encryptedTokens)).resolves.toStrictEqual({ accessToken: "a1", refreshToken: "r1" });
    });

    it("does not call the grant dead while the winner's write is still in flight", async () => {
        const world = await makeWorld();

        world.holdStore.on = true;

        const run = obtainAccessToken(world.ctx, world.record, world.fetchImpl);
        const sweep = await refreshGrantInBackground(world.ctx, world.ref, {
            fetchImpl: world.fetchImpl,
            // The pause is where the run's write lands.
            settle: async () => {
                world.gate.release();
                await run;
            },
        });

        expect(sweep).toBe("skipped");
        expect(world.row.signedOut).toBe(0);
        expect(world.row.status).toBe("connected");
        await expect(run).resolves.toStrictEqual({ accessToken: "a1" });
    });
});

describe("the background refresh of one grant", () => {
    it("renews a grant inside the window and stores the new pair", async () => {
        const world = await makeWorld(20 * MINUTE);

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl, settle: settleNothing })).resolves.toBe("refreshed");
        expect(world.provider.exchanges).toBe(1);
        await expect(decryptConnectorTokens(world.row.encryptedTokens)).resolves.toStrictEqual({ accessToken: "a1", refreshToken: "r1" });
    });

    it("does nothing for a grant a run renewed since it was picked up", async () => {
        const world = await makeWorld(2 * 60 * MINUTE);

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl, settle: settleNothing })).resolves.toBe("skipped");
        expect(world.provider.exchanges).toBe(0);
    });

    it("marks the grant expired once when the provider refuses the refresh token", async () => {
        const world = await makeWorld();

        world.provider.validRefresh = "rotated-elsewhere";

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl, settle: settleNothing })).resolves.toBe("signed_out");
        expect(world.row.signedOut).toBe(1);
        expect(world.row.status).toBe("expired");

        // The next pass finds it expired and does not mark or tell again.
        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl, settle: settleNothing })).resolves.toBe("skipped");
        expect(world.row.signedOut).toBe(1);
    });

    it("does not sign anyone out for credentials this deploy cannot read", async () => {
        const world = await makeWorld();

        world.row.encryptedTokens = "c1:not-base64-ciphertext";

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl, settle: settleNothing })).resolves.toBe("transient");
        expect(world.row.signedOut).toBe(0);
        expect(world.row.status).toBe("connected");
        expect(world.provider.exchanges).toBe(0);
    });

    it("changes nothing on a transient failure", async () => {
        const world = await makeWorld();
        const before = world.row.encryptedTokens;

        world.provider.transient = true;

        await expect(refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl, settle: settleNothing })).resolves.toBe("transient");
        expect(world.row.encryptedTokens).toBe(before);
        expect(world.row.status).toBe("connected");
        expect(world.row.signedOut).toBe(0);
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

        await refreshGrantInBackground(world.ctx, world.ref, { fetchImpl: world.fetchImpl, settle: settleNothing });

        expect(world.row.touched).toBe(0);
    });
});

describe("the queued job", () => {
    it("refreshes the grants it was handed when the flag is on", async () => {
        const world = await makeWorld(20 * MINUTE);
        const counts = await runRefreshJob(
            world.ctx,
            { grants: [world.ref], userId: "alice" },
            { fetchImpl: world.fetchImpl, flagEnabled: async () => true, settle: settleNothing },
        );

        expect(counts).toStrictEqual({ refreshed: 1, signedOut: 0, skipped: 0, transient: 0 });
        expect(world.provider.exchanges).toBe(1);
    });

    it("defers the grants and spends no refresh token when the flag is off", async () => {
        const world = await makeWorld(20 * MINUTE);
        const counts = await runRefreshJob(world.ctx, { grants: [world.ref], userId: "alice" }, { fetchImpl: world.fetchImpl, flagEnabled: async () => false });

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
    it("keeps a connected grant out of the sweep for hours, and leaves an expired one alone", async () => {
        const connected = await insertServerGrant();
        const expired = await insertServerGrant({ status: "expired" });

        await mutate(deferGrants, {
            grants: [
                { id: connected, table: "mcpServerGrants" },
                { id: expired, table: "mcpServerGrants" },
            ],
        });
        await mutate(sweepConnectorRefresh, {});

        expect(enqueueJob).not.toHaveBeenCalled();
        expect(await fieldOf("mcpServerGrants", connected, "refreshAttemptedAt")).toBeGreaterThanOrEqual(deferredAttemptAt(Date.now() - 5000));
        expect(await fieldOf("mcpServerGrants", expired, "refreshAttemptedAt")).toBeUndefined();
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

        // A second attempt, and a grant put back to connected with the same connection, add no second notice.
        await expect(mutate(markGrantSignedOut, { expectedEncryptedTokens: "c1:first", grant })).resolves.toBe(false);
        await harness.run(async (context: any) => await context.db.patch("mcpServerGrants", id, { status: "connected" }));
        await expect(mutate(markGrantSignedOut, { expectedEncryptedTokens: "c1:first", grant })).resolves.toBe(true);
        expect(await notices()).toHaveLength(1);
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
