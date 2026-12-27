/* eslint-disable sonarjs/no-hardcoded-ip -- public addresses are what is judged here, and the ranges kept for examples are refused */
/** Who may set an organization's sign-in rule, from which sign-in, and that an owner cannot shut themselves out. */
import { lunoraTest } from "@lunora/testing";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import {
    getMySignInStanding,
    getOrganizationSecurity,
    getSecurityFeatures,
    listMembersWithoutSecondFactor,
    resetOrganizationSecurity,
    setAuditLog,
    setDomainJoin,
    setIpRanges,
    setSessionLength,
    setSignInRule,
} from "./functions";
import { deleteOrganizationSecurity, sweepOrphanedOrganizationSecurity } from "./erase";

const ORG = "org-1";
const OWNER = "user-owner";
const MEMBER = "user-member";

const { flag, sessionFrom, sessions } = vi.hoisted(() => {
    const sessionByUser = new Map<string, { id: string; role: string } | null>();

    return {
        flag: { on: true as boolean | undefined },
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? {
                      activeOrganization: sessionByUser.get(userId) ?? null,
                      email: `${userId}@example.com`,
                      isAdmin: userId === "user-admin",
                      name: userId,
                      userId,
                  }
                : null;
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

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../lib/feature-flag", () => {
    return { readFeatureFlag: async () => flag.on };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});

type Harness = ReturnType<typeof lunoraTest>;

const seedUser = async (t: Harness, id: string, fields: Record<string, unknown> = {}) =>
    await t.run(
        async (ctx: any) =>
            await ctx.db.insert(
                "user",
                { _id: id, createdAt: 1, email: `${id}@example.com`, emailVerified: true, name: id, updatedAt: 1, ...fields },
                { allowExplicitId: true },
            ),
    );

const seedSession = async (t: Harness, id: string, userId: string, fields: Record<string, unknown> = {}) =>
    await t.run(
        async (ctx: any) =>
            await ctx.db.insert(
                "session",
                { _id: id, createdAt: 1, expiresAt: Date.now() + 3_600_000, token: `t-${id}`, updatedAt: 1, userId, ...fields },
                { allowExplicitId: true },
            ),
    );

describe("organization security settings", () => {
    let t: Harness;

    beforeAll(async () => {
        registerModule(registry, "organization_security_settings", await import("./settings"));
    });

    const rowsOf = async (table: string) => {
        const result = await t.run(async (ctx: any) => await ctx.db[table].findMany({ where: {} }));

        return result.page;
    };

    const as = (userId: string, claims?: object) => t.withIdentity({ userId, ...(claims ?? { sessionId: `s-${userId}` }) } as never);
    const save = async (userId: string, input: Partial<{ expectedRevision: number; signInRule: "sso" | "strong" | null }> = {}, claims?: object) =>
        await as(userId, claims).action(setSignInRule as never, { expectedRevision: 0, organizationId: ORG, signInRule: "strong", ...input } as never);

    beforeEach(async () => {
        flag.on = true;
        sessions.clear();
        sessions.set(OWNER, { id: ORG, role: "owner" });
        sessions.set(MEMBER, { id: ORG, role: "member" });
        t = lunoraTest(schema);

        await seedUser(t, OWNER, { twoFactorEnabled: true });
        await seedUser(t, MEMBER);
        await seedSession(t, `s-${OWNER}`, OWNER, { secondFactorKind: "totp", signInMethod: "password" });
        await seedSession(t, `s-${MEMBER}`, MEMBER);
        await t.run(async (ctx: any) => {
            await ctx.db.insert("organization", { _id: ORG, createdAt: 1, name: "Acme", slug: "acme" }, { allowExplicitId: true });
            await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "owner", userId: OWNER });
            await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId: MEMBER });
        });
    });

    it("stores the owner's rule, shows it to every member, and clears it", async () => {
        await expect(save(OWNER)).resolves.toStrictEqual({ revision: 1 });
        await expect(as(MEMBER).query(getOrganizationSecurity as never, {} as never)).resolves.toStrictEqual({
            auditLogSince: null,
            canEdit: false,
            domainJoin: false,
            ipRanges: [],
            isAddressLimited: false,
            isTeamPlan: true,
            organizationId: ORG,
            revision: 1,
            sessionMaxHours: null,
            signInRule: "strong",
        });

        await expect(save(OWNER, { expectedRevision: 1, signInRule: null })).resolves.toStrictEqual({ revision: 2 });
        await expect(as(OWNER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ canEdit: true, revision: 2, signInRule: null });
    });

    it("refuses a member, and an owner whose membership has changed since the session was read", async () => {
        await expect(save(MEMBER)).rejects.toMatchObject({ code: "FORBIDDEN" });

        await t.run(async (ctx: any) => {
            const row = await ctx.db.member.findFirst({ where: { userId: OWNER } });

            await ctx.db.patch("member", row._id, { role: "member" });
        });
        await expect(save(OWNER)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("refuses an owner whose own sign-in would not pass", async () => {
        await seedSession(t, "weak", OWNER, { signInMethod: "magic_link" });

        await expect(save(OWNER, {}, { sessionId: "weak" })).rejects.toMatchObject({ code: "BAD_REQUEST", data: { code: "WOULD_LOCK_OUT" } });
        await expect(as(OWNER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ signInRule: null });
    });

    it.each([
        ["an app's grant", { grantSessionId: `s-${OWNER}` }],
        ["another person's session", { sessionId: `s-${MEMBER}` }],
        ["no session", {}],
    ])("refuses %s", async (_name, claims) => {
        await expect(save(OWNER, {}, claims)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("refuses a save over a revision the screen did not see", async () => {
        await save(OWNER);

        await expect(save(OWNER, { expectedRevision: 0 })).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it.each([false, undefined])("does not open while the flag is off or unknown (%s), but always lets a rule be taken back", async (on) => {
        await save(OWNER);
        flag.on = on;

        await expect(save(OWNER, { expectedRevision: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(as(OWNER).action(getSecurityFeatures as never, {} as never)).resolves.toStrictEqual({
            accessLimits: false,
            auditLog: false,
            domainJoin: false,
            scim: false,
            signInRule: false,
            sso: false,
        });
        await expect(save(OWNER, { expectedRevision: 1, signInRule: null })).resolves.toStrictEqual({ revision: 2 });
    });

    describe("joining by a company address", () => {
        const set = async (userId: string, isOn: boolean, expectedRevision = 0) =>
            await as(userId).action(setDomainJoin as never, { expectedRevision, isOn, organizationId: ORG } as never);
        const addDomain = async (fields: object = {}) =>
            await t.run(async (ctx: any) => {
                await ctx.db.insert("organizationDomains", { createdAt: 1, domain: "acme.com", organizationId: ORG, token: "t", ...fields });
            });

        it("needs a proved domain, an owner and the feature, and leaves the other rules alone", async () => {
            await save(OWNER);
            await expect(set(OWNER, true, 1)).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await addDomain();
            await expect(set(OWNER, true, 1)).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await addDomain({ domain: "acme.de", verifiedDomain: "acme.de" });
            await expect(set(MEMBER, true, 1)).rejects.toMatchObject({ code: "FORBIDDEN" });

            flag.on = false;
            await expect(set(OWNER, true, 1)).rejects.toMatchObject({ code: "FORBIDDEN" });

            flag.on = true;
            await expect(set(OWNER, true, 1)).resolves.toStrictEqual({ revision: 2 });
            await expect(as(OWNER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ domainJoin: true, signInRule: "strong" });
            await expect(as(MEMBER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ domainJoin: false, signInRule: "strong" });

            flag.on = false;
            await expect(set(OWNER, false, 2)).resolves.toStrictEqual({ revision: 3 });

            const [row] = await rowsOf("organizationSecurity");

            expect(row).toMatchObject({ signInRule: "strong" });
            expect(row).not.toHaveProperty("domainJoin");
        });
    });

    describe("the limits on where and how long", () => {
        const at = (clientAddress: string | undefined, sessionId = `s-${OWNER}`) => as(OWNER, { sessionId, ...(clientAddress && { clientAddress }) });
        const setRanges = async (caller: ReturnType<typeof as>, ipRanges: string[], expectedRevision = 0) =>
            await caller.action(setIpRanges as never, { expectedRevision, ipRanges, organizationId: ORG } as never);
        const setHours = async (caller: ReturnType<typeof as>, sessionMaxHours: number | null, expectedRevision = 0) =>
            await caller.action(setSessionLength as never, { expectedRevision, organizationId: ORG, sessionMaxHours } as never);

        beforeEach(async () => {
            await t.run(async (ctx: any) => {
                await ctx.db.patch("session", `s-${OWNER}`, { authenticatedAt: Date.now() - 60_000, secondFactorAt: Date.now() });
            });
        });

        it("keeps a list as it is compared, shows it to the owner alone, and takes it back", async () => {
            await expect(setRanges(at("8.8.8.8"), ["8.8.8.8/24", " 2001:4860::1/32 ", "8.8.8.0/24"])).resolves.toStrictEqual({ revision: 1 });
            await expect(at("8.8.8.8").query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({
                ipRanges: ["2001:4860::/32", "8.8.8.0/24"],
                isAddressLimited: true,
            });
            await expect(as(MEMBER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ ipRanges: [], isAddressLimited: true });

            flag.on = false;
            await expect(setRanges(at("8.8.8.8"), [], 1)).resolves.toStrictEqual({ revision: 2 });

            const [row] = await rowsOf("organizationSecurity");

            expect(row).not.toHaveProperty("ipRanges");
        });

        it.each(["9.9.9.9", undefined])("refuses a list the owner is not in themselves (at %s), a second factor or not", async (address) => {
            await expect(setRanges(at(address), ["8.8.8.0/24"])).rejects.toMatchObject({ data: { code: "WOULD_LOCK_OUT", reason: "ip_address" } });
        });

        it("needs the owner to have a way back in: two-factor, or a passkey that checked them", async () => {
            await t.run(async (ctx: any) => {
                await ctx.db.patch("user", OWNER, { twoFactorEnabled: false });
            });
            await expect(setRanges(at("8.8.8.8"), ["8.8.8.0/24"])).rejects.toMatchObject({ data: { code: "SECOND_FACTOR_NEEDED" } });

            await t.run(async (ctx: any) => {
                await ctx.db.patch("session", `s-${OWNER}`, { secondFactorKind: "passkey" });
            });
            // The sign-in was made with one that is gone.
            await expect(setRanges(at("8.8.8.8"), ["8.8.8.0/24"])).rejects.toMatchObject({ data: { code: "SECOND_FACTOR_NEEDED" } });

            await t.run(async (ctx: any) => {
                await ctx.db.insert("passkey", {
                    backedUp: false,
                    counter: 0,
                    credentialID: "c",
                    deviceType: "singleDevice",
                    publicKey: "k",
                    userId: OWNER,
                });
            });
            await expect(setRanges(at("8.8.8.8"), ["8.8.8.0/24"])).resolves.toStrictEqual({ revision: 1 });
        });

        it("names the entry that is no public range", async () => {
            await expect(setRanges(at("8.8.8.8"), ["8.8.8.0/24", "10.0.0.0/8"])).rejects.toMatchObject({
                data: { code: "IP_RANGE_INVALID", entry: "10.0.0.0/8" },
            });
        });

        it("lets an owner who came in from outside with a code correct the list", async () => {
            await setRanges(at("8.8.8.8"), ["8.8.8.0/24"]);
            await expect(setRanges(at("9.9.9.9"), ["9.9.9.0/24"], 1)).resolves.toStrictEqual({ revision: 2 });
        });

        it("takes a length it offers, from a sign-in that is younger, and takes it back", async () => {
            await expect(setHours(at("8.8.8.8"), 9)).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await expect(setHours(at("8.8.8.8"), 8)).resolves.toStrictEqual({ revision: 1 });
            await expect(as(MEMBER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ sessionMaxHours: 8 });
            await expect(setHours(at("8.8.8.8"), null, 1)).resolves.toStrictEqual({ revision: 2 });

            await seedSession(t, "old", OWNER, { authenticatedAt: Date.now() - 9 * 3_600_000, secondFactorKind: "totp" });
            await expect(setHours(at("8.8.8.8", "old"), 8, 2)).rejects.toMatchObject({ data: { code: "WOULD_LOCK_OUT", reason: "session_expired" } });
        });

        it("needs an owner and the feature, and writes down that it changed, never the addresses", async () => {
            await expect(setHours(as(MEMBER), 8)).rejects.toMatchObject({ code: "FORBIDDEN" });

            flag.on = false;
            await expect(setHours(at("8.8.8.8"), 8)).rejects.toMatchObject({ code: "FORBIDDEN" });
            await expect(setRanges(at("8.8.8.8"), ["8.8.8.0/24"])).rejects.toMatchObject({ code: "FORBIDDEN" });

            flag.on = true;
            await at("8.8.8.8").action(setAuditLog as never, { expectedRevision: 0, isOn: true, organizationId: ORG } as never);
            await setRanges(at("8.8.8.8"), ["8.8.8.0/24"], 1);
            await setHours(at("8.8.8.8"), 24, 2);

            const events = await rowsOf("organizationAuditEvents");

            expect(events).toContainEqual(expect.objectContaining({ from: "none", kind: "security.ip_ranges_changed", to: "listed" }));
            expect(events).toContainEqual(expect.objectContaining({ from: "none", kind: "security.session_length_changed", to: "24" }));
            expect(JSON.stringify(events)).not.toContain("8.8.8");
        });
    });

    describe("the organization's own single sign-on as the rule", () => {
        const connect = async (fields: object = {}) =>
            await t.run(async (ctx: any) => {
                await ctx.db.insert("ssoProvider", {
                    domain: "example.com",
                    domainVerified: true,
                    issuer: "https://idp.example.com",
                    organizationId: ORG,
                    providerId: "org-sso-1",
                    userId: OWNER,
                    ...fields,
                });
            });

        it("needs a working provider", async () => {
            await expect(save(OWNER, { signInRule: "sso" })).rejects.toMatchObject({ code: "BAD_REQUEST", data: { code: "SSO_NOT_SET_UP" } });

            await connect({ domainVerified: false });
            await expect(save(OWNER, { signInRule: "sso" })).rejects.toMatchObject({ data: { code: "SSO_NOT_SET_UP" } });
        });

        it("is taken from an owner with a second factor or signed in through it, and from no other sign-in", async () => {
            await connect();
            await expect(save(OWNER, { signInRule: "sso" })).resolves.toStrictEqual({ revision: 1 });

            await seedSession(t, "through", OWNER, { signInMethod: "sso", ssoOrganizationId: ORG });
            await expect(save(OWNER, { expectedRevision: 1, signInRule: "sso" }, { sessionId: "through" })).resolves.toStrictEqual({ revision: 2 });

            await seedSession(t, "weak", OWNER, { signInMethod: "sso", ssoOrganizationId: "org-other" });
            await expect(save(OWNER, { expectedRevision: 2, signInRule: "sso" }, { sessionId: "weak" })).rejects.toMatchObject({
                data: { code: "WOULD_LOCK_OUT" },
            });
        });
    });

    it("tells the owner who could not sign in, and no one else", async () => {
        await expect(as(OWNER).query(listMembersWithoutSecondFactor as never, {} as never)).resolves.toStrictEqual({
            members: [{ email: `${MEMBER}@example.com`, name: MEMBER, userId: MEMBER }],
            total: 2,
        });
        await expect(as(MEMBER).query(listMembersWithoutSecondFactor as never, {} as never)).rejects.toMatchObject({ code: "FORBIDDEN" });

        await t.run(async (ctx: any) => {
            await ctx.db.insert("account", { accountId: "x", createdAt: 1, providerId: "oidc", updatedAt: 1, userId: MEMBER });
        });
        await expect(as(OWNER).query(listMembersWithoutSecondFactor as never, {} as never)).resolves.toMatchObject({ members: [] });
    });

    it("tells a refused caller why, from what the Worker found, and an accepted one nothing", async () => {
        const accessRefusals = [{ organizationId: ORG, organizationName: "Acme", reason: "two_factor_setup" }];

        await expect(
            as(MEMBER, { accessRefusals, clientAddress: "8.8.8.8", sessionId: "s" }).query(getMySignInStanding as never, {} as never),
        ).resolves.toStrictEqual({
            address: "8.8.8.8",
            email: `${MEMBER}@example.com`,
            hasPassword: false,
            refusals: accessRefusals,
            twoFactorEnabled: false,
        });
        await expect(as(OWNER).query(getMySignInStanding as never, {} as never)).resolves.toMatchObject({
            address: null,
            refusals: [],
            twoFactorEnabled: true,
        });
    });

    it("lets only an administrator of the installation reset the rules, and writes it down", async () => {
        await save(OWNER);
        await t.run(async (ctx: any) => {
            const row = await ctx.db.organizationSecurity.findFirst({ where: { organizationId: ORG } });

            await ctx.db.patch("organizationSecurity", row._id, { ipRanges: ["8.8.8.0/24"], sessionMaxHours: 8 });
        });
        await expect(as(OWNER).mutation(resetOrganizationSecurity as never, { organizationId: ORG } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });

        await seedUser(t, "user-admin", { role: "admin" });
        await expect(as("user-admin").mutation(resetOrganizationSecurity as never, { organizationId: ORG } as never)).resolves.toStrictEqual({ reset: true });

        const log = await rowsOf("auditLog");

        expect(log).toHaveLength(1);
        expect(log[0]).toMatchObject({ action: "organization.update", adminId: "user-admin" });
        await expect(as(OWNER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({
            isAddressLimited: false,
            revision: 2,
            sessionMaxHours: null,
            signInRule: null,
        });
    });

    it("goes with its organization: by the queued erase, or by the daily sweep, which keeps a living one's", async () => {
        await save(OWNER);
        await t.run(async (ctx: any) => await ctx.runMutation(sweepOrphanedOrganizationSecurity, {}));
        await expect(as(OWNER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ revision: 1 });

        await t.run(async (ctx: any) => {
            await ctx.db.insert("organizationSecurity", { organizationId: "org-gone", revision: 1, updatedAt: 1 });
        });
        await t.run(async (ctx: any) => await ctx.runMutation(sweepOrphanedOrganizationSecurity, {}));
        await t.run(async (ctx: any) => await ctx.runMutation(deleteOrganizationSecurity, { organizationId: ORG }));

        expect(await rowsOf("organizationSecurity")).toStrictEqual([]);
    });
});
