/**
 * The Worker's one access check, driven through `fetch` over a real SQLite: a token whose session has ended is nobody, and a
 * member an organization refuses gets a 403 on every way in, except for the procedure that says why.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1 } from "../test/sqlite-d1";
import server from "./server";

const { apiKeyIdentity, extended, fakeApp, session } = vi.hoisted(() => {
    return {
        apiKeyIdentity: { current: null as null | { authMethod: string; userId: string } },
        extended: { options: undefined as undefined | ((env: unknown, derived: unknown) => { resolveIdentity: (request: Request) => Promise<unknown> }) },
        fakeApp: {
            fetch: vi.fn(async (_request: Request) => new Response(null, { status: 204 })),
            getAuth: vi.fn(async () => {
                return {
                    api: {
                        getJwks: async () => {
                            return { keys: [] };
                        },
                        getSession: async () => session.current,
                    },
                };
            }),
            scheduled: vi.fn(async () => {}),
            ShardDO: vi.fn(),
        },
        session: { current: null as null | { session: { id: string }; user: { id: string } } },
    };
});

vi.mock("../lunora/http.js", () => {
    return { default: {}, getAllowedOrigins: () => () => null };
});
vi.mock("../lunora/auth.js", () => {
    return { adoptAuth: () => {} };
});
vi.mock("@lunora/auth", () => {
    return { d1Executor: () => {}, handleAuthRequest: async () => undefined };
});
vi.mock("../lunora/public-api/identity.js", () => {
    return { isPublicApiPath: (path: string) => path.startsWith("/api/v1"), resolveApiKeyIdentity: async () => apiKeyIdentity.current };
});
vi.mock("../lunora/_generated/workflows.js", () => {
    return {};
});
vi.mock("../lunora/auth/lib/ensure-global-tables.js", () => {
    return { ensureGlobalTables: async () => {} };
});
vi.mock("../lunora/_generated/app.js", () => {
    const builder: Record<string, unknown> = new Proxy(
        {},
        {
            get: (_target, key) => {
                if (key === "build") {
                    return () => fakeApp;
                }

                return (argument: never) => {
                    if (key === "extend") {
                        extended.options = argument;
                    }

                    return builder;
                };
            },
        },
    );

    return { defineApp: () => builder };
});

const worker = server as unknown as { fetch: (request: Request, env: unknown, context: unknown) => Promise<Response> };
const context = { passThroughOnException: () => {}, waitUntil: () => {} };

const DDL = `
CREATE TABLE "user" ("id" TEXT PRIMARY KEY, "banned" INTEGER, "banExpires" REAL, "banReason" TEXT, "twoFactorEnabled" INTEGER);
CREATE TABLE "session" ("id" TEXT PRIMARY KEY, "userId" TEXT, "expiresAt" REAL, "impersonatedBy" TEXT, "signInMethod" TEXT, "secondFactorKind" TEXT);
CREATE TABLE "member" ("id" TEXT PRIMARY KEY, "userId" TEXT, "organizationId" TEXT);
CREATE TABLE "organization" ("id" TEXT PRIMARY KEY, "name" TEXT);
CREATE TABLE "organizationSecurity" ("_id" TEXT PRIMARY KEY, "organizationId" TEXT, "signInRule" TEXT);
CREATE TABLE "passkey" ("id" TEXT PRIMARY KEY, "userId" TEXT);
CREATE TABLE "account" ("id" TEXT PRIMARY KEY, "userId" TEXT, "providerId" TEXT);
INSERT INTO "user" ("id") VALUES ('u1');
INSERT INTO "session" ("id", "userId", "expiresAt") VALUES ('s1', 'u1', 9999999999999);
INSERT INTO "organization" VALUES ('org-1', 'Acme');
INSERT INTO "organizationSecurity" VALUES ('r1', 'org-1', 'strong');
`;

describe("the Worker's access check", () => {
    let database: ReturnType<typeof createSqliteD1>;
    let env: { DB: unknown; PUBLIC_ORIGIN: string };

    const call = async (path: string, body?: unknown) =>
        await worker.fetch(
            new Request(`http://x${path}`, {
                headers: { cookie: "session=1" },
                ...(body !== undefined && { body: JSON.stringify(body), method: "POST" }),
            }),
            env,
            context,
        );

    beforeEach(() => {
        vi.clearAllMocks();
        apiKeyIdentity.current = null;
        session.current = { session: { id: "s1" }, user: { id: "u1" } };
        database = createSqliteD1(DDL);
        env = { DB: database, PUBLIC_ORIGIN: "http://x" };
    });

    const refuse = () => {
        database.sqlite.exec(`INSERT INTO "member" VALUES ('m1', 'u1', 'org-1')`);
    };

    it("lets a member of no organization with a rule through", async () => {
        await expect(call("/_lunora/rpc", { functionPath: "agent_threads:listThreads" })).resolves.toMatchObject({ status: 204 });
    });

    it.each([
        ["an RPC", "/_lunora/rpc", { functionPath: "agent_threads:listThreads" }],
        [
            "a batch with one closed call",
            "/_lunora/rpc-batch",
            { calls: [{ functionPath: "organization_security_functions:getMySignInStanding" }, { functionPath: "x:y" }] },
        ],
        ["the live-query socket", "/_lunora/ws", undefined],
        ["a socket ticket", "/_lunora/ws-ticket", {}],
    ])("refuses %s with a 403 the app can tell from a sign-out", async (_name, path, body) => {
        refuse();

        const response = await call(path, body);

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: { code: "ORGANIZATION_ACCESS_REFUSED", message: expect.stringContaining("Acme") } });
        expect(fakeApp.fetch).not.toHaveBeenCalled();
    });

    it("lets a refused caller ask why", async () => {
        refuse();

        await expect(call("/_lunora/rpc", { functionPath: "organization_security_functions:getMySignInStanding" })).resolves.toMatchObject({ status: 204 });
        expect(fakeApp.fetch).toHaveBeenCalledTimes(1);
    });

    it("refuses an API key of an account that could not pass, in the public API's own shape", async () => {
        refuse();
        apiKeyIdentity.current = { authMethod: "api_key", userId: "u1" };

        const response = await call("/api/v1/threads");

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("Acme") } });

        database.sqlite.exec(`UPDATE "user" SET "twoFactorEnabled" = 1`);
        await expect(call("/api/v1/threads")).resolves.toMatchObject({ status: 204 });
    });

    it("refuses any other HTTP route when the runtime asks who the caller is", async () => {
        refuse();

        const { resolveIdentity } = extended.options!(env, {});

        await expect(resolveIdentity(new Request("http://x/uploads", { headers: { cookie: "session=1" } }))).rejects.toMatchObject({
            code: "ORGANIZATION_ACCESS_REFUSED",
            status: 403,
        });
    });

    it("answers a token whose session has ended as nobody", async () => {
        database.sqlite.exec(`DELETE FROM "session"`);

        const { resolveIdentity } = extended.options!(env, {});

        await expect(resolveIdentity(new Request("http://x/uploads", { headers: { cookie: "session=1" } }))).resolves.toBeNull();
        await expect(call("/_lunora/ws-ticket", {})).resolves.toMatchObject({ status: 401 });
    });

    it("refuses a suspended account everywhere", async () => {
        database.sqlite.exec(`UPDATE "user" SET "banned" = 1`);

        await expect(call("/_lunora/rpc", { functionPath: "organization_security_functions:getMySignInStanding" })).resolves.toMatchObject({ status: 204 });
        await expect(call("/_lunora/rpc", { functionPath: "agent_threads:listThreads" })).resolves.toMatchObject({ status: 403 });
        await expect(call("/_lunora/ws")).resolves.toMatchObject({ status: 403 });
    });

    it("answers 503, never a refusal or a pass, when the rows cannot be read", async () => {
        database.sqlite.exec(`DROP TABLE "organizationSecurity"`);

        await expect(call("/_lunora/rpc", { functionPath: "agent_threads:listThreads" })).resolves.toMatchObject({ status: 503 });
        await expect(call("/_lunora/ws-ticket", {})).resolves.toMatchObject({ status: 503 });
        expect(fakeApp.fetch).not.toHaveBeenCalled();
    });
});
