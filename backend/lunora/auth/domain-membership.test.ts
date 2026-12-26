/** The offer to join by a company address, for an account that is there already: who gets it, and that taking it needs nothing but that. */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { getJoinOffer, joinByDomain, keepOutOfOrganization } from "./domain-membership";
import { excludedAddressDigest } from "./lib/excluded-address";

const ORG = "org-1";
const ADA = "ada";
const SESSION = "s-1";

const { env, impersonated, seats } = vi.hoisted(() => {
    return {
        env: { CREEM_API_KEY: "creem_key", CREEM_PRODUCT_TEAM: "prod_team", CREEM_PRODUCT_TEAM_YEARLY: "", CREEM_YEARLY_CHECKOUT: "", TEAM_PLAN_LIMITS: false },
        impersonated: { by: null as null | string },
        seats: [] as string[],
    };
});

// Getters, so a test can flip a setting after the module has imported it.
vi.mock("../env", async (importOriginal) => {
    const original = await importOriginal<typeof import("../env")>();

    return Object.defineProperties(
        { ...original },
        Object.fromEntries(Object.keys(env).map((key) => [key, { enumerable: true, get: () => env[key as keyof typeof env] }])),
    );
});

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { email: `${userId}@acme.com`, impersonatedBy: impersonated.by, isAdmin: false, name: userId, userId } : null;
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});
vi.mock("../billing/seats", () => {
    return {
        queueSeatSync: async (organizationId: string) => {
            seats.push(organizationId);
        },
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});

const patchFirst = async (ctx: any, table: string, fields: object): Promise<void> => {
    const row = await ctx.db[table].findFirst({ where: {} });

    await ctx.db.patch(table, row._id, fields);
};

describe("joining an organization by a company address", () => {
    let t: ReturnType<typeof lunoraTest>;

    const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await t.run(work as never)) as T;
    const offer = async () => await t.withIdentity({ userId: ADA } as never).query(getJoinOffer as never, {} as never);
    const join = async (organizationId = ORG) =>
        await t.withIdentity({ sessionId: SESSION, userId: ADA } as never).mutation(joinByDomain as never, { organizationId } as never);
    const patchRules = async (fields: object) =>
        await run(async (ctx) => {
            const row = await ctx.db.organizationSecurity.findFirst({ where: { organizationId: ORG } });

            await ctx.db.patch("organizationSecurity", row._id, fields);
        });

    beforeEach(async () => {
        env.TEAM_PLAN_LIMITS = false;
        impersonated.by = null;
        seats.length = 0;
        t = lunoraTest(schema);
        await run(async (ctx) => {
            await ctx.db.insert(
                "user",
                { _id: ADA, createdAt: 1, email: "Ada@Acme.com", emailVerified: true, name: "Ada", updatedAt: 1 },
                { allowExplicitId: true },
            );
            await ctx.db.insert(
                "session",
                { _id: SESSION, createdAt: 1, expiresAt: Date.now() + 3_600_000, token: "t", updatedAt: 1, userId: ADA },
                { allowExplicitId: true },
            );
            await ctx.db.insert("organization", { _id: ORG, createdAt: 1, name: "Acme", slug: "acme" }, { allowExplicitId: true });
            await ctx.db.insert("organizationDomains", { createdAt: 1, domain: "acme.com", organizationId: ORG, token: "t", verifiedDomain: "acme.com" });
            await ctx.db.insert("organizationSecurity", { domainJoin: true, organizationId: ORG, revision: 1, updatedAt: 1 });
        });
    });

    it("is offered by name, says when the organization asks more of a sign-in, and is taken once", async () => {
        await expect(offer()).resolves.toStrictEqual({ asksMoreOfSignIn: false, name: "Acme", organizationId: ORG });

        await patchRules({ signInRule: "strong" });
        await expect(offer()).resolves.toMatchObject({ asksMoreOfSignIn: true });

        await expect(join()).resolves.toBeNull();
        await expect(run(async (ctx) => await ctx.db.member.findMany({ where: {} }))).resolves.toMatchObject({
            page: [{ organizationId: ORG, role: "member", userId: ADA }],
        });
        expect(seats).toStrictEqual([ORG]);
        await expect(offer()).resolves.toBeNull();
        await expect(join()).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it.each<[string, (ctx: any) => Promise<void>]>([
        ["joining is off", async (ctx) => await patchFirst(ctx, "organizationSecurity", { domainJoin: null })],
        ["the domain is only listed", async (ctx) => await patchFirst(ctx, "organizationDomains", { verifiedDomain: null })],
        ["the address is not verified", async (ctx) => await ctx.db.patch("user", ADA, { emailVerified: false })],
        ["the address is of another domain", async (ctx) => await ctx.db.patch("user", ADA, { email: "ada@mail.acme.com" })],
        ["the account is a guest's", async (ctx) => await ctx.db.patch("user", ADA, { isAnonymous: true })],
        [
            "an owner removed the person",
            async (ctx) =>
                await ctx.db.insert("organizationExclusions", {
                    addressDigest: await excludedAddressDigest("ada@acme.com"),
                    createdAt: 1,
                    organizationId: ORG,
                }),
        ],
        ["the organization is gone", async (ctx) => await ctx.db.delete("organization", ORG)],
    ])("is neither offered nor taken when %s", async (_name, arrange) => {
        await run(arrange);

        await expect(offer()).resolves.toBeNull();
        await expect(join()).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(run(async (ctx) => await ctx.db.member.findMany({ where: {} }))).resolves.toMatchObject({ page: [] });
    });

    it("takes no organization but the one of the address, and not while support acts as the person", async () => {
        await expect(join("org-2")).rejects.toMatchObject({ code: "FORBIDDEN" });

        impersonated.by = "support";
        await expect(join()).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    describe("while joining needs the Team plan", () => {
        const tier = async (baseTier: string) => await run(async (ctx) => await ctx.db.patch("organization", ORG, { baseTier }));
        const members = async () => await run(async (ctx) => await ctx.db.member.findMany({ where: {} }));

        beforeEach(() => {
            env.TEAM_PLAN_LIMITS = true;
        });

        it("refuses a free organization with the code, writing nothing, and lets the person take it once it is on Team", async () => {
            await expect(join()).rejects.toMatchObject({ code: "FORBIDDEN", data: { code: "TEAM_PLAN_REQUIRED", organizationId: ORG } });
            await tier("free");
            await expect(join()).rejects.toMatchObject({ data: { code: "TEAM_PLAN_REQUIRED" } });
            await expect(members()).resolves.toMatchObject({ page: [] });
            expect(seats).toStrictEqual([]);

            await tier("pro");
            await expect(join()).resolves.toBeNull();
            await expect(members()).resolves.toMatchObject({ page: [{ userId: ADA }] });
        });

        it("makes no offer without Team, so nobody outside learns of the plan by being refused", async () => {
            await tier("free");
            await expect(offer()).resolves.toBeNull();
            await tier("pro");
            await expect(offer()).resolves.toMatchObject({ organizationId: ORG });
        });

        it("takes an enterprise organization", async () => {
            await tier("enterprise");
            await expect(join()).resolves.toBeNull();
        });

        it("takes a free organization while the limit is off", async () => {
            env.TEAM_PLAN_LIMITS = false;
            await expect(join()).resolves.toBeNull();
        });

        it("is not helped by the person's own Pro", async () => {
            await run(async (ctx) => await ctx.db.patch("user", ADA, { baseTier: "pro" }));
            await expect(join()).rejects.toMatchObject({ data: { code: "TEAM_PLAN_REQUIRED" } });
        });
    });

    it("uses up the invitations of the address", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("invitation", {
                    createdAt: 1,
                    email: "ada@acme.com",
                    expiresAt: Date.now() + 60_000,
                    inviterId: "owner",
                    organizationId: ORG,
                    role: "admin",
                    status: "pending",
                }),
        );
        await join();
        await expect(run(async (ctx) => await ctx.db.invitation.findMany({ where: {} }))).resolves.toMatchObject({ page: [{ status: "canceled" }] });
        await expect(run(async (ctx) => await ctx.db.member.findMany({ where: {} }))).resolves.toMatchObject({ page: [{ role: "member" }] });
    });

    it("takes the person's own web sign-in, not an app's", async () => {
        const phone = t.withIdentity({ grantSessionId: SESSION, userId: ADA } as never);

        await expect(phone.mutation(joinByDomain as never, { organizationId: ORG } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("is closed by the second try at keeping someone out, which can run twice", async () => {
        for (let index = 0; index < 2; index += 1) {
            await run(async (ctx) => await ctx.runMutation(keepOutOfOrganization, { organizationId: ORG, userId: ADA }));
        }

        await expect(run(async (ctx) => await ctx.db.organizationExclusions.findMany({ where: {} }))).resolves.toMatchObject({ page: [{ userId: ADA }] });
        await expect(offer()).resolves.toBeNull();
    });

    it("refuses when the organization is full", async () => {
        await run(async (ctx) => {
            for (let index = 0; index < 100; index += 1) {
                await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId: `u-${String(index)}` });
            }
        });

        await expect(join()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
});
