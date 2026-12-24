/**
 * A saved MCP server that is removed, renamed or re-pointed takes its own OAuth client (and the secret in it) with it; a refused save deletes nothing.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateAIUserPreferences } from "./functions";
import { schemaWithShardedTables } from "../lib/test-schema";

const USER = "user-oauth-clients";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

// `userSettings` is audited; its trigger writes a `.global()` table the harness cannot hold.
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const URL = "https://files.example/mcp";
const SERVER = { enabled: true, name: "Files", protocol: "http", url: URL };
const OTHER = { enabled: true, name: "Other", protocol: "http", url: "https://other.example/mcp" };

const asUser = () => harness.withIdentity({ userId: USER } as never);
const saveServers = async (mcpServers: unknown[]) => await asUser().mutation(updateAIUserPreferences as never, { mcpServers } as never);
const clientNames = async (): Promise<string[]> =>
    await harness.run(async (ctx: any) => {
        const rows = await ctx.db.query("mcpOAuthClients").collect();

        return rows.map((row: { serverName: string }) => row.serverName).toSorted((a: string, b: string) => a.localeCompare(b));
    });
const keepClient = async (serverName: string, serverUrl: string) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("mcpOAuthClients", {
                clientId: "c",
                createdAt: 1,
                encryptedClientSecret: "c1:x",
                serverName,
                serverUrl,
                updatedAt: 1,
                userId: USER,
            }),
    );

beforeEach(() => {
    harness = lunoraTest(schemaWithShardedTables([]) as never);
});

afterEach(() => {
    harness.close();
});

describe("OAuth clients in the saved MCP server list", () => {
    it("drops the client of a server that was removed, renamed or re-pointed, and keeps the others", async () => {
        await saveServers([SERVER, OTHER]);
        await keepClient("Files", URL);
        await keepClient("Other", OTHER.url);

        await saveServers([SERVER, OTHER]);
        expect(await clientNames()).toStrictEqual(["Files", "Other"]);

        await saveServers([SERVER, { ...OTHER, url: "https://moved.example/mcp" }]);
        expect(await clientNames()).toStrictEqual(["Files"]);

        await saveServers([{ ...SERVER, name: "Renamed" }]);
        expect(await clientNames()).toStrictEqual([]);
    });

    it("leaves the clients alone when the save does not touch the server list", async () => {
        await saveServers([SERVER]);
        await keepClient("Files", URL);

        await asUser().mutation(updateAIUserPreferences as never, { autoApproveLowRisk: true } as never);
        expect(await clientNames()).toStrictEqual(["Files"]);
    });
});
