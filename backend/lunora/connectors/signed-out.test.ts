/**
 * Which connectors a person has to sign in to again: status `expired` or `error`, named by catalogue name and slug and nothing
 * more. Run against the real storage engine, with the catalogue rows seeded directly (the harness has no D1 backend).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { isOwnServerSignedIn, listSignedOutConnectors, listSignedOutServers } from "./signed-out";

type Harness = ReturnType<typeof lunoraTest>;

const oauthClient = {
    clientId: "dyn",
    clientSource: "dcr" as const,
    issuer: "https://mcp.example.com",
    resource: "https://mcp.example.com/mcp",
    tokenEndpoint: "https://mcp.example.com/token",
    tokenEndpointAuthMethod: "none" as const,
};

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const listFor = async (userId: string): Promise<unknown> =>
    await harness.run(async (context: any) => await context.runQuery(listSignedOutConnectors, { userId }));

const definition = async (slug: string, name: string, extra: { requiresOAuth?: boolean; status?: "active" | "deprecated" } = {}): Promise<string> =>
    await harness.run(
        async (context: any) =>
            await context.db.insert("connectorDefinitions", {
                capabilities: [],
                category: "dev",
                description: "d",
                isBuiltIn: true,
                isPremium: false,
                mcpProtocol: "http",
                mcpWorkerUrl: `https://mcp.example.com/${slug}`,
                name,
                oauthProvider: slug,
                oauthScopes: [],
                requiresOAuth: extra.requiresOAuth ?? true,
                slug,
                status: extra.status ?? "active",
                toolCategories: [],
            }),
    );

const grant = async (
    definitionId: string,
    userId: string,
    status: "connected" | "disconnected" | "error" | "expired",
    tokenExpiresAt?: number,
): Promise<void> => {
    await harness.run(async (context: any) => {
        await context.db.insert("userConnectors", {
            connectedAt: 1,
            connectorDefinitionId: definitionId,
            // What the stored error says is never read back: a provider's text must not reach the card.
            lastError: "provider said: secret detail",
            oauthClient,
            scopes: [],
            status,
            ...(tokenExpiresAt !== undefined && { tokenExpiresAt }),
            userId,
        });
    });
};

describe("listSignedOutConnectors", () => {
    it("lists a signed-out and a failing connector with their kind, name and slug alone", async () => {
        const [notion, linear] = await Promise.all([definition("notion", "Notion"), definition("linear", "Linear")]);

        await grant(notion, "alice", "expired");
        await grant(linear, "alice", "error", Date.now() - 60_000);

        const listed = await listFor("alice");

        expect(listed).toStrictEqual([
            { kind: "error", name: "Linear", slug: "linear" },
            { kind: "signed_out", name: "Notion", slug: "notion" },
        ]);
        expect(JSON.stringify(listed)).not.toContain("secret detail");
    });

    it("leaves out a failing connector whose token is still good: the next run retries it and may well use it", async () => {
        const [fresh, unknown] = await Promise.all([definition("a", "A"), definition("b", "B")]);

        await grant(fresh, "alice", "error", Date.now() + 3_600_000);
        await grant(unknown, "alice", "error");

        await expect(listFor("alice")).resolves.toStrictEqual([]);
    });

    it("leaves out a connected grant, one the person disconnected, a retired connector and one that signs in without OAuth", async () => {
        const [connected, disconnected, retired, plain] = await Promise.all([
            definition("a", "A"),
            definition("b", "B"),
            definition("c", "C", { status: "deprecated" }),
            definition("d", "D", { requiresOAuth: false }),
        ]);

        await grant(connected, "alice", "connected");
        await grant(disconnected, "alice", "disconnected");
        await grant(retired, "alice", "expired");
        await grant(plain, "alice", "expired");

        await expect(listFor("alice")).resolves.toStrictEqual([]);
    });

    it("reads only the asked person's grants", async () => {
        const notion = await definition("notion", "Notion");

        await grant(notion, "alice", "expired");

        await expect(listFor("bob")).resolves.toStrictEqual([]);
        await expect(listFor("alice")).resolves.toHaveLength(1);
    });
});

describe("listSignedOutServers", () => {
    const WIKI = { enabled: true, name: "Our wiki", protocol: "http" as const, url: "https://notes.example.com/mcp" };

    const servers = async (userId: string, mcpServers: unknown[]): Promise<void> => {
        await harness.run(async (context: any) => await context.db.insert("aiUserPreferences", { mcpServers, userId }));
    };
    const serverGrant = async (
        userId: string,
        status: "connected" | "disconnected" | "error" | "expired",
        server: { name: string; url: string } = WIKI,
        tokenExpiresAt?: number,
    ): Promise<void> => {
        await harness.run(
            async (context: any) =>
                await context.db.insert("mcpServerGrants", {
                    connectedAt: 1,
                    encryptedTokens: "v1:x",
                    hasRefreshToken: false,
                    lastError: "provider said: secret detail",
                    oauthClient,
                    scopes: [],
                    serverName: server.name,
                    serverUrl: server.url,
                    status,
                    ...(tokenExpiresAt !== undefined && { tokenExpiresAt }),
                    userId,
                }),
        );
    };
    const serversOf = async (userId: string): Promise<unknown> =>
        await harness.run(async (context: any) => await context.runQuery(listSignedOutServers, { userId }));
    const signedIn = async (userId: string, name: string): Promise<boolean> =>
        await harness.run(async (context: any) => await isOwnServerSignedIn(context, userId, name));

    it("names the person's own servers that need signing in again, and nothing of the error or the address", async () => {
        const docs = { ...WIKI, name: "Docs", url: "https://docs.example.com/mcp" };

        await servers("alice", [WIKI, docs]);
        await serverGrant("alice", "expired");
        await serverGrant("alice", "connected", docs);

        const listed = await serversOf("alice");

        expect(listed).toStrictEqual([{ kind: "signed_out", name: "Our wiki", slug: "Our wiki", source: "server" }]);
        await expect(serversOf("bob")).resolves.toStrictEqual([]);
        await expect(signedIn("alice", "Our wiki")).resolves.toBe(false);
        await expect(signedIn("alice", "Docs")).resolves.toBe(true);
    });

    it("leaves out a server switched off, one never signed in to, one signed out by the person, and one at another address by now", async () => {
        const off = { ...WIKI, enabled: false, name: "Off" };
        const never = { ...WIKI, name: "Never" };
        const left = { ...WIKI, name: "Left" };
        const moved = { ...WIKI, name: "Moved", url: "https://new.example.com/mcp" };

        await servers("alice", [off, never, left, moved]);
        await serverGrant("alice", "expired", off);
        await serverGrant("alice", "disconnected", left);
        await serverGrant("alice", "expired", { name: "Moved", url: "https://old.example.com/mcp" });
        await expect(serversOf("alice")).resolves.toStrictEqual([]);

        // None of them counts as signed in either: an answer must not resume a call that would fail.
        for (const name of ["Never", "Left", "Moved", "Gone"]) {
            await expect(signedIn("alice", name), name).resolves.toBe(false);
        }
    });

    it("says nothing about a name two servers share", async () => {
        const other = { ...WIKI, url: "https://other.example.com/mcp" };

        await servers("alice", [WIKI, other]);
        await serverGrant("alice", "expired");
        await expect(serversOf("alice")).resolves.toStrictEqual([]);
        await expect(signedIn("alice", "Our wiki")).resolves.toBe(false);
    });
});
