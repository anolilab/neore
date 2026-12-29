/**
 * A saved MCP server that is removed takes its quick-check trust with it, so adding the same name and url again starts untrusted.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signedIn } from "../../test/signed-in";
import { mcpTrustId } from "../chat/lib/low-risk-trust";
import { updateAIUserPreferences } from "./functions";
import { schemaWithShardedTables } from "../lib/test-schema";

const USER = "user-trusted-servers";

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

/** The person on a live web sign-in of their own: no other may add or change a server (`preferences-mcp-servers.test.ts`). */
const asUser = () => signedIn(harness, USER);
const saveServers = async (mcpServers: unknown[]) => await asUser().mutation(updateAIUserPreferences as never, { mcpServers } as never);
const trusted = async (): Promise<string[] | undefined> =>
    await harness.run(async (ctx: any) => {
        const row = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q: any) => q.eq("userId", USER))
            .unique();

        return row?.lowRiskTrustedServers;
    });

beforeEach(() => {
    harness = lunoraTest(schemaWithShardedTables([]) as never);
});

afterEach(() => {
    harness.close();
});

describe("trusted servers in the saved MCP server list", () => {
    it("drops the trust of a server that was removed, so adding it again starts untrusted, and keeps a connector's", async () => {
        await saveServers([SERVER]);
        await harness.run(async (ctx: any) => {
            const row = await ctx.db
                .query("aiUserPreferences")
                .withIndex("by_userId", (q: any) => q.eq("userId", USER))
                .unique();

            await ctx.db.patch("aiUserPreferences", row._id, { lowRiskTrustedServers: [mcpTrustId("Files", URL), "connector:notion"] });
        });

        await saveServers([SERVER]);
        expect(await trusted()).toStrictEqual([mcpTrustId("Files", URL), "connector:notion"]);

        await saveServers([]);
        await saveServers([SERVER]);

        expect(await trusted()).toStrictEqual(["connector:notion"]);
    });
});

describe("an address that carries a login in the saved MCP server list", () => {
    const WITH_LOGIN = { enabled: true, name: "Files", protocol: "http", url: "https://user:secret@files.example/mcp" }; // secret-scanner:allow

    const storedServers = async (): Promise<{ name: string; url: string }[]> =>
        await harness.run(async (ctx: any) => {
            const row = await ctx.db
                .query("aiUserPreferences")
                .withIndex("by_userId", (q: any) => q.eq("userId", USER))
                .unique();

            return row?.mcpServers ?? [];
        });

    it("refuses a new server whose address carries a login, and stores nothing", async () => {
        await expect(saveServers([WITH_LOGIN])).rejects.toThrow("Put credentials in a header");
        expect(await storedServers()).toStrictEqual([]);
    });

    it("refuses a saved server whose address was changed to one with a login", async () => {
        await saveServers([SERVER]);

        await expect(saveServers([{ ...SERVER, url: WITH_LOGIN.url }])).rejects.toThrow("Put credentials in a header");
        const stored = await storedServers();

        expect(stored.map((server) => server.url)).toStrictEqual([URL]);
    });

    it("does not block another save when a server already saved that way stays as it is", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("aiUserPreferences", { mcpServers: [WITH_LOGIN], userId: USER });
        });

        await saveServers([WITH_LOGIN, { ...SERVER, name: "Other", url: "https://other.example/mcp" }]);

        const stored = await storedServers();

        expect(stored.map((server) => server.name)).toStrictEqual(["Files", "Other"]);
    });
});
