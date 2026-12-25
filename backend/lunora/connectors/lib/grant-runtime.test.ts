/**
 * Token refresh for stored connector grants: when it happens, rotation, the
 * compare-and-set against a concurrent refresher, and when a grant is declared
 * expired. Also the encryption round trip the grants rely on.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../../_generated/dataModel";
import type { ConnectorGrant } from "./grant-runtime";
import { needsRefresh, oauthHooksFor, obtainAccessToken, REFRESH_SKEW_MS, removeConnectorGrant, revokePair, withMcpServerGrants } from "./grant-runtime";
import { LATE_RETRY_MS, REFRESH_LEASE_MS, SAVE_RETRY_MS } from "./refresh-timing";
import type { OAuthFetch } from "./mcp-oauth";
import { decryptConnectorSecret, decryptConnectorTokens, encryptConnectorSecret, encryptConnectorTokens } from "./token-crypto";

const { enqueueJob } = vi.hoisted(() => {
    return { enqueueJob: vi.fn(async () => {}) };
});

vi.mock("../../lib/job-queue", () => {
    return { enqueueJob };
});

beforeAll(() => {
    vi.stubEnv("CONNECTOR_ENCRYPTION_KEY", btoa("k".repeat(32)));
});

beforeEach(() => {
    enqueueJob.mockClear();
});

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

const grantFor = async (tokens: { accessToken: string; refreshToken?: string }, tokenExpiresAt?: number): Promise<ConnectorGrant> => {
    return {
        encryptedTokens: await encryptConnectorTokens(tokens),
        hasRefreshToken: Boolean(tokens.refreshToken),
        mcpProtocol: "http",
        mcpUrl: "https://drivemcp.googleapis.com/mcp/v1",
        name: "Google Drive",
        oauthClient: {
            clientId: "cid",
            clientSource: "dcr",
            issuer: "https://accounts.google.com",
            resource: "https://drivemcp.googleapis.com/mcp/v1",
            tokenEndpoint: TOKEN_ENDPOINT,
            tokenEndpointAuthMethod: "none",
        },
        ref: { id: "c1" as Id<"userConnectors">, table: "userConnectors" },
        slug: "google-drive",
        ...(tokenExpiresAt !== undefined && { tokenExpiresAt }),
    };
};

/** A ctx whose store answers the compare-and-set and the re-read the way `connectors/store.ts` does. */
const fakeCtx = (stored: { current: string }) => {
    const writes: Record<string, unknown>[] = [];

    return {
        ctx: {
            runMutation: vi.fn(async (reference: unknown, args: Record<string, unknown>) => {
                const { __lunoraRef: name } = reference as { __lunoraRef: string };

                writes.push(args);

                // The lease: this store has no other caller, so the claim is always granted.
                if (name.endsWith(":claimRefreshLease")) {
                    return { claimed: true, current: stored.current };
                }

                if (name.endsWith(":releaseRefreshLease") || name.endsWith(":markConnectorStatus")) {
                    return null;
                }

                if (args["expectedEncryptedTokens"] !== stored.current) {
                    return { applied: false, current: stored.current };
                }

                stored.current = args["encryptedTokens"] as string;

                return { applied: true, current: stored.current };
            }),
            runQuery: vi.fn(async () => stored.current),
        },
        writes,
    };
};

const tokenFetch =
    (body: unknown, status = 200): OAuthFetch =>
    async () =>
        Response.json(body, { headers: { "content-type": "application/json" }, status });

const BASE64 = /^[\d+/A-Za-z]+={0,2}$/u;

describe("token-crypto", () => {
    it("round-trips a token pair under the dedicated key", async () => {
        // The plaintexts contain "-", which the standard base64 alphabet of the
        // ciphertext cannot: a match can only be a leak, never chance. (A two-letter
        // token like "rt" appeared in random ciphertext about 1 run in 30.)
        const tokens = { accessToken: "plain-access-token", refreshToken: "plain-refresh-token" };
        const ciphertext = await encryptConnectorTokens(tokens);

        expect(ciphertext.startsWith("c1:")).toBe(true);
        expect(ciphertext.slice(3)).toMatch(BASE64);
        expect(ciphertext).not.toContain(tokens.accessToken);
        expect(ciphertext).not.toContain(tokens.refreshToken);
        await expect(decryptConnectorTokens(ciphertext)).resolves.toStrictEqual(tokens);
    });

    it("uses a fresh IV every time", async () => {
        expect(await encryptConnectorSecret("same")).not.toBe(await encryptConnectorSecret("same"));
        await expect(decryptConnectorSecret(await encryptConnectorSecret("same"))).resolves.toBe("same");
    });
});

describe("needsRefresh", () => {
    it("refreshes inside the skew window, never for a non-expiring token", () => {
        expect(needsRefresh(undefined, 0)).toBe(false);
        expect(needsRefresh(REFRESH_SKEW_MS + 1, 0)).toBe(false);
        expect(needsRefresh(REFRESH_SKEW_MS - 1, 0)).toBe(true);
    });
});

describe("obtainAccessToken", () => {
    it("uses the stored token while it is fresh, without calling the provider", async () => {
        const grant = await grantFor({ accessToken: "at", refreshToken: "rt" }, Date.now() + 60 * 60 * 1000);
        const { ctx } = fakeCtx({ current: grant.encryptedTokens });
        const fetch = vi.fn<OAuthFetch>();

        await expect(obtainAccessToken(ctx, grant, fetch)).resolves.toStrictEqual({ accessToken: "at", encryptedTokens: expect.any(String) });
        expect(fetch).not.toHaveBeenCalled();
    });

    it("refreshes a token about to expire and stores the ROTATED pair", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() + 1000);
        const stored = { current: grant.encryptedTokens };
        const { ctx } = fakeCtx(stored);

        await expect(obtainAccessToken(ctx, grant, tokenFetch({ access_token: "new", expires_in: 3600, refresh_token: "rt2" }))).resolves.toStrictEqual({
            accessToken: "new",
            encryptedTokens: expect.any(String),
        });
        await expect(decryptConnectorTokens(stored.current)).resolves.toStrictEqual({ accessToken: "new", refreshToken: "rt2" });
    });

    it("keeps the refresh token when the provider does not rotate", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() - 1);
        const stored = { current: grant.encryptedTokens };

        await obtainAccessToken(fakeCtx(stored).ctx, grant, tokenFetch({ access_token: "new", expires_in: 3600 }));

        await expect(decryptConnectorTokens(stored.current)).resolves.toStrictEqual({ accessToken: "new", refreshToken: "rt1" });
    });

    it("refreshes a hosted-metadata client as a public client: its URL as the client id, no secret, no basic auth", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() - 1);
        const metadataGrant: ConnectorGrant = {
            ...grant,
            oauthClient: { ...grant.oauthClient, clientId: "https://app.example.com/oauth/client.json", clientSource: "metadata" },
        };
        const stored = { current: grant.encryptedTokens };
        const fetch = vi.fn<OAuthFetch>(async () => Response.json({ access_token: "new", expires_in: 3600 }));

        await expect(obtainAccessToken(fakeCtx(stored).ctx, metadataGrant, fetch)).resolves.toMatchObject({ accessToken: "new" });

        const [, init] = fetch.mock.calls[0] as [string, RequestInit];
        const body = new URLSearchParams(String(init.body));

        expect(body.get("client_id")).toBe("https://app.example.com/oauth/client.json");
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.has("client_secret")).toBe(false);
        expect(new Headers(init.headers).has("Authorization")).toBe(false);
    });

    it("refreshes a person's own client with the stored secret, decrypted, under the auth method chosen at sign-in", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() - 1);
        const ownGrant: ConnectorGrant = {
            ...grant,
            oauthClient: {
                ...grant.oauthClient,
                clientId: "my-client",
                clientSource: "own",
                encryptedClientSecret: await encryptConnectorSecret("my-own-secret"),
                tokenEndpointAuthMethod: "client_secret_post",
            },
        };
        const stored = { current: grant.encryptedTokens };
        const fetch = vi.fn<OAuthFetch>(async () => Response.json({ access_token: "new", expires_in: 3600 }));

        await expect(obtainAccessToken(fakeCtx(stored).ctx, ownGrant, fetch)).resolves.toMatchObject({ accessToken: "new" });

        const [, init] = fetch.mock.calls[0] as [string, RequestInit];
        const body = new URLSearchParams(String(init.body));

        expect(body.get("client_id")).toBe("my-client");
        expect(body.get("client_secret")).toBe("my-own-secret");
        expect(new Headers(init.headers).has("Authorization")).toBe(false);
    });

    it("refreshes a person's own client by Basic authentication when that is the method stored with the grant", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() - 1);
        const encryptedClientSecret = await encryptConnectorSecret("my-own-secret");
        const ownGrant: ConnectorGrant = {
            ...grant,
            oauthClient: {
                ...grant.oauthClient,
                clientId: "my-client",
                clientSource: "own",
                encryptedClientSecret,
                tokenEndpointAuthMethod: "client_secret_basic",
            },
        };
        const stored = { current: grant.encryptedTokens };
        const fetch = vi.fn<OAuthFetch>(async () => Response.json({ access_token: "new", expires_in: 3600 }));

        await obtainAccessToken(fakeCtx(stored).ctx, ownGrant, fetch);

        const [, init] = fetch.mock.calls[0] as [string, RequestInit];

        expect(new Headers(init.headers).get("Authorization")).toBe(`Basic ${btoa("my-client:my-own-secret")}`);
        expect(new URLSearchParams(String(init.body)).has("client_secret")).toBe(false);
        // The row keeps only the ciphertext it was given.
        expect(JSON.stringify(ownGrant.oauthClient)).not.toContain("my-own-secret");
    });

    it("defers to a concurrent refresher that won the compare-and-set", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() - 1);
        const winner = await encryptConnectorTokens({ accessToken: "winner", refreshToken: "rt-winner" });
        const stored = { current: winner };

        await expect(
            obtainAccessToken(fakeCtx(stored).ctx, grant, tokenFetch({ access_token: "loser", expires_in: 3600, refresh_token: "rt-loser" })),
        ).resolves.toStrictEqual({
            accessToken: "winner",
            encryptedTokens: expect.any(String),
        });
        expect(stored.current).toBe(winner);
    });

    it("on invalid_grant, uses a pair someone else rotated in rather than declaring the grant dead", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() - 1);
        const rotated = await encryptConnectorTokens({ accessToken: "rotated", refreshToken: "rt2" });

        await expect(obtainAccessToken(fakeCtx({ current: rotated }).ctx, grant, tokenFetch({ error: "invalid_grant" }, 400))).resolves.toStrictEqual({
            accessToken: "rotated",
            encryptedTokens: expect.any(String),
        });
    });

    it("declares the grant expired on invalid_grant when nothing changed", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() - 1);

        await expect(
            obtainAccessToken(fakeCtx({ current: grant.encryptedTokens }).ctx, grant, tokenFetch({ error: "invalid_grant" }, 400)),
        ).resolves.toMatchObject({
            expired: true,
        });
    });

    it("declares a lapsed token without a refresh token expired", async () => {
        const grant = await grantFor({ accessToken: "old" }, Date.now() - 1);

        await expect(obtainAccessToken(fakeCtx({ current: grant.encryptedTokens }).ctx, grant, vi.fn<OAuthFetch>())).resolves.toMatchObject({ expired: true });
    });

    it("treats a network failure as transient: the still-valid old token is used", async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() + 1000);
        const failing: OAuthFetch = async () => {
            throw new Error("network down");
        };

        await expect(obtainAccessToken(fakeCtx({ current: grant.encryptedTokens }).ctx, grant, failing)).resolves.toStrictEqual({
            accessToken: "old",
            encryptedTokens: expect.any(String),
            stale: true,
        });
    });

    it("reports undecryptable credentials as expired", async () => {
        const grant = { ...(await grantFor({ accessToken: "x" })), encryptedTokens: "c1:not-base64-ciphertext" };

        await expect(obtainAccessToken(fakeCtx({ current: grant.encryptedTokens }).ctx, grant, vi.fn<OAuthFetch>())).resolves.toMatchObject({ expired: true });
    });
});

describe("a renewed pair the provider gave once", () => {
    const REVOKE = "https://oauth2.googleapis.com/revoke";

    /** A provider that rotates: it gives `rt2` for `rt1`, and records what it is asked to revoke. */
    const provider = () => {
        const revoked: (string | null)[] = [];
        const fetchImpl: OAuthFetch = async (url, init) => {
            if (url === REVOKE) {
                revoked.push(new URLSearchParams(String(init?.body)).get("token"));

                return new Response(null, { status: 200 });
            }

            return Response.json({ access_token: "new", expires_in: 3600, refresh_token: "rt2" });
        };

        return { fetchImpl, revoked };
    };

    const expiring = async () => {
        const grant = await grantFor({ accessToken: "old", refreshToken: "rt1" }, Date.now() + 1000);

        return { ...grant, oauthClient: { ...grant.oauthClient, revocationEndpoint: REVOKE } };
    };

    /** A store whose first `failures` saves throw; `releases` counts the leases given back. */
    const flakyCtx = (stored: { current: string }, failures: number) => {
        const { ctx } = fakeCtx(stored);
        const seen = { releases: 0, saves: 0 };

        return {
            ctx: {
                ...ctx,
                runMutation: vi.fn(async (reference: unknown, args: Record<string, unknown>) => {
                    const { __lunoraRef: name } = reference as { __lunoraRef: string };

                    if (name.endsWith(":storeRefreshedTokens")) {
                        seen.saves += 1;

                        if (seen.saves <= failures) {
                            throw new Error("the shard restarted");
                        }
                    }

                    seen.releases += name.endsWith(":releaseRefreshLease") ? 1 : 0;

                    return await ctx.runMutation(reference, args);
                }),
            },
            seen,
        };
    };

    it("is saved by a later try when the first ones fail", async () => {
        const grant = await expiring();
        const stored = { current: grant.encryptedTokens };
        const { ctx } = flakyCtx(stored, 2);

        await expect(obtainAccessToken(ctx, grant, provider().fetchImpl, { sleep: async () => {} })).resolves.toMatchObject({ accessToken: "new" });
        await expect(decryptConnectorTokens(stored.current)).resolves.toStrictEqual({ accessToken: "new", refreshToken: "rt2" });
        expect(enqueueJob).not.toHaveBeenCalled();
    });

    it("goes to the queue when no try saves it, before the lease can end, and the lease is not handed to a caller with the spent token", async () => {
        const grant = await expiring();
        const { ctx, seen } = flakyCtx({ current: grant.encryptedTokens }, Infinity);

        await expect(obtainAccessToken(ctx, grant, provider().fetchImpl, { sleep: async () => {} })).resolves.toMatchObject({ accessToken: "new" });
        expect(seen.releases).toBe(0);
        expect(enqueueJob).toHaveBeenCalledTimes(1);

        const [, job] = enqueueJob.mock.calls[0] as unknown as [unknown, { encryptedTokens: string; expectedEncryptedTokens: string }];

        expect(job.expectedEncryptedTokens).toBe(grant.encryptedTokens);
        await expect(decryptConnectorTokens(job.encryptedTokens)).resolves.toStrictEqual({ accessToken: "new", refreshToken: "rt2" });

        // The slowest exchange (20 s), the tries made here and the queued ones up to a minute apart all end inside the lease.
        const queued = LATE_RETRY_MS.filter((delay) => delay <= 60_000);

        expect(20_000 + [...SAVE_RETRY_MS, ...queued].reduce((sum, delay) => sum + delay, 0)).toBeLessThan(REFRESH_LEASE_MS);
    });

    /** A store that finds the grant gone when the renewed pair arrives. */
    const goneCtx = (grant: ConnectorGrant, gone: Record<string, unknown> = {}) => {
        return {
            runMutation: vi.fn(async (reference: unknown) =>
                (reference as { __lunoraRef: string }).__lunoraRef.endsWith(":claimRefreshLease")
                    ? { claimed: true, current: grant.encryptedTokens }
                    : { applied: false, current: null, ...gone },
            ),
            runQuery: vi.fn(async () => null),
        };
    };

    it("is revoked, not used, when the connection was removed during the exchange", async () => {
        const grant = await expiring();
        const { fetchImpl, revoked } = provider();

        await expect(obtainAccessToken(goneCtx(grant), grant, fetchImpl)).resolves.toStrictEqual({ error: "This connection was removed", expired: false });
        expect(revoked).toStrictEqual(["rt2"]);
    });

    it("is left alone when the person has signed in again since, whose tokens a revocation could end too", async () => {
        const grant = await expiring();
        const { fetchImpl, revoked } = provider();

        await expect(obtainAccessToken(goneCtx(grant, { superseded: true }), grant, fetchImpl)).resolves.toMatchObject({ expired: false });
        expect(revoked).toStrictEqual([]);
    });

    it("has its revocation tried again when the provider does not take it, and only where there is one", async () => {
        const grant = await expiring();
        const down: OAuthFetch = async () => new Response(null, { status: 503 });
        const pair = { encryptedTokens: grant.encryptedTokens, grant: grant.ref, oauthClient: grant.oauthClient };

        await revokePair(pair, down);
        expect(enqueueJob).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...pair, attempt: 1 }, { delayMs: LATE_RETRY_MS[0] });

        // A provider with no way to revoke is not asked again.
        await revokePair({ ...pair, oauthClient: { ...grant.oauthClient, revocationEndpoint: undefined } }, down);
        expect(enqueueJob).toHaveBeenCalledTimes(1);
    });

    it("tells the drop of a disconnect which pair was revoked, and names none the provider did not take", async () => {
        const grant = await expiring();
        const { fetchImpl, revoked } = provider();
        const ctx = { runMutation: vi.fn(async () => true) };
        const owner = { connectorId: "c1" as Id<"userConnectors">, userId: "alice" };

        await expect(removeConnectorGrant(ctx, owner, grant, fetchImpl)).resolves.toBe(true);
        expect(revoked).toStrictEqual(["rt1"]);
        expect(ctx.runMutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...owner, revokedTokens: grant.encryptedTokens });

        await expect(removeConnectorGrant(ctx, owner, grant, async () => new Response(null, { status: 503 }))).resolves.toBe(false);
        expect(ctx.runMutation).toHaveBeenLastCalledWith(expect.anything(), owner);
    });
});

describe("forced refresh (the server just answered 401)", () => {
    it("refreshes even though the clock says the token is fresh", async () => {
        const grant = await grantFor({ accessToken: "refused", refreshToken: "rt1" }, Date.now() + 60 * 60 * 1000);
        const stored = { current: grant.encryptedTokens };

        await expect(
            obtainAccessToken(fakeCtx(stored).ctx, grant, tokenFetch({ access_token: "new", expires_in: 3600 }), { force: true }),
        ).resolves.toStrictEqual({
            accessToken: "new",
            encryptedTokens: expect.any(String),
        });
    });

    it("never falls back to the refused token", async () => {
        const grant = await grantFor({ accessToken: "refused" }, Date.now() + 60 * 60 * 1000);

        await expect(obtainAccessToken(fakeCtx({ current: grant.encryptedTokens }).ctx, grant, vi.fn<OAuthFetch>(), { force: true })).resolves.toMatchObject({
            expired: true,
        });

        const withRefresh = await grantFor({ accessToken: "refused", refreshToken: "rt1" }, Date.now() + 60 * 60 * 1000);
        const failing: OAuthFetch = async () => {
            throw new Error("network down");
        };

        await expect(obtainAccessToken(fakeCtx({ current: withRefresh.encryptedTokens }).ctx, withRefresh, failing, { force: true })).resolves.toMatchObject({
            expired: false,
        });
    });

    it("oauthHooksFor marks the grant expired, with the reconnect hint, when refresh cannot help", async () => {
        const grant = await grantFor({ accessToken: "refused" }, Date.now() + 60 * 60 * 1000);
        const { ctx, writes } = fakeCtx({ current: grant.encryptedTokens });
        const hooks = oauthHooksFor(ctx, grant, "Reconnect Google Drive in Settings → Connectors", vi.fn<OAuthFetch>());

        await expect(hooks.refresh()).resolves.toBeNull();
        expect(writes).toContainEqual({
            // Only while the row still holds the pair the refresh failed from.
            expectedEncryptedTokens: grant.encryptedTokens,
            grant: { id: "c1", table: "userConnectors" },
            lastError: "Reconnect Google Drive in Settings → Connectors",
            status: "expired",
        });
    });
});

describe("withMcpServerGrants", () => {
    const serverGrant = async (serverName: string, serverUrl: string) => {
        const grant = await grantFor({ accessToken: `token-${serverName}` });

        return {
            encryptedTokens: grant.encryptedTokens,
            grantId: `g-${serverName}`,
            oauthClient: grant.oauthClient,
            scopes: [],
            serverName,
            serverUrl,
            status: "connected",
        };
    };

    const grantsCtx = (grants: unknown[]) => {
        const deleted: string[] = [];

        return {
            ctx: {
                runMutation: vi.fn(async (_reference: unknown, args: Record<string, unknown>) => {
                    if ("serverName" in args) {
                        deleted.push(args["serverName"] as string);

                        return null;
                    }

                    return null;
                }),
                runQuery: vi.fn(async () => grants),
            },
            deleted,
        };
    };

    const saved = (name: string, url: string) => {
        return { enabled: true, headers: [{ key: "Authorization", value: "Bearer user-typed" }], name, protocol: "http" as const, url };
    };

    it("attaches the bearer token only to the server with the same name AND url", async () => {
        const { ctx } = grantsCtx([await serverGrant("Linear", "https://mcp.linear.app/mcp")]);
        const [same, moved] = await withMcpServerGrants(ctx, "alice", [saved("Linear", "https://mcp.linear.app/mcp"), saved("Other", "https://x.example.com")]);

        expect(same?.headers).toStrictEqual([{ key: "Authorization", value: "Bearer token-Linear" }]);
        expect(same?.oauth?.reconnectHint).toBe("Sign in to Linear again in Settings → MCP Servers");
        expect(moved?.oauth).toBeUndefined();

        const [repointed] = await withMcpServerGrants(ctx, "alice", [saved("Linear", "https://evil.example.com/mcp")]);

        expect(repointed?.headers).toStrictEqual([{ key: "Authorization", value: "Bearer user-typed" }]);
    });

    it("revokes and deletes orphaned grants only when given the full list", async () => {
        const { ctx, deleted } = grantsCtx([await serverGrant("Removed", "https://gone.example.com/mcp")]);

        await withMcpServerGrants(ctx, "alice", [saved("Linear", "https://mcp.linear.app/mcp")]);
        expect(deleted).toStrictEqual([]);

        await withMcpServerGrants(ctx, "alice", [saved("Linear", "https://mcp.linear.app/mcp")], { fetchImpl: vi.fn<OAuthFetch>(), pruneOrphans: true });
        expect(deleted).toStrictEqual(["Removed"]);
    });

    it("never refreshes or marks the grant of a server it is told not to keep, and still prunes by the full list", async () => {
        const expiring = { ...(await serverGrant("Linear", "https://mcp.linear.app/mcp")), tokenExpiresAt: Date.now() - 1000 };
        const { ctx, deleted } = grantsCtx([expiring, await serverGrant("Removed", "https://gone.example.com/mcp")]);
        const fetchImpl = vi.fn<OAuthFetch>();
        const linear = saved("Linear", "https://mcp.linear.app/mcp");

        const [kept] = await withMcpServerGrants(ctx, "alice", [linear], { fetchImpl, keep: () => false, pruneOrphans: true });

        expect(kept).toStrictEqual(linear);
        expect(fetchImpl).not.toHaveBeenCalled();
        // Only the orphan's delete: no status mark for the expired grant of the server not kept.
        expect(ctx.runMutation).toHaveBeenCalledTimes(1);
        expect(deleted).toStrictEqual(["Removed"]);
    });
});
