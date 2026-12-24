/**
 * The OAuth client a person keeps for one of their own MCP servers: stored per person, the secret only as ciphertext, never
 * returned, exported or logged; the server's address comes from the saved server.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `lib/encryption` reads the key when it loads.
const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { impersonation, sessionFrom } = vi.hoisted(() => {
    const state = { by: undefined as string | undefined };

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

const shard = vi.hoisted(() => {
    return { servesOwnUser: true };
});

vi.mock("../lib/shard-context", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-context")>()),
        servesUser: () => shard.servesOwnUser,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const { default: schema } = await import("../schema");
const { decryptConnectorSecret } = await import("./lib/token-crypto");
const { deleteMcpOAuthClient, getOwnClientForSignIn, listMcpOAuthClients, saveMcpOAuthClient } = await import("./mcp-oauth-clients");
const { MAX_MCP_OAUTH_CLIENTS, pruneMcpOAuthClients } = await import("./lib/mcp-oauth-client-rows");
const { beginAccountMove } = await import("../lib/account-moves");
const { eraseConnectorsForUser } = await import("./gdpr");
const { collectSettings } = await import("../gdpr/steps");

const OWNER = "user-owner";
const STRANGER = "user-stranger";
const SERVER_URL = "https://mcp.example.com/mcp";

// Built at run time, so no secret-shaped literal sits in the source.
const SECRET = ["cs", crypto.randomUUID(), "x"].join("-");

const NOT_FOUND = /not found/;
const WHILE_IMPERSONATING = /while impersonating/;
const OWN_ACCOUNT_ONLY = /own account only/;
const AT_MOST = /at most 100/;
const NOT_BOTH = /not both/;

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const saveServers = async (userId: string, servers: { name: string; url: string }[]) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("aiUserPreferences", {
                mcpServers: servers.map((server) => {
                    return { enabled: true, protocol: "http", ...server };
                }),
                userId,
            }),
    );

const save = async (args: Record<string, unknown>, userId = OWNER) =>
    (await as(userId).mutation(saveMcpOAuthClient as never, { clientId: "client-1", serverName: "docs", ...args } as never)) as {
        hasSecret: boolean;
        updatedAt: number;
    };

const list = async (userId = OWNER) => (await as(userId).query(listMcpOAuthClients as never, {} as never)) as { clients: Record<string, unknown>[] };

const rows = async () => (await harness.run(async (ctx: any) => await ctx.db.query("mcpOAuthClients").collect())) as Record<string, unknown>[];

const firstRow = async () => {
    const [row] = await rows();

    return row;
};

const secretOfFirstRow = async () => {
    const row = await firstRow();

    return row?.["encryptedClientSecret"];
};

const clientIdOfFirstRow = async () => {
    const row = await firstRow();

    return row?.["clientId"];
};

const clientsOf = async (userId: string) => {
    const { clients } = await list(userId);

    return clients;
};

const owners = async () => {
    const all = await rows();

    return all.map((row) => row["userId"]);
};

const hasSecretAfter = async (args: Record<string, unknown>) => {
    const { hasSecret } = await save(args);

    return hasSecret;
};

beforeEach(async () => {
    shard.servesOwnUser = true;
    impersonation.by = undefined;
    harness = lunoraTest(schema as never);
    await saveServers(OWNER, [{ name: "docs", url: SERVER_URL }]);
});

afterEach(() => {
    impersonation.by = undefined;
    harness.close();
});

describe("saving an OAuth client", () => {
    it("stores the secret encrypted and takes the address from the saved server", async () => {
        const saved = await save({ clientSecret: SECRET });

        expect(saved.hasSecret).toBe(true);

        const row = await firstRow();

        expect(row?.["serverUrl"]).toBe(SERVER_URL);
        expect(row?.["userId"]).toBe(OWNER);
        expect(JSON.stringify(row)).not.toContain(SECRET);
        expect(await decryptConnectorSecret(row?.["encryptedClientSecret"] as string)).toBe(SECRET);
    });

    it("refuses a server the person has not saved", async () => {
        await expect(save({ serverName: "elsewhere" })).rejects.toThrow(NOT_FOUND);
        expect(await rows()).toHaveLength(0);
    });

    it("cannot be saved for another person's server", async () => {
        await expect(save({}, STRANGER)).rejects.toThrow(NOT_FOUND);
        expect(await rows()).toHaveLength(0);
    });

    it("replaces the client of a server, keeping the secret while the client id is unchanged", async () => {
        await save({ clientSecret: SECRET });
        const first = await secretOfFirstRow();

        expect(await hasSecretAfter({})).toBe(true);
        expect(await rows()).toHaveLength(1);
        expect(await secretOfFirstRow()).toBe(first);
    });

    it("drops the secret when the client id changes, or when asked to", async () => {
        await save({ clientSecret: SECRET });
        expect(await hasSecretAfter({ clientId: "client-2" })).toBe(false);
        expect(await clientIdOfFirstRow()).toBe("client-2");

        await save({ clientSecret: SECRET });
        expect(await hasSecretAfter({ clearSecret: true })).toBe(false);
        expect(await firstRow()).not.toHaveProperty("encryptedClientSecret");
    });

    it("moves the version forward on every save, even within one millisecond", async () => {
        harness.close();
        harness = lunoraTest(schema as never, { now: 1_700_000_000_000 });
        await saveServers(OWNER, [{ name: "docs", url: SERVER_URL }]);

        const first = await save({});
        const second = await save({ clientId: "client-2" });

        expect(second.updatedAt).toBe(first.updatedAt + 1);
    });

    it("refuses a new secret together with a request to clear it", async () => {
        await expect(save({ clearSecret: true, clientSecret: SECRET })).rejects.toThrow(NOT_BOTH);
        expect(await rows()).toHaveLength(0);
    });

    it("forgets a client saved for the server before it was re-pointed", async () => {
        await save({ clientSecret: SECRET });
        await harness.run(async (ctx: any) => {
            const prefs = await ctx.db.query("aiUserPreferences").first();

            await ctx.db.patch("aiUserPreferences", prefs._id, {
                mcpServers: [{ enabled: true, name: "docs", protocol: "http", url: "https://other.example.com/mcp" }],
            });
        });
        await save({ clientId: "client-9" });

        const kept = await rows();

        expect(kept).toHaveLength(1);
        expect(kept[0]?.["serverUrl"]).toBe("https://other.example.com/mcp");
        expect(kept[0]).not.toHaveProperty("encryptedClientSecret");
    });

    it("keeps a bounded number of clients", async () => {
        const many = Array.from({ length: MAX_MCP_OAUTH_CLIENTS + 1 }, (_, index) => {
            return { name: `server-${index}`, url: `https://mcp${index}.example.com/mcp` };
        });

        await harness.run(async (ctx: any) => {
            const prefs = await ctx.db.query("aiUserPreferences").first();

            await ctx.db.patch("aiUserPreferences", prefs._id, {
                mcpServers: many.map((server) => {
                    return { enabled: true, protocol: "http", ...server };
                }),
            });
        });

        for (const server of many.slice(0, MAX_MCP_OAUTH_CLIENTS)) {
            await save({ serverName: server.name });
        }

        await expect(save({ serverName: many.at(-1)?.name })).rejects.toThrow(AT_MOST);
        // A client already kept can still be changed.
        await save({ clientId: "client-2", serverName: many[0]?.name });
    });

    it("refuses an account that is being deleted or merged, writing nothing", async () => {
        await harness.run(async (ctx: any) => await beginAccountMove(ctx, OWNER, "erasing", Date.now()));
        await expect(save({})).rejects.toMatchObject({ code: "FORBIDDEN" });

        harness.close();
        harness = lunoraTest(schema as never);
        await saveServers(OWNER, [{ name: "docs", url: SERVER_URL }]);
        await harness.run(async (ctx: any) => await beginAccountMove(ctx, OWNER, "merging", Date.now()));
        await expect(save({})).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await rows()).toHaveLength(0);
    });

    it("refuses while impersonating, and off the person's own shard", async () => {
        impersonation.by = "admin-1";
        await expect(save({})).rejects.toThrow(WHILE_IMPERSONATING);

        impersonation.by = undefined;
        shard.servesOwnUser = false;
        await expect(save({})).rejects.toThrow(OWN_ACCOUNT_ONLY);
        expect(await rows()).toHaveLength(0);
    });
});

describe("pruning the clients of servers that were saved away", () => {
    it("drops the client of a removed, renamed or re-pointed server and keeps the others", async () => {
        await saveServers(OWNER, []);
        await harness.run(async (ctx: any) => {
            for (const [serverName, serverUrl] of [
                ["docs", SERVER_URL],
                ["renamed", "https://r.example.com/mcp"],
                ["moved", "https://m.example.com/mcp"],
            ]) {
                await ctx.db.insert("mcpOAuthClients", {
                    clientId: "c",
                    createdAt: 1,
                    encryptedClientSecret: "c1:x",
                    serverName,
                    serverUrl,
                    updatedAt: 1,
                    userId: OWNER,
                });
            }

            await ctx.db.insert("mcpOAuthClients", { clientId: "c", createdAt: 1, serverName: "docs", serverUrl: SERVER_URL, updatedAt: 1, userId: STRANGER });
            await pruneMcpOAuthClients(ctx, OWNER, [
                { name: "docs", url: SERVER_URL },
                { name: "renamed-again", url: "https://r.example.com/mcp" },
                { name: "moved", url: "https://elsewhere.example.com/mcp" },
            ]);
        });

        const left = await rows();

        expect(left.map((row) => `${row["userId"]}:${row["serverName"]}`).toSorted((a, b) => a.localeCompare(b))).toEqual([
            `${OWNER}:docs`,
            `${STRANGER}:docs`,
        ]);
    });
});

describe("listing OAuth clients", () => {
    it("says whether a secret is stored and never carries it or its ciphertext", async () => {
        await save({ clientSecret: SECRET });

        const { clients } = await list();

        expect(clients).toEqual([{ clientId: "client-1", hasSecret: true, serverName: "docs", serverUrl: SERVER_URL, updatedAt: expect.any(Number) }]);
        expect(JSON.stringify(clients)).not.toContain(SECRET);
        expect(JSON.stringify(clients)).not.toContain("encrypted");
    });

    it("shows a person only their own clients", async () => {
        await save({ clientSecret: SECRET });

        expect(await clientsOf(STRANGER)).toEqual([]);
    });

    it("stays readable while impersonating, and empty off the person's own shard", async () => {
        await save({});
        impersonation.by = "admin-1";
        expect(await clientsOf(OWNER)).toHaveLength(1);

        impersonation.by = undefined;
        shard.servesOwnUser = false;
        expect(await clientsOf(OWNER)).toEqual([]);
    });
});

describe("reading the client for a sign-in", () => {
    const forSignIn = async (args: { serverName: string; serverUrl: string; userId: string }) =>
        (await harness.run(async (ctx: any) => await ctx.runQuery(getOwnClientForSignIn, args))) as {
            clientId: string;
            encryptedClientSecret?: string;
        } | null;

    it("returns the saved client with its secret still encrypted", async () => {
        await save({ clientId: "my-client", clientSecret: SECRET });

        const found = await forSignIn({ serverName: "docs", serverUrl: SERVER_URL, userId: OWNER });

        expect(found?.clientId).toBe("my-client");
        expect(found?.encryptedClientSecret).not.toContain(SECRET);
        await expect(decryptConnectorSecret(found?.encryptedClientSecret ?? "")).resolves.toBe(SECRET);
    });

    it("has no secret to return when none was saved", async () => {
        await save({ clientId: "public-client" });

        await expect(forSignIn({ serverName: "docs", serverUrl: SERVER_URL, userId: OWNER })).resolves.toStrictEqual({ clientId: "public-client" });
    });

    it("finds nothing for another person, another address, or another name", async () => {
        await save({ clientSecret: SECRET });

        await expect(forSignIn({ serverName: "docs", serverUrl: SERVER_URL, userId: STRANGER })).resolves.toBeNull();
        await expect(forSignIn({ serverName: "docs", serverUrl: "https://other.example.com/mcp", userId: OWNER })).resolves.toBeNull();
        await expect(forSignIn({ serverName: "wiki", serverUrl: SERVER_URL, userId: OWNER })).resolves.toBeNull();
    });
});

describe("deleting an OAuth client", () => {
    it("removes the caller's client for the server and nobody else's", async () => {
        await save({});
        await saveServers(STRANGER, [{ name: "docs", url: SERVER_URL }]);
        await save({}, STRANGER);

        const result = (await as(OWNER).mutation(deleteMcpOAuthClient as never, { serverName: "docs" } as never)) as { deleted: boolean };

        expect(result.deleted).toBe(true);
        expect(await owners()).toEqual([STRANGER]);
    });

    it("leaves a grant that was issued with the client alone", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("mcpServerGrants", {
                    connectedAt: 1,
                    encryptedTokens: "c1:tokens",
                    hasRefreshToken: true,
                    oauthClient: {
                        clientId: "client-1",
                        clientSource: "dcr",
                        issuer: "https://auth.example.com",
                        resource: SERVER_URL,
                        tokenEndpoint: "https://auth.example.com/token",
                        tokenEndpointAuthMethod: "none",
                    },
                    scopes: [],
                    serverName: "docs",
                    serverUrl: SERVER_URL,
                    status: "connected",
                    userId: OWNER,
                }),
        );
        await save({});
        await as(OWNER).mutation(deleteMcpOAuthClient as never, { serverName: "docs" } as never);

        expect(await harness.run(async (ctx: any) => await ctx.db.query("mcpServerGrants").collect())).toHaveLength(1);
    });

    it("refuses while impersonating", async () => {
        await save({});
        impersonation.by = "admin-1";
        await expect(as(OWNER).mutation(deleteMcpOAuthClient as never, { serverName: "docs" } as never)).rejects.toThrow(WHILE_IMPERSONATING);
        expect(await rows()).toHaveLength(1);
    });
});

describe("export and erasure", () => {
    it("exports the client without its secret", async () => {
        await save({ clientSecret: SECRET });

        const exported = await harness.run(async (ctx: any) => await ctx.runQuery(collectSettings, { userId: OWNER }));

        expect(exported.mcpOAuthClients).toEqual([
            { clientId: "client-1", createdAt: expect.any(Number), hasSecret: true, serverName: "docs", serverUrl: SERVER_URL, updatedAt: expect.any(Number) },
        ]);
        expect(JSON.stringify(exported)).not.toContain(SECRET);
        expect(JSON.stringify(exported)).not.toContain("encryptedClientSecret");
    });

    it("erases the person's clients with the account and leaves another person's", async () => {
        await save({ clientSecret: SECRET });
        await saveServers(STRANGER, [{ name: "docs", url: SERVER_URL }]);
        await save({}, STRANGER);

        await harness.run(async (ctx: any) => {
            await eraseConnectorsForUser(ctx, OWNER);
        });

        expect(await owners()).toEqual([STRANGER]);
    });
});
