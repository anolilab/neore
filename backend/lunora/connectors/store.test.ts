/**
 * The grant lifecycle against the real storage engine: refresh (compare-and-set),
 * status changes and disconnect. Every write that CLEARS an optional field goes
 * through `patchRow` (`lib/patch.ts`), because the engine refuses `undefined` in a patch — these
 * tests fail with "Cannot patch field … to undefined" if one slips back in.
 *
 * The harness has no `.global()` (D1) backend, so the rows are seeded directly
 * rather than through `saveConnectorGrant`, whose definition lookup is D1.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import schema from "../schema";
import {
    clearConnectorGrant,
    consumeOAuthState,
    createOAuthState,
    deleteMcpServerGrant,
    dropGrantsOfUser,
    getOwnedConnectorGrant,
    listConnectorGrants,
    listGrantsForRevocation,
    listMcpServerGrants,
    markConnectorStatus,
    saveMcpServerGrant,
    storeRefreshedTokens,
} from "./store";

const { enqueueJob } = vi.hoisted(() => {
    return { enqueueJob: vi.fn(async () => {}) };
});

vi.mock("../lib/job-queue", () => {
    return { enqueueJob };
});

type Harness = ReturnType<typeof lunoraTest>;

const mutate = async (harness: Harness, reference: unknown, args: unknown): Promise<any> =>
    await harness.run(async (context: any) => await context.runMutation(reference, args));

const read = async (harness: Harness, reference: unknown, args: unknown): Promise<any> =>
    await harness.run(async (context: any) => await context.runQuery(reference, args));

const oauthClient = {
    clientId: "dyn",
    clientSource: "dcr" as const,
    issuer: "https://mcp.notion.com",
    resource: "https://mcp.notion.com/mcp",
    revocationEndpoint: "https://mcp.notion.com/revoke",
    tokenEndpoint: "https://mcp.notion.com/token",
    tokenEndpointAuthMethod: "none" as const,
};

let harness: Harness;

beforeEach(() => {
    enqueueJob.mockClear();
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const seedGrant = async (): Promise<string> =>
    await harness.run(
        async (context: any) =>
            await context.db.insert("userConnectors", {
                connectedAt: 1,
                connectorDefinitionId: "definition-notion",
                encryptedTokens: "c1:first",
                hasRefreshToken: true,
                oauthClient,
                scopes: ["default"],
                status: "connected",
                tokenExpiresAt: 1000,
                userId: "alice",
            }),
    );

const connectorRef = (id: string) => {
    return { id, table: "userConnectors" as const };
};

const serverRef = (id: string) => {
    return { id, table: "mcpServerGrants" as const };
};

const rowOf = async (connectorId: string) => await harness.run(async (context: any) => await context.db.get("userConnectors", connectorId));

describe("grant lifecycle", () => {
    it("applies a refresh only against the ciphertext it was computed from", async () => {
        const connectorId = await seedGrant();

        await expect(
            mutate(harness, storeRefreshedTokens, {
                encryptedTokens: "c1:stale",
                expectedEncryptedTokens: "c1:other",
                grant: connectorRef(connectorId),
                hasRefreshToken: true,
            }),
        ).resolves.toStrictEqual({ applied: false, current: "c1:first" });
        // No expiry in the new pair: the old `tokenExpiresAt` must be CLEARED, not kept.
        await expect(
            mutate(harness, storeRefreshedTokens, {
                encryptedTokens: "c1:new",
                expectedEncryptedTokens: "c1:first",
                grant: connectorRef(connectorId),
                hasRefreshToken: true,
            }),
        ).resolves.toStrictEqual({ applied: true, current: "c1:new" });

        const row = await rowOf(connectorId);

        expect(row).toMatchObject({ encryptedTokens: "c1:new", status: "connected", userId: "alice" });
        expect(row.tokenExpiresAt).toBeUndefined();
    });

    it("records an error status, and a successful refresh clears it", async () => {
        const connectorId = await seedGrant();

        await mutate(harness, markConnectorStatus, { grant: connectorRef(connectorId), lastError: "boom", status: "error" });
        await expect(rowOf(connectorId)).resolves.toMatchObject({ lastError: "boom", status: "error" });

        await mutate(harness, storeRefreshedTokens, {
            encryptedTokens: "c1:new",
            expectedEncryptedTokens: "c1:first",
            grant: connectorRef(connectorId),
            hasRefreshToken: true,
            tokenExpiresAt: 5000,
        });

        const row = await rowOf(connectorId);

        expect(row).toMatchObject({ status: "connected", tokenExpiresAt: 5000 });
        expect(row.lastError).toBeUndefined();
    });

    it("names the connector's slug beside its grant, so a disconnect can say which connector it ended", async () => {
        const definitionId = await harness.run(
            async (context: any) =>
                await context.db.insert("connectorDefinitions", {
                    capabilities: [],
                    category: "dev",
                    description: "d",
                    isBuiltIn: true,
                    isPremium: false,
                    mcpProtocol: "http",
                    mcpWorkerUrl: "https://mcp.example.com",
                    name: "Example",
                    oauthProvider: "example",
                    oauthScopes: [],
                    requiresOAuth: true,
                    slug: "example",
                    status: "active",
                    toolCategories: [],
                }),
        );
        const connectorId = await harness.run(
            async (context: any) =>
                await context.db.insert("userConnectors", {
                    connectedAt: 1,
                    connectorDefinitionId: definitionId,
                    encryptedTokens: "c1:first",
                    oauthClient,
                    scopes: [],
                    status: "connected",
                    userId: "alice",
                }),
        );

        await expect(read(harness, getOwnedConnectorGrant, { connectorId, userId: "alice" })).resolves.toMatchObject({ connectorSlug: "example" });
    });

    it("names no slug when the grant's definition row is gone, which a disconnect treats as possibly backing Develop", async () => {
        const connectorId = await seedGrant();
        const grant = await read(harness, getOwnedConnectorGrant, { connectorId, userId: "alice" });

        expect(grant).not.toBeNull();
        expect(grant.connectorSlug).toBeUndefined();
    });

    it("still hands over the verified grant, without a slug, when the catalog cannot be read, so a disconnect revokes and clears it", async () => {
        const connectorId = await seedGrant();
        const event = vi.fn();
        const grant = await harness.run(async (context: any) => {
            context.log.event = event;

            const lookup = vi.spyOn(context.db.connectorDefinitions, "findFirst").mockRejectedValue(new Error("catalog down"));
            const found = await context.runQuery(getOwnedConnectorGrant, { connectorId, userId: "alice" });

            expect(lookup).toHaveBeenCalledTimes(1);

            return found;
        });

        expect(grant).toMatchObject({ encryptedTokens: "c1:first" });
        expect(grant.connectorSlug).toBeUndefined();
        // The failure is logged with the account and connector, not swallowed.
        expect(event).toHaveBeenCalledExactlyOnceWith("connectors.grant_definition_read_failed", { connectorId, userId: "alice" });
        await expect(mutate(harness, clearConnectorGrant, { connectorId, userId: "alice" })).resolves.toBe(true);
        await expect(rowOf(connectorId)).resolves.toMatchObject({ status: "disconnected" });
    });

    it("disconnect drops every secret, and only for the owner", async () => {
        const connectorId = await seedGrant();

        await expect(mutate(harness, clearConnectorGrant, { connectorId, userId: "mallory" })).resolves.toBe(false);
        await expect(read(harness, getOwnedConnectorGrant, { connectorId, userId: "mallory" })).resolves.toBeNull();
        await expect(read(harness, getOwnedConnectorGrant, { connectorId, userId: "alice" })).resolves.toMatchObject({ encryptedTokens: "c1:first" });
        await expect(mutate(harness, clearConnectorGrant, { connectorId, revokedTokens: "c1:first", userId: "alice" })).resolves.toBe(true);
        // The caller revoked the pair that was dropped: nothing is left to revoke.
        expect(enqueueJob).not.toHaveBeenCalled();

        const row = await rowOf(connectorId);

        expect(row).toMatchObject({ connectorDefinitionId: "definition-notion", status: "disconnected", userId: "alice" });
        expect(row.encryptedTokens).toBeUndefined();
        expect(row.oauthClient).toBeUndefined();
        expect(row.tokenExpiresAt).toBeUndefined();
        await expect(read(harness, listGrantsForRevocation, { userId: "alice" })).resolves.toStrictEqual([]);
    });

    it("queues the revocation of a pair it drops that was renewed after the caller read it", async () => {
        const connectorId = await seedGrant();

        await mutate(harness, clearConnectorGrant, { connectorId, revokedTokens: "c1:before-the-refresh", userId: "alice" });

        expect(enqueueJob).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
            attempt: 0,
            encryptedTokens: "c1:first",
            grant: { id: connectorId, table: "userConnectors" },
            oauthClient,
        });
    });

    it("drops every credential of an erased account at once, and queues the revocation of what was renewed since", async () => {
        const connectorId = await seedGrant();

        await mutate(harness, saveMcpServerGrant, {
            encryptedTokens: "c1:linear",
            hasRefreshToken: true,
            oauthClient,
            scopes: [],
            serverName: "Linear",
            serverUrl: "https://mcp.linear.app",
            userId: "alice",
        });
        await mutate(harness, dropGrantsOfUser, { revokedTokens: ["c1:first", "c1:linear-before-the-refresh"], userId: "alice" });

        const row = await rowOf(connectorId);

        expect(row.encryptedTokens).toBeUndefined();
        await expect(read(harness, listGrantsForRevocation, { userId: "alice" })).resolves.toStrictEqual([]);
        expect(enqueueJob).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
            attempt: 0,
            encryptedTokens: "c1:linear",
            grant: expect.objectContaining({ table: "mcpServerGrants" }),
            oauthClient,
            server: { clientId: oauthClient.clientId, issuer: oauthClient.issuer, serverName: "Linear", userId: "alice" },
        });
    });

    it("lists grants for GDPR revocation per user", async () => {
        await seedGrant();

        await expect(read(harness, listGrantsForRevocation, { userId: "alice" })).resolves.toStrictEqual([{ encryptedTokens: "c1:first", oauthClient }]);
        await expect(read(harness, listGrantsForRevocation, { userId: "mallory" })).resolves.toStrictEqual([]);
    });
});

describe("connector grants listing", () => {
    const insertDefinition = async (slug: string, overrides: Record<string, unknown> = {}): Promise<string> =>
        await harness.run(
            async (context: any) =>
                await context.db.insert("connectorDefinitions", {
                    capabilities: [],
                    category: "dev",
                    description: "d",
                    isBuiltIn: true,
                    isPremium: false,
                    mcpProtocol: "http",
                    mcpWorkerUrl: "https://mcp.example.com/mcp",
                    name: slug,
                    oauthProvider: "example",
                    oauthScopes: [],
                    requiresOAuth: true,
                    slug,
                    status: "active",
                    toolCategories: [],
                    ...overrides,
                }),
        );
    const insertGrant = async (userId: string, connectorDefinitionId: string, overrides: Record<string, unknown> = {}): Promise<string> =>
        await harness.run(
            async (context: any) =>
                await context.db.insert("userConnectors", {
                    connectedAt: 1,
                    connectorDefinitionId,
                    encryptedTokens: "c1:token",
                    hasRefreshToken: true,
                    oauthClient,
                    scopes: [],
                    status: "connected",
                    userId,
                    ...overrides,
                }),
        );

    it("lists connected, errored and refreshable expired grants in slug order and skips the rest", async () => {
        const alpha = await insertDefinition("alpha");
        const beta = await insertDefinition("beta", { mcpProtocol: "sse", mcpWorkerUrl: "https://beta.example/mcp", name: "Beta" });
        const gamma = await insertDefinition("gamma");
        const delta = await insertDefinition("delta");
        const epsilon = await insertDefinition("epsilon");
        const deprecated = await insertDefinition("deprecated", { status: "deprecated" });

        const alphaGrant = await insertGrant("alice", alpha, { encryptedTokens: "c1:alpha", status: "error" });
        const betaGrant = await insertGrant("alice", beta, { encryptedTokens: "c1:beta", lastUsedAt: 42, tokenExpiresAt: 500 });
        const gammaGrant = await insertGrant("alice", gamma, { encryptedTokens: "c1:gamma", status: "expired" });

        await insertGrant("alice", delta, { hasRefreshToken: false, status: "expired" });
        await insertGrant("alice", epsilon, { status: "disconnected" });
        await insertGrant("alice", deprecated);
        await insertGrant("alice", "definition-notion");

        await expect(read(harness, listConnectorGrants, { userId: "alice" })).resolves.toStrictEqual([
            {
                encryptedTokens: "c1:alpha",
                hasRefreshToken: true,
                mcpProtocol: "http",
                mcpUrl: "https://mcp.example.com/mcp",
                name: "alpha",
                oauthClient,
                ref: { id: alphaGrant, table: "userConnectors" },
                slug: "alpha",
                status: "error",
            },
            {
                encryptedTokens: "c1:beta",
                hasRefreshToken: true,
                lastUsedAt: 42,
                mcpProtocol: "sse",
                mcpUrl: "https://beta.example/mcp",
                name: "Beta",
                oauthClient,
                ref: { id: betaGrant, table: "userConnectors" },
                slug: "beta",
                status: "connected",
                tokenExpiresAt: 500,
            },
            {
                encryptedTokens: "c1:gamma",
                hasRefreshToken: true,
                mcpProtocol: "http",
                mcpUrl: "https://mcp.example.com/mcp",
                name: "gamma",
                oauthClient,
                ref: { id: gammaGrant, table: "userConnectors" },
                slug: "gamma",
                status: "expired",
            },
        ]);
    });

    it("returns every grant past 25 rows and maps two grants of one definition", async () => {
        const sharedDefinition = await insertDefinition("c00");
        const firstGrant = await insertGrant("bulk", sharedDefinition);
        const secondGrant = await insertGrant("bulk", sharedDefinition);

        for (let index = 1; index < 30; index += 1) {
            await insertGrant("bulk", await insertDefinition(`c${String(index).padStart(2, "0")}`));
        }

        const grants = await read(harness, listConnectorGrants, { userId: "bulk" });
        const slugs = grants.map((grant: { slug: string }) => grant.slug);

        expect(grants).toHaveLength(31);
        expect(slugs).toStrictEqual(["c00", "c00", ...Array.from({ length: 29 }, (_, index) => `c${String(index + 1).padStart(2, "0")}`)]);
        expect(new Set(grants.filter((grant: { slug: string }) => grant.slug === "c00").map((grant: { ref: { id: string } }) => grant.ref.id))).toStrictEqual(
            new Set([firstGrant, secondGrant]),
        );
    });

    it("reads connector definitions once for three grants and not at all for a user with none", async () => {
        for (const slug of ["one", "two", "three"]) {
            await insertGrant("alice", await insertDefinition(slug));
        }

        await warmGlobalDb(harness);

        const { cost: withGrants, result } = await measureDb(async () => await read(harness, listConnectorGrants, { userId: "alice" }));

        expect(result).toHaveLength(3);
        expect(withGrants.byTable).toStrictEqual({ connectorDefinitions: 1, userConnectors: 1 });
        expect(withGrants.global).toBe(1);

        const { cost: withoutGrants, result: empty } = await measureDb(async () => await read(harness, listConnectorGrants, { userId: "bob" }));

        expect(empty).toStrictEqual([]);
        expect(withoutGrants.byTable).toStrictEqual({ userConnectors: 1 });
        expect(withoutGrants.global).toBe(0);
    });
});

describe("MCP server grants", () => {
    const saveServer = async (overrides: Record<string, unknown> = {}) =>
        await mutate(harness, saveMcpServerGrant, {
            encryptedTokens: "c1:linear",
            hasRefreshToken: true,
            oauthClient,
            scopes: [],
            serverName: "Linear",
            serverUrl: "https://mcp.linear.app/mcp",
            tokenExpiresAt: 1000,
            userId: "alice",
            ...overrides,
        });

    it("carries the server through the OAuth state to completion", async () => {
        const flow = {
            clientId: "dyn",
            clientSource: "dcr" as const,
            encryptedCodeVerifier: "c1:v",
            issuer: "https://mcp.linear.app",
            redirectUri: "https://app.example.com/cb",
            resource: "https://mcp.linear.app/mcp",
            scopes: [],
            tokenEndpoint: "https://mcp.linear.app/token",
            tokenEndpointAuthMethod: "none" as const,
        };

        const target = { kind: "mcp" as const, name: "Linear", trustedAuthorizationServerHosts: ["auth.example.com"], url: "https://mcp.linear.app/mcp" };

        await mutate(harness, createOAuthState, { expiresAt: Date.now() + 60_000, flow, stateHash: "h", target, userId: "alice" });

        await expect(mutate(harness, consumeOAuthState, { stateHash: "h", userId: "alice" })).resolves.toMatchObject({ ok: true, target });
    });

    it("upserts per server name, clearing a stale expiry and error", async () => {
        const { grantId } = await saveServer();

        await mutate(harness, markConnectorStatus, { grant: serverRef(grantId), lastError: "gone", status: "expired" });
        await expect(saveServer({ encryptedTokens: "c1:again", tokenExpiresAt: undefined })).resolves.toStrictEqual({ grantId });

        const [grant] = await read(harness, listMcpServerGrants, { userId: "alice" });

        expect(grant).toMatchObject({ encryptedTokens: "c1:again", serverName: "Linear", status: "connected" });
        expect(grant.tokenExpiresAt).toBeUndefined();
        expect(grant.lastError).toBeUndefined();
    });

    it("refreshes through the shared compare-and-set by grant id", async () => {
        const { grantId } = await saveServer();

        await expect(
            mutate(harness, storeRefreshedTokens, {
                encryptedTokens: "c1:new",
                expectedEncryptedTokens: "c1:linear",
                grant: serverRef(grantId),
                hasRefreshToken: true,
            }),
        ).resolves.toStrictEqual({ applied: true, current: "c1:new" });
    });

    it("keeps the authorization-server hosts the user trusted on the grant", async () => {
        await saveServer({ trustedAuthorizationServerHosts: ["auth.example.com"] });

        await expect(read(harness, listMcpServerGrants, { userId: "alice" })).resolves.toMatchObject([
            { serverName: "Linear", trustedAuthorizationServerHosts: ["auth.example.com"] },
        ]);
    });

    it("is included in GDPR revocation and deleted per owner", async () => {
        await saveServer();

        await expect(read(harness, listGrantsForRevocation, { userId: "alice" })).resolves.toStrictEqual([{ encryptedTokens: "c1:linear", oauthClient }]);
        await expect(mutate(harness, deleteMcpServerGrant, { serverName: "Linear", userId: "mallory" })).resolves.toBe(false);
        // Without the pair's revocation confirmed, the delete sees to it.
        await expect(mutate(harness, deleteMcpServerGrant, { serverName: "Linear", userId: "alice" })).resolves.toBe(true);
        expect(enqueueJob).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ encryptedTokens: "c1:linear", oauthClient }));
        await expect(read(harness, listMcpServerGrants, { userId: "alice" })).resolves.toStrictEqual([]);
    });
});
