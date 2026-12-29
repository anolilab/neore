/**
 * A saved MCP server that is removed, renamed or re-pointed takes its own OAuth client (and the secret in it) and the allows given for its tools
 * with it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serverToolDescriptors } from "../chat/lib/tool-permissions";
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

describe("allows for the tools of the saved MCP servers", () => {
    const keyFor = async (server: { name: string; url: string }) => (await serverToolDescriptors(server))("write").key;
    const allowsOf = async (): Promise<unknown> =>
        await harness.run(async (ctx: any) => {
            const [row] = await ctx.db.query("aiUserPreferences").collect();

            return { grants: row.toolPermissionGrants, modes: row.toolPermissions };
        });

    it.each([
        ["re-pointed", [{ ...SERVER, url: "https://moved.example/mcp" }, OTHER]],
        ["renamed", [{ ...SERVER, name: "Renamed" }, OTHER]],
        ["removed", [OTHER]],
    ])("ends the allows of a server that was %s, also for when it is saved as before, and keeps the rest", async (_change, changed) => {
        const files = await keyFor(SERVER);
        const other = await keyFor(OTHER);
        const kept = { "builtin:weather": "auto", "mcp:Files:delete": "off", [other]: "auto" };

        await saveServers([SERVER, OTHER]);
        await harness.run(async (ctx: any) => {
            const [row] = await ctx.db.query("aiUserPreferences").collect();

            await ctx.db.patch("aiUserPreferences", row._id, {
                toolPermissionGrants: { [files]: 1, [other]: 1 },
                toolPermissions: { ...kept, [files]: "auto" },
            });
        });

        await saveServers([{ ...SERVER, enabled: false }, OTHER]);
        expect(await allowsOf()).toStrictEqual({ grants: { [files]: 1, [other]: 1 }, modes: { ...kept, [files]: "auto" } });

        // The answer names what the person's tasks and triggers go without from now on.
        expect(await saveServers(changed)).toStrictEqual({ endedAllows: ["write"] });
        expect(await saveServers([SERVER, OTHER])).toStrictEqual({ endedAllows: [] });
        expect(await allowsOf()).toStrictEqual({ grants: { [other]: 1 }, modes: kept });
    });

    it("names only the allows of the servers this save moved, and each tool once", async () => {
        const files = await keyFor(SERVER);
        const other = await keyFor(OTHER);
        const stray = await keyFor({ name: "Gone", url: "https://gone.example/mcp" });

        await saveServers([SERVER, OTHER]);
        // An allow left behind by a server that was not in the list this save replaces.
        await harness.run(async (ctx: any) => {
            const [row] = await ctx.db.query("aiUserPreferences").collect();

            await ctx.db.patch("aiUserPreferences", row._id, { toolPermissions: { [files]: "auto", [other]: "auto", [stray]: "auto" } });
        });

        // Editing another server says nothing of the stray allow, which the save still drops.
        expect(await saveServers([SERVER, { ...OTHER, enabled: false }])).toStrictEqual({ endedAllows: [] });
        expect(await allowsOf()).toStrictEqual({ grants: undefined, modes: { [files]: "auto", [other]: "auto" } });

        // Two servers that lose a tool of one name are told as one tool.
        expect(await saveServers([])).toStrictEqual({ endedAllows: ["write"] });
    });

    it("does not name an allow that never counted: one for a tool that sends or pays", async () => {
        const { key } = (await serverToolDescriptors(SERVER))("send_email");

        await saveServers([SERVER]);
        await harness.run(async (ctx: any) => {
            const [row] = await ctx.db.query("aiUserPreferences").collect();

            await ctx.db.patch("aiUserPreferences", row._id, { toolPermissions: { [key]: "auto" } });
        });

        expect(await saveServers([])).toStrictEqual({ endedAllows: [] });
        expect(await allowsOf()).toMatchObject({ modes: {} });
    });

    it("keeps Ask and Off for a renamed server under its new name, and those of a server whose name starts with the old one", async () => {
        const work = { ...OTHER, name: "Files: work" };

        await saveServers([SERVER, work]);
        await harness.run(async (ctx: any) => {
            const [row] = await ctx.db.query("aiUserPreferences").collect();

            await ctx.db.patch("aiUserPreferences", row._id, {
                toolPermissions: { "mcp:Files:delete": "off", "mcp:Files: work:read": "off", "mcp:Files:write": "ask", "mcp:Renamed:write": "off" },
            });
        });
        await saveServers([{ ...SERVER, name: "Renamed", url: "https://moved.example/mcp" }, work]);

        expect(await allowsOf()).toMatchObject({
            modes: { "mcp:Files: work:read": "off", "mcp:Renamed:delete": "off", "mcp:Renamed:write": "off" },
        });
        expect(Object.keys(((await allowsOf()) as { modes: object }).modes)).not.toContain("mcp:Files:delete");
    });
});
