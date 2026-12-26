/** `/scim/v2` as a directory calls it, over the harness's database: who may join, and that a closed person is out of everything. */
import { lunoraTest } from "@lunora/testing";
import type { HttpActionCtx } from "lunorash/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { sha256Hex } from "../lib/crypto";
import schema from "../schema";
import { isAccountClosed, judgeAccount } from "../organization-security/access-rows";
import { listDirectoryRecordsForExport } from "../organization-security/audit-gdpr";
import { createScimToken, disconnectScim, getScim } from "./functions";
import { createScimRouter } from "./http";
import { authenticate } from "./store";

const ORG = "org-1";
const RIVAL = "org-2";
const OWNER = "owner";
const ADA = "ada";
const SESSION = "s-owner";

const { flag, jobs, sessionFrom, sessions } = vi.hoisted(() => {
    const sessionByUser = new Map<string, { id: string; role: string }>();

    return {
        flag: { on: true },
        jobs: [] as { args: Record<string, unknown>; shardKey?: string; target: string }[],
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: sessionByUser.get(userId) ?? null, email: `${userId}@acme.com`, isAdmin: false, name: userId, userId } : null;
        },
        sessions: sessionByUser,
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
const registry = vi.hoisted(() => new Map<string, unknown>());
const env = vi.hoisted(() => {
    return { CREEM_API_KEY: "creem_key", CREEM_PRODUCT_TEAM: "prod_team", CREEM_PRODUCT_TEAM_YEARLY: "", CREEM_YEARLY_CHECKOUT: "", TEAM_PLAN_LIMITS: false };
});

// Getters, so a test can flip a setting after the module has imported it.
vi.mock("../env", async (importOriginal) => {
    const original = await importOriginal<typeof import("../env")>();

    return Object.defineProperties(
        { ...original },
        Object.fromEntries(Object.keys(env).map((key) => [key, { enumerable: true, get: () => env[key as keyof typeof env] }])),
    );
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../lib/feature-flag", () => {
    return { readFeatureFlag: async () => flag.on };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/job-queue")>()),
        enqueueJob: async (target: unknown, args: Record<string, unknown>, options: { shardKey?: string } = {}) => {
            const [name = "unknown"] = [...registry].find(([, value]) => value === target) ?? [];

            jobs.push({ args, target: name, ...(options.shardKey && { shardKey: options.shardKey }) });
        },
    };
});

const DEACTIVATE = { Operations: [{ op: "replace", value: { active: false } }], schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"] };
const ACTIVATE = { Operations: [{ op: "Replace", path: "active", value: "True" }], schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"] };

describe("user provisioning", () => {
    let t: ReturnType<typeof lunoraTest>;
    let token: string;
    let router: ReturnType<typeof createScimRouter>;

    beforeAll(async () => {
        registerModule(registry, "scim_store", await import("./store"));
        registerModule(registry, "scim_functions", await import("./functions"));
        registerModule(registry, "auth_account_access", await import("../auth/account-access"));
        registerModule(registry, "chat_pause_scope", await import("../chat/pause-scope"));
        registerModule(registry, "devices_closed_account", await import("../devices/closed-account"));
        registerModule(registry, "lib_rate_limiter_mutations", {});
        router = createScimRouter();
    });

    const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await t.run(work as never)) as T;
    const rows = async (table: string): Promise<Record<string, unknown>[]> => {
        const result = await run(async (ctx) => await ctx.db[table].findMany({ where: {} }));

        return result.page;
    };
    const as = (userId: string) => t.withIdentity({ sessionId: `s-${userId}`, userId } as never);

    /** The context the Worker hands a route: only what the routes use of it. */
    const httpContext = {
        runMutation: async (reference: unknown, args: Record<string, unknown>) =>
            "identifier" in args ? { ok: true } : await run(async (ctx) => await ctx.runMutation(reference, args)),
        runQuery: async (reference: unknown, args: Record<string, unknown>) => await run(async (ctx) => await ctx.runQuery(reference, args)),
    } as unknown as HttpActionCtx;

    const call = async (method: string, path: string, body?: object, bearer = token): Promise<{ body: any; status: number }> => {
        const { Hono } = await import("hono");
        const app = new Hono<{ Variables: { lunora: HttpActionCtx } }>();

        app.use(async (c, next) => {
            c.set("lunora", httpContext);
            await next();
        });
        app.route("/scim/v2", router);

        const response = await app.request(`/scim/v2${path}`, {
            headers: { authorization: `Bearer ${bearer}`, "content-type": "application/scim+json" },
            method,
            ...(body && { body: JSON.stringify(body) }),
        });
        const text = await response.text();

        return { body: text === "" ? null : JSON.parse(text), status: response.status };
    };

    const provision = async (address: string, fields: object = {}): Promise<string> => {
        const { body, status } = await call("POST", "/Users", { active: true, displayName: "Ada", externalId: `x-${address}`, userName: address, ...fields });

        expect(status).toBe(201);

        return body.id as string;
    };

    const addUser = async (id: string, organizationId?: string, role = "member") => {
        await run(async (ctx) => {
            const at = { createdAt: 1, updatedAt: 1 };

            await ctx.db.insert("user", { _id: id, email: `${id}@acme.com`, emailVerified: true, name: id, ...at }, { allowExplicitId: true });
            await ctx.db.insert(
                "session",
                { _id: `s-${id}`, authenticatedAt: Date.now(), expiresAt: Date.now() + 3_600_000, token: `t-${id}`, userId: id, ...at },
                { allowExplicitId: true },
            );

            if (organizationId) {
                await ctx.db.insert("member", { createdAt: 1, organizationId, role, userId: id });
            }
        });
    };

    const connect = async (): Promise<string> => {
        const result = (await as(OWNER).action(createScimToken as never, { organizationId: ORG } as never)) as { token: string };

        return result.token;
    };

    beforeEach(async () => {
        env.TEAM_PLAN_LIMITS = false;
        flag.on = true;
        jobs.length = 0;
        sessions.clear();
        sessions.set(OWNER, { id: ORG, role: "owner" });
        sessions.set(ADA, { id: ORG, role: "member" });
        t = lunoraTest(schema);
        await run(async (ctx) => {
            for (const [id, domain] of [
                [ORG, "acme.com"],
                [RIVAL, "rival.com"],
            ]) {
                await ctx.db.insert("organization", { _id: id, createdAt: 1, name: id, slug: id }, { allowExplicitId: true });
                await ctx.db.insert("organizationDomains", { createdAt: 1, domain, organizationId: id, token: "t", verifiedDomain: domain });
            }
        });
        await addUser(OWNER, ORG, "owner");
        await addUser(ADA, ORG);
        token = await connect();
    });

    describe("the token", () => {
        it("is stored by its hash, and a new one ends the one before", async () => {
            expect(JSON.stringify(await rows("scimTokens"))).not.toContain(token);
            await expect(call("GET", "/Users")).resolves.toMatchObject({ status: 200 });

            const old = token;

            token = await connect();
            await expect(call("GET", "/Users", undefined, old)).resolves.toMatchObject({ body: { status: "401" }, status: 401 });
            await expect(call("GET", "/Users")).resolves.toMatchObject({ status: 200 });
        });

        it.each(["", "scim_wrong", "nk_a-key-of-the-public-api"])("refuses %j", async (bearer) => {
            await expect(call("GET", "/ServiceProviderConfig", undefined, bearer)).resolves.toMatchObject({ status: 401 });
        });

        it("is not looked up any more for a caller whose failures have used up the count, and a valid one uses none", async () => {
            const attempt = async (guess: string) =>
                await run(async (ctx) => await ctx.runMutation(authenticate, { caller: "192.0.2.1", tokenHash: await sha256Hex(guess) }));

            for (let index = 0; index < 130; index += 1) {
                await expect(attempt(token)).resolves.toStrictEqual({ connection: { connectedAt: expect.any(Number), organizationId: ORG } });
            }

            const answers: unknown[] = [];

            for (let index = 0; index < 130; index += 1) {
                answers.push(await attempt(`guess-${index}`));
            }

            expect(answers[0]).toStrictEqual({ refusal: "unknown" });
            expect(answers.at(-1)).toStrictEqual({ refusal: "limited" });
            await expect(attempt(token)).resolves.toStrictEqual({ refusal: "limited" });
        });

        it("is an owner's to make, from a recent sign-in of theirs, with the feature and a proved domain", async () => {
            await expect(as(ADA).action(createScimToken as never, { organizationId: ORG } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });

            flag.on = false;
            await expect(connect()).rejects.toMatchObject({ code: "FORBIDDEN" });
            flag.on = true;

            await run(async (ctx) => await ctx.db.patch("session", SESSION, { authenticatedAt: Date.now() - 16 * 60_000 }));
            await expect(connect()).rejects.toMatchObject({ data: { code: "FRESH_SIGN_IN_REQUIRED" } });
            await run(async (ctx) => await ctx.db.patch("session", SESSION, { secondFactorAt: Date.now() }));
            await expect(connect()).resolves.toContain("scim_");

            await run(async (ctx) => {
                const { page } = await ctx.db.organizationDomains.findMany({ where: { organizationId: ORG } });

                await ctx.db.delete("organizationDomains", page[0]._id);
            });
            await expect(connect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
        });
    });

    describe("people", () => {
        it("are created, found, changed and listed as a directory does it", async () => {
            const id = await provision("new@acme.com");

            await expect(call("GET", `/Users/${id}`)).resolves.toMatchObject({
                body: { active: true, displayName: "Ada", userName: "new@acme.com" },
                status: 200,
            });
            await expect(call("GET", `/Users?filter=${encodeURIComponent('userName eq "NEW@acme.com"')}`)).resolves.toMatchObject({
                body: { Resources: [{ id }], totalResults: 1 },
            });
            await expect(call("GET", `/Users?filter=${encodeURIComponent('externalId eq "nobody"')}`)).resolves.toMatchObject({ body: { totalResults: 0 } });
            await expect(call("PUT", `/Users/${id}`, { active: true, displayName: "Ada King", userName: "new@acme.com" })).resolves.toMatchObject({
                body: { displayName: "Ada King" },
                status: 200,
            });
            await expect(call("GET", `/Users/${id}`)).resolves.not.toHaveProperty("body.externalId");

            await provision("second@acme.com");
            await expect(call("GET", "/Users?startIndex=2&count=1")).resolves.toMatchObject({
                body: { itemsPerPage: 1, Resources: [{ userName: "second@acme.com" }], startIndex: 2, totalResults: 2 },
            });
            // No account and no membership begin here.
            await expect(rows("member")).resolves.toHaveLength(2);
            await expect(rows("user")).resolves.toHaveLength(2);
        });

        it("are of the organization's own domains, each once", async () => {
            await expect(call("POST", "/Users", { userName: "x@rival.com" })).resolves.toMatchObject({ body: { scimType: "invalidValue" }, status: 400 });
            await expect(call("POST", "/Users", { userName: "x@gmail.com" })).resolves.toMatchObject({ status: 400 });

            const id = await provision("new@acme.com");

            await expect(call("POST", "/Users", { userName: "New@acme.com" })).resolves.toMatchObject({ body: { scimType: "uniqueness" }, status: 409 });
            await expect(call("PUT", `/Users/${id}`, { userName: "x@rival.com" })).resolves.toMatchObject({ status: 400 });
        });

        it("are another organization's to nobody but it", async () => {
            const id = await provision("new@acme.com");

            sessions.set(ADA, { id: RIVAL, role: "owner" });
            await run(async (ctx) => await ctx.db.insert("member", { createdAt: 1, organizationId: RIVAL, role: "owner", userId: ADA }));

            const rival = (await as(ADA).action(createScimToken as never, { organizationId: RIVAL } as never)) as { token: string };

            for (const [method, body] of [
                ["GET", undefined],
                ["PATCH", DEACTIVATE],
                ["PUT", { userName: "new@acme.com" }],
                ["DELETE", undefined],
            ] as const) {
                await expect(call(method, `/Users/${id}`, body, rival.token)).resolves.toMatchObject({ status: 404 });
            }

            await expect(call("GET", "/Users", undefined, rival.token)).resolves.toMatchObject({ body: { totalResults: 0 } });
        });
    });

    describe("while joining needs the Team plan", () => {
        const tier = async (baseTier?: string) => await run(async (ctx) => await ctx.db.patch("organization", ORG, { baseTier: baseTier ?? (null as never) }));
        const verdict = async () => await run(async (ctx) => await judgeAccount(ctx, ADA));
        const closeAda = async (): Promise<string> => {
            const id = await provision("ada@acme.com");

            await expect(call("PATCH", `/Users/${id}`, DEACTIVATE)).resolves.toMatchObject({ status: 200 });
            await expect(verdict()).resolves.toMatchObject({ status: "refused" });

            return id;
        };

        beforeEach(() => {
            env.TEAM_PLAN_LIMITS = true;
        });

        it.each([undefined, "free"])(
            "lets a directory create, deactivate and reactivate on tier %s: the account opens, the membership does not",
            async (baseTier) => {
                await tier(baseTier);

                const id = await closeAda();

                await expect(rows("member")).resolves.toMatchObject([{ userId: OWNER }]);
                await expect(call("PATCH", `/Users/${id}`, ACTIVATE)).resolves.toMatchObject({ body: { active: true }, status: 200 });
                await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
                await expect(run(async (ctx) => await isAccountClosed(ctx, ADA))).resolves.toBe(false);
                await expect(rows("member")).resolves.toMatchObject([{ userId: OWNER }]);
                await expect(rows("scimUsers")).resolves.toMatchObject([{ active: true }]);
            },
        );

        it.each(["pro", "enterprise"])("brings the membership back as well on %s", async (baseTier) => {
            await tier(baseTier);

            const id = await closeAda();

            await expect(call("PATCH", `/Users/${id}`, ACTIVATE)).resolves.toMatchObject({ status: 200 });
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
            await expect(rows("member")).resolves.toHaveLength(2);
        });

        it("opens the account of a deleted person the directory sends again, without the membership", async () => {
            await tier("free");

            const id = await closeAda();

            await expect(call("DELETE", `/Users/${id}`)).resolves.toMatchObject({ status: expect.toBeOneOf([200, 204]) });
            await expect(call("POST", "/Users", { active: true, userName: "ada@acme.com" })).resolves.toMatchObject({ status: 201 });
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
            await expect(rows("member")).resolves.toMatchObject([{ userId: OWNER }]);
        });

        it("takes a new person at any time, and a deactivation, a deletion or a change of a name on free", async () => {
            await tier("pro");

            const ada = await provision("ada@acme.com");
            const other = await provision("other@acme.com");

            await tier("free");
            await expect(call("POST", "/Users", { active: true, userName: "new@acme.com" })).resolves.toMatchObject({ status: 201 });
            await expect(call("POST", "/Users", { active: false, userName: "gone@acme.com" })).resolves.toMatchObject({ status: 201 });
            await expect(call("PUT", `/Users/${other}`, { active: true, displayName: "Other", userName: "other@acme.com" })).resolves.toMatchObject({
                status: 200,
            });
            await expect(call("PATCH", `/Users/${ada}`, DEACTIVATE)).resolves.toMatchObject({ status: 200 });
            await expect(rows("member")).resolves.toMatchObject([{ userId: OWNER }]);
            await expect(run(async (ctx) => await isAccountClosed(ctx, ADA))).resolves.toBe(true);
            await expect(call("DELETE", `/Users/${other}`)).resolves.toMatchObject({ status: expect.toBeOneOf([200, 204]) });
        });
    });

    describe("closing a member's access", () => {
        const verdict = async () => await run(async (ctx) => await judgeAccount(ctx, ADA));

        it.each([
            ["deactivated", async (id: string) => await call("PATCH", `/Users/${id}`, DEACTIVATE)],
            ["replaced as inactive", async (id: string) => await call("PUT", `/Users/${id}`, { active: false, userName: "ada@acme.com" })],
            ["deleted", async (id: string) => await call("DELETE", `/Users/${id}`)],
        ])("ends the membership and refuses the account when the person is %s", async (_name, close) => {
            const id = await provision("ada@acme.com");

            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
            await expect(close(id)).resolves.toMatchObject({ status: expect.toBeOneOf([200, 204]) });

            await expect(rows("member")).resolves.toMatchObject([{ userId: OWNER }]);
            await expect(rows("organizationExclusions")).resolves.toMatchObject([{ organizationId: ORG, userId: ADA }]);
            await expect(verdict()).resolves.toMatchObject({ refusals: [{ organizationId: ORG, reason: "closed" }], status: "refused" });
            await expect(run(async (ctx) => await isAccountClosed(ctx, ADA))).resolves.toBe(true);
            await expect(run(async (ctx) => await isAccountClosed(ctx, OWNER))).resolves.toBe(false);
            expect(jobs).toContainEqual(expect.objectContaining({ args: { userId: ADA }, target: "auth_account_access:endCredentials" }));
        });

        it("ends every session and key a page at a time, then the computers, and only while the account is closed", async () => {
            const id = await provision("ada@acme.com");
            const end = async () => await run(async (ctx) => await ctx.runMutation(registry.get("auth_account_access:endCredentials"), { userId: ADA }));

            await run(async (ctx) => {
                for (let index = 0; index < 12; index += 1) {
                    await ctx.db.insert("session", { createdAt: 1, expiresAt: Date.now() + 1e6, token: `x-${String(index)}`, updatedAt: 1, userId: ADA });
                }

                await ctx.db.insert("apikey", { configId: "default", createdAt: 1, key: "hash", referenceId: ADA, updatedAt: 1 });
                await ctx.db.insert("apikey", { configId: "default", createdAt: 1, key: "other", referenceId: OWNER, updatedAt: 1 });
            });

            await end();
            await expect(rows("session")).resolves.toHaveLength(14);

            await call("PATCH", `/Users/${id}`, DEACTIVATE);

            for (let step = 0; step < 5; step += 1) {
                await end();
            }

            await expect(rows("session")).resolves.toMatchObject([{ userId: OWNER }]);
            await expect(rows("apikey")).resolves.toMatchObject([{ referenceId: OWNER }]);
            expect(jobs.at(-1)).toMatchObject({ args: { userId: ADA }, shardKey: ADA, target: "devices_closed_account:removeDevices" });
        });

        it("gives the membership back when the person comes back, also after a deletion", async () => {
            const id = await provision("ada@acme.com");

            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await call("PATCH", `/Users/${id}`, ACTIVATE);
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
            await expect(rows("member")).resolves.toHaveLength(2);
            await expect(rows("organizationExclusions")).resolves.toStrictEqual([]);

            await call("DELETE", `/Users/${id}`);
            await expect(call("GET", `/Users/${id}`)).resolves.toMatchObject({ status: 404 });
            await expect(call("GET", "/Users")).resolves.toMatchObject({ body: { totalResults: 0 } });
            await expect(provision("ada@acme.com")).resolves.toBe(id);
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
        });

        it("touches no account that never joined", async () => {
            await addUser("eve");

            const id = await provision("eve@acme.com");

            await call("DELETE", `/Users/${id}`);
            await expect(run(async (ctx) => await judgeAccount(ctx, "eve"))).resolves.toStrictEqual({ status: "ok" });
            await expect(rows("session")).resolves.toHaveLength(3);
        });

        it("keeps the only owner, and closes one of two", async () => {
            const id = await provision("owner@acme.com");

            await expect(call("PATCH", `/Users/${id}`, DEACTIVATE)).resolves.toMatchObject({ body: { scimType: "mutability" }, status: 400 });
            await expect(call("DELETE", `/Users/${id}`)).resolves.toMatchObject({ status: 400 });
            await expect(call("GET", `/Users/${id}`)).resolves.toMatchObject({ body: { active: true } });

            await addUser("bo", ORG, "owner");
            await expect(call("PATCH", `/Users/${id}`, DEACTIVATE)).resolves.toMatchObject({ body: { active: false }, status: 200 });
        });

        it("never touches an installation administrator, in whatever organization", async () => {
            const id = await provision("ada@acme.com");

            await run(async (ctx) => await ctx.db.patch("user", ADA, { role: "admin" }));
            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await expect(rows("member")).resolves.toHaveLength(2);
            expect(jobs).toStrictEqual([]);
            await run(async (ctx) => await ctx.runMutation(registry.get("auth_account_access:endCredentials"), { userId: ADA }));
            await expect(rows("session")).resolves.toHaveLength(2);
        });

        it("reaches nobody who left the organization since they were let back in", async () => {
            const id = await provision("ada@acme.com");

            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await call("PATCH", `/Users/${id}`, ACTIVATE);
            await run(async (ctx) => {
                const row = await ctx.db.member.findFirst({ where: { userId: ADA } });

                await ctx.db.delete("member", row._id);
            });
            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
        });

        it("ends the membership but no credential once the domain is proved by nobody or by another organization", async () => {
            const id = await provision("ada@acme.com");

            await run(async (ctx) => {
                const { page } = await ctx.db.organizationDomains.findMany({ where: { organizationId: ORG } });

                await ctx.db.patch("organizationDomains", page[0]._id, { verifiedDomain: null });
                await ctx.db.insert("organizationDomains", { createdAt: 1, domain: "acme.com", organizationId: RIVAL, token: "t", verifiedDomain: "acme.com" });
            });
            await call("DELETE", `/Users/${id}`);
            await expect(rows("member")).resolves.toMatchObject([{ userId: OWNER }]);
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
            await run(async (ctx) => await ctx.runMutation(registry.get("auth_account_access:endCredentials"), { userId: ADA }));
            await expect(rows("session")).resolves.toHaveLength(2);
        });

        it("pauses what runs by itself, and stays closed when a change does not say", async () => {
            const id = await provision("ada@acme.com");

            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            expect(jobs).toContainEqual({ args: { userId: ADA }, shardKey: ADA, target: "chat_pause_scope:pauseClosedAccount" });
            await run(async (ctx) => await ctx.runMutation(registry.get("chat_pause_scope:pauseClosedAccount"), { userId: ADA }));
            await expect(rows("aiUserPreferences")).resolves.toMatchObject([{ pausedAllAt: expect.any(Number), userId: ADA }]);

            await expect(call("PUT", `/Users/${id}`, { displayName: "Ada", userName: "ada@acme.com" })).resolves.toMatchObject({ body: { active: false } });
            await expect(call("PUT", `/Users/${id}`, { active: "yes", userName: "ada@acme.com" })).resolves.toMatchObject({ status: 400 });
            await expect(verdict()).resolves.toMatchObject({ status: "refused" });
        });

        it("leaves nothing behind of a user it refuses to create closed", async () => {
            await expect(call("POST", "/Users", { active: false, userName: "owner@acme.com" })).resolves.toMatchObject({ status: 400 });
            await expect(provision("owner@acme.com")).resolves.toBeDefined();
        });

        it("finishes a closing that stopped halfway when it is asked again", async () => {
            const id = await provision("ada@acme.com");

            await run(async (ctx) => {
                const { page } = await ctx.db.scimUsers.findMany({ where: {} });

                await ctx.db.patch("scimUsers", page[0]._id, { active: false, userId: ADA });
            });
            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await expect(rows("member")).resolves.toMatchObject([{ userId: OWNER }]);
        });

        it("counts an owner with several roles as one", async () => {
            const id = await provision("owner@acme.com");

            await run(async (ctx) => {
                const row = await ctx.db.member.findFirst({ where: { userId: OWNER } });

                await ctx.db.patch("member", row._id, { role: "admin,owner" });
            });
            await expect(call("DELETE", `/Users/${id}`)).resolves.toMatchObject({ status: 400 });
        });

        it("keeps the member count of a team true", async () => {
            const id = await provision("ada@acme.com");

            await run(async (ctx) => {
                await ctx.db.insert("team", { _id: "t1", createdAt: 1, memberCount: 2, name: "T", organizationId: ORG }, { allowExplicitId: true });
                await ctx.db.insert("teamMember", { createdAt: 1, teamId: "t1", userId: ADA });
                await ctx.db.insert("teamMember", { createdAt: 1, teamId: "t1", userId: OWNER });
            });
            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await expect(rows("team")).resolves.toMatchObject([{ memberCount: 1 }]);
        });

        it("is not hidden by what organizations without the domain still hold of the person", async () => {
            const id = await provision("ada@acme.com");

            await run(async (ctx) => {
                for (let index = 0; index < 8; index += 1) {
                    await ctx.db.insert("scimUsers", {
                        active: false,
                        address: "ada@acme.com",
                        createdAt: 1,
                        domain: "acme.com",
                        organizationId: `before-${String(index)}`,
                        updatedAt: 1,
                        userId: ADA,
                        userName: "ada",
                        userNameKey: "ada",
                    });
                }
            });
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await expect(run(async (ctx) => await isAccountClosed(ctx, ADA))).resolves.toBe(true);
        });

        it("stays with the account it closed when the address changes, however often that is sent", async () => {
            await addUser("eve", ORG);

            const id = await provision("ada@acme.com");
            const moved = { active: false, userName: "eve@acme.com" };

            await expect(call("PUT", `/Users/${id}`, moved)).resolves.toMatchObject({ status: 200 });
            await expect(call("PUT", `/Users/${id}`, moved)).resolves.toMatchObject({ status: 200 });
            await expect(verdict()).resolves.toMatchObject({ status: "refused" });
            await expect(run(async (ctx) => await judgeAccount(ctx, "eve"))).resolves.toStrictEqual({ status: "ok" });
        });

        it("is not undone by a change that was read before it", async () => {
            const id = await provision("ada@acme.com");
            const { page } = await run(async (ctx) => await ctx.db.scimUsers.findMany({ where: {} }));
            const connection = await run(async (ctx) => await ctx.db.scimTokens.findFirst({ where: { organizationId: ORG } }));

            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await expect(
                run(
                    async (ctx) =>
                        await ctx.runMutation(registry.get("scim_store:saveUser"), {
                            connection: { connectedAt: connection.connectedAt, organizationId: ORG },
                            id,
                            readAt: page[0].updatedAt,
                            user: { active: true, address: "ada@acme.com", displayName: "New", userName: "ada@acme.com" },
                        }),
                ),
            ).resolves.toStrictEqual({ refusal: "changed" });
            await expect(verdict()).resolves.toMatchObject({ status: "refused" });
        });

        it("is not opened while the organization is full, and is once there is room", async () => {
            const id = await provision("ada@acme.com");

            await call("PATCH", `/Users/${id}`, DEACTIVATE);
            await run(async (ctx) => {
                for (let index = 0; index < 99; index += 1) {
                    await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId: `m-${String(index)}` });
                }
            });
            await expect(call("PATCH", `/Users/${id}`, ACTIVATE)).resolves.toMatchObject({ body: { scimType: "tooMany" }, status: 400 });
            await expect(verdict()).resolves.toMatchObject({ status: "refused" });

            await call("DELETE", `/Users/${id}`);
            await expect(call("POST", "/Users", { active: true, userName: "ada@acme.com" })).resolves.toMatchObject({ status: 400 });
            await run(async (ctx) => {
                const row = await ctx.db.member.findFirst({ where: { userId: "m-0" } });

                await ctx.db.delete("member", row._id);
            });
            await provision("ada@acme.com");
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
            await expect(rows("member")).resolves.toHaveLength(100);
        });

        it("closes nobody for a request that was on its way when the directory was disconnected", async () => {
            const id = await provision("ada@acme.com");
            const { connectedAt } = await run(async (ctx) => await ctx.db.scimTokens.findFirst({ where: { organizationId: ORG } }));
            const connection = { connectedAt, organizationId: ORG };

            await as(OWNER).action(disconnectScim as never, { organizationId: ORG } as never);
            await expect(as(OWNER).query(getScim as never, {} as never)).resolves.toMatchObject({ connection: null, isEnding: true });

            for (const [target, args] of [
                ["scim_store:deleteUser", { id }],
                ["scim_store:createUser", { user: { active: false, address: "ada@acme.com", userName: "x" } }],
            ] as const) {
                const answered = await run(async (ctx) => await ctx.runMutation(registry.get(target), { connection, ...args }));

                expect(JSON.stringify(answered)).toContain("disconnected");
            }

            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
        });

        it("forgets what a directory before sent, and keeps what the one connected since did", async () => {
            await provision("old@acme.com");
            await run(async (ctx) => {
                const { page } = await ctx.db.scimUsers.findMany({ where: {} });

                await ctx.db.patch("scimUsers", page[0]._id, { updatedAt: 1 });
            });
            await as(OWNER).action(disconnectScim as never, { organizationId: ORG } as never);
            token = await connect();
            await provision("new@acme.com");
            // A new token is the same connection.
            token = await connect();
            await run(async (ctx) => await ctx.runMutation(registry.get("scim_functions:forgetDirectory"), { organizationId: ORG }));
            await expect(rows("scimUsers")).resolves.toMatchObject([{ address: "new@acme.com" }]);
        });

        it("opens the accounts again when an owner disconnects the directory, outside the organization", async () => {
            const id = await provision("ada@acme.com");

            await call("DELETE", `/Users/${id}`);
            await expect(as(OWNER).query(getScim as never, {} as never)).resolves.toMatchObject({ connection: { closed: 1, people: 0 } });
            await expect(as(ADA).action(disconnectScim as never, { organizationId: ORG } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
            await as(OWNER).action(disconnectScim as never, { organizationId: ORG } as never);
            await expect(call("GET", "/Users")).resolves.toMatchObject({ status: 401 });
            await run(async (ctx) => await ctx.runMutation(registry.get("scim_functions:forgetDirectory"), { organizationId: ORG }));
            await expect(rows("scimUsers")).resolves.toStrictEqual([]);
            await expect(verdict()).resolves.toStrictEqual({ status: "ok" });
            await expect(rows("member")).resolves.toMatchObject([{ userId: OWNER }]);
            await expect(rows("organizationExclusions")).resolves.toHaveLength(1);
        });
    });

    it("puts all a directory sent about a person into their data export, by address or by the account it closed", async () => {
        await provision("ada@acme.com");
        await provision("other@acme.com");
        await run(async (ctx) => {
            await ctx.db.insert("scimUsers", {
                active: false,
                address: "former@rival.com",
                createdAt: 1,
                domain: "rival.com",
                organizationId: RIVAL,
                updatedAt: 1,
                userId: ADA,
                userName: "former",
                userNameKey: "former",
            });
        });

        const { isDone, page } = await run(async (ctx) => await ctx.runQuery(listDirectoryRecordsForExport, { cursor: null, userId: ADA }));

        expect(isDone).toBe(true);
        expect(page.map((record: { sent: object }) => record.sent)).toStrictEqual(
            expect.arrayContaining([
                { active: true, address: "ada@acme.com", displayName: "Ada", externalId: "x-ada@acme.com", userName: "ada@acme.com" },
                { active: false, address: "former@rival.com", userName: "former" },
            ]),
        );
        expect(page).toHaveLength(2);
    });

    it("answers what it can do, and that it knows no groups", async () => {
        await expect(call("GET", "/ServiceProviderConfig")).resolves.toMatchObject({
            body: { bulk: { supported: false }, patch: { supported: true } },
            status: 200,
        });
        await expect(call("GET", "/ResourceTypes")).resolves.toMatchObject({ body: { Resources: [{ endpoint: "/Users" }], totalResults: 1 } });
        await expect(call("GET", "/Schemas/urn:ietf:params:scim:schemas:core:2.0:User")).resolves.toMatchObject({ body: { name: "User" } });
        await expect(call("GET", "/Groups")).resolves.toMatchObject({ body: { totalResults: 0 }, status: 200 });
        await expect(call("POST", "/Groups", { displayName: "All" })).resolves.toMatchObject({ body: { status: "404" }, status: 404 });
        await expect(call("POST", "/Users", { userName: "x".repeat(300_000) })).resolves.toMatchObject({ status: 413 });
    });
});
