/**
 * Starting a sign-in to one of the person's own MCP servers: which server is meant, and which confirmed trust counts. The flow itself
 * (discovery, client, state) is `lib/begin-flow.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import { internalQuery } from "../_generated/server";
import schema from "../schema";

const registry = vi.hoisted(() => new Map<string, unknown>());
const begun = vi.hoisted(() => [] as { returnTo?: string; target: { url: string }; trustedAuthorizationServerHosts: string[] }[]);

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("./lib/begin-flow", () => {
    return {
        beginOAuthFlow: async (_ctx: unknown, options: (typeof begun)[number]) => {
            begun.push(options);

            return { kind: "redirect", url: "https://login.example/authorize" };
        },
    };
});

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, id: userId, isAdmin: false, userId } : null;
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const { startMcpServerOAuth } = await import("./mcp-servers");

const wiki = (url: string, enabled = true) => {
    return { enabled, name: "Wiki", protocol: "http", url };
};
let servers: unknown[];
let harness: ReturnType<typeof lunoraTest>;

const start = async (args: Record<string, unknown> = {}) =>
    await harness.withIdentity({ userId: "owner" } as never).action(startMcpServerOAuth as never, { serverName: "Wiki", ...args } as never);

beforeAll(() => {
    // Only the reads of the start: the caller's servers, their grants and a client of their own.
    registry.set(
        "auth_functions:getMCPServersQuery",
        internalQuery.input({} as never).query(async () => servers as never),
    );
    registry.set(
        "connectors_store:listMcpServerGrants",
        internalQuery.input({} as never).query(async () => [] as never),
    );
    registry.set(
        "connectors_mcp_oauth_clients:getOwnClientForSignIn",
        internalQuery.input({} as never).query(async () => null as never),
    );
});

beforeEach(() => {
    begun.length = 0;
    servers = [wiki("https://a.example/mcp")];
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("startMcpServerOAuth", () => {
    it("comes back to the chat it started from, and to no other address", async () => {
        await start({ returnTo: "/chat/abc" });
        expect(begun[0]).toMatchObject({ returnTo: "/chat/abc", target: { url: "https://a.example/mcp" } });

        for (const returnTo of ["https://evil.example", "//evil.example", "/dashboard", "/chat/a?x=1"]) {
            await expect(start({ returnTo }), returnTo).rejects.toThrow("Invalid return address");
        }
    });

    it("counts a confirmed trust only for the server it was shown for", async () => {
        const trustAuthorizationServerHosts = ["login.corp.example"];

        await start({ trustAuthorizationServerHosts, trustedForServerHost: "a.example" });
        expect(begun.at(-1)?.trustedAuthorizationServerHosts).toStrictEqual(trustAuthorizationServerHosts);

        // Re-pointed while the question was open: it is asked again for the new address.
        servers = [wiki("https://b.example/mcp")];
        await start({ trustAuthorizationServerHosts, trustedForServerHost: "a.example" });
        expect(begun.at(-1)?.trustedAuthorizationServerHosts).toStrictEqual([]);
    });

    it("signs in to neither of two servers with one name, one switched off included", async () => {
        servers = [wiki("https://a.example/mcp"), wiki("https://b.example/mcp", false)];
        await expect(start()).rejects.toThrow("Two of your MCP servers have this name");
        expect(begun).toStrictEqual([]);
    });
});
