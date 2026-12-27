/* eslint-disable sonarjs/no-hardcoded-ip -- public addresses are what is judged here */
/**
 * Setting up or changing an organization's security features, and reading its usage analytics and audit log, needs Team while `TEAM_PLAN_LIMITS` is on
 * (`billing/team-plan.ts`). What is already set keeps holding, and nobody is locked out: taking a rule back or loosening it, switching a feature off,
 * removing, revoking and repairing stay open on `free`, and recording into the audit log never asks.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { isAccountClosed, judgeAccount } from "./access-rows";
import schema from "../schema";
import { createScimToken, disconnectScim, getScim } from "../scim/functions";
import { cohortOfBooking } from "../usage/cohorts";
import { getOrganizationProjectUsage } from "../usage/organization";
import { listAuditEvents, readAuditExportPage, startAuditExport } from "./audit-log";
import { recordAuditEvent } from "./audit-record";
import { judgeFacts } from "./access-reader";
import { addDomain, checkDomain, removeDomain } from "./domains";
import { recheckDomains } from "./domain-recheck";
import { getOrganizationSecurity, getSecurityFeatures, setAuditLog, setDomainJoin, setIpRanges, setSessionLength, setSignInRule } from "./functions";
import { tightensRules } from "./settings";

const ORG = "org-1";
const OWNER = "user-owner";
const ADMIN = "user-admin";
const MEMBER = "user-member";
const ADDRESS = "8.8.8.8";
const RANGE = "8.8.8.0/24";
const OTHER_RANGE = "9.9.9.0/24";

const { env, flag, proof, sessionFrom, sessions } = vi.hoisted(() => {
    const sessionByUser = new Map<string, { id: string; role: string } | null>();

    return {
        env: { CREEM_API_KEY: "creem_key", CREEM_PRODUCT_TEAM: "prod_team", CREEM_PRODUCT_TEAM_YEARLY: "", CREEM_YEARLY_CHECKOUT: "", TEAM_PLAN_LIMITS: true },
        flag: { on: true as boolean | undefined },
        /** What DNS says, and a hook that runs while it is being asked. */
        proof: { duringCheck: undefined as (() => Promise<void>) | undefined, result: "found" as "found" | "missing" | "unknown" },
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: sessionByUser.get(userId) ?? null, email: `${userId}@example.com`, isAdmin: false, name: userId, userId }
                : null;
        },
        sessions: sessionByUser,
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
vi.mock("../lib/job-queue", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/job-queue")>()), enqueueJob: async () => {} };
});
vi.mock("../email/functions", () => {
    return { sendDomainProofMissing: async () => {} };
});
vi.mock("./domain-proof", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./domain-proof")>()),
        checkDomainProof: async () => {
            await proof.duringCheck?.();

            return proof.result;
        },
    };
});

type Harness = ReturnType<typeof lunoraTest>;

/** What a request is refused with, and no more: the code every screen reads. */
const NEEDS_TEAM = { code: "FORBIDDEN", data: { code: "TEAM_PLAN_REQUIRED", organizationId: ORG } };
const NOT_AVAILABLE = { code: "FORBIDDEN", message: "This feature is not available for your organization" };
const OLD_HASH = /^old$/u;
const PLAN_WORDS = /team-plan|TeamPlan/u;
const TEAM_TIERS = ["pro", "enterprise"] as const;

describe("security features and analytics on the Team plan", () => {
    let t: Harness;

    beforeAll(async () => {
        registerModule(registry, "organization_security_settings", await import("./settings"));
        registerModule(registry, "organization_security_domain_store", await import("./domain-store"));
        registerModule(registry, "organization_security_domain_recheck", await import("./domain-recheck"));
        registerModule(registry, "scim_functions", await import("../scim/functions"));
        registerModule(registry, "usage_organization", await import("../usage/organization"));
    });

    const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await t.run(work as never)) as T;
    const as = (userId: string) => t.withIdentity({ clientAddress: ADDRESS, sessionId: `s-${userId}`, userId } as never);
    const tier = async (baseTier: string | null) =>
        await run(async (ctx) => await ctx.db.patch("organization", ORG, { baseTier: baseTier ?? (null as never) }));
    const rows = async (table: string): Promise<Record<string, any>[]> => {
        const { page } = await run(async (ctx) => await ctx.db[table].findMany({ where: {} }));

        return page;
    };
    const first = async (table: string): Promise<Record<string, any> | undefined> => {
        const [row] = await rows(table);

        return row;
    };
    const security = async () => await first("organizationSecurity");
    const seedSecurity = async (fields: object) =>
        await run(async (ctx) => await ctx.db.insert("organizationSecurity", { organizationId: ORG, revision: 1, updatedAt: 1, ...fields }));
    const seedDomain = async (fields: object = {}) =>
        await run(
            async (ctx) =>
                await ctx.db.insert("organizationDomains", {
                    createdAt: 1,
                    domain: "acme.com",
                    organizationId: ORG,
                    token: "tok",
                    verifiedDomain: "acme.com",
                    ...fields,
                }),
        );
    const events = async (): Promise<string[]> => {
        const list = await rows("organizationAuditEvents");

        return list.map((row) => row.kind as string);
    };

    const setRule = async (signInRule: "sso" | "strong" | null, expectedRevision = 0, userId = OWNER) =>
        await as(userId).action(setSignInRule as never, { expectedRevision, organizationId: ORG, signInRule } as never);
    const setHours = async (sessionMaxHours: number | null, expectedRevision = 0) =>
        await as(OWNER).action(setSessionLength as never, { expectedRevision, organizationId: ORG, sessionMaxHours } as never);
    const setRanges = async (ipRanges: string[], expectedRevision = 0) =>
        await as(OWNER).action(setIpRanges as never, { expectedRevision, ipRanges, organizationId: ORG } as never);
    const setLog = async (isOn: boolean, expectedRevision = 0, userId = OWNER) =>
        await as(userId).action(setAuditLog as never, { expectedRevision, isOn, organizationId: ORG } as never);
    const setJoin = async (isOn: boolean, expectedRevision = 0) =>
        await as(OWNER).action(setDomainJoin as never, { expectedRevision, isOn, organizationId: ORG } as never);
    const add = async (domain = "acme.com", userId = OWNER) => await as(userId).action(addDomain as never, { domain, organizationId: ORG } as never);
    const check = async (domainId: string) => await as(OWNER).action(checkDomain as never, { domainId, organizationId: ORG } as never);
    const token = async () => await as(OWNER).action(createScimToken as never, { organizationId: ORG } as never);
    const usage = async (userId = ADMIN) =>
        await as(userId).action(getOrganizationProjectUsage as never, { organizationId: ORG, since: Date.now() - 30 * 24 * 3_600_000 } as never);

    beforeEach(async () => {
        env.TEAM_PLAN_LIMITS = true;
        flag.on = true;
        proof.duringCheck = undefined;
        proof.result = "found";
        sessions.clear();
        sessions.set(OWNER, { id: ORG, role: "owner" });
        sessions.set(ADMIN, { id: ORG, role: "admin" });
        sessions.set(MEMBER, { id: ORG, role: "member" });
        t = lunoraTest(schema);

        await run(async (ctx) => {
            await ctx.db.insert("organization", { _id: ORG, createdAt: 1, name: "Acme", slug: "acme" }, { allowExplicitId: true });

            for (const [userId, role] of [
                [OWNER, "owner"],
                [ADMIN, "admin"],
                [MEMBER, "member"],
            ] as const) {
                await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role, userId });
                await ctx.db.insert(
                    "user",
                    {
                        _id: userId,
                        createdAt: 1,
                        email: `${userId}@acme.com`,
                        emailVerified: true,
                        name: userId,
                        twoFactorEnabled: userId === OWNER,
                        updatedAt: 1,
                    },
                    { allowExplicitId: true },
                );
                await ctx.db.insert(
                    "session",
                    {
                        _id: `s-${userId}`,
                        authenticatedAt: Date.now(),
                        createdAt: 1,
                        expiresAt: Date.now() + 3_600_000,
                        secondFactorAt: Date.now(),
                        secondFactorKind: "totp",
                        signInMethod: "password",
                        token: `t-${userId}`,
                        updatedAt: 1,
                        userId,
                    },
                    { allowExplicitId: true },
                );
            }
        });
    });

    describe.each(TEAM_TIERS)("on %s", (baseTier) => {
        beforeEach(async () => await tier(baseTier));

        it("lets the owner set up every feature", async () => {
            await expect(setRule("strong", 0)).resolves.toStrictEqual({ revision: 1 });
            await expect(setHours(24, 1)).resolves.toStrictEqual({ revision: 2 });
            await expect(setRanges([RANGE], 2)).resolves.toStrictEqual({ revision: 3 });
            await expect(setLog(true, 3)).resolves.toStrictEqual({ revision: 4 });
            await seedDomain();
            await expect(setJoin(true, 4)).resolves.toStrictEqual({ revision: 5 });
            await expect(add("other.com")).resolves.toBeNull();
            await expect(token()).resolves.toMatchObject({ token: expect.any(String) });
        });

        it("proves a listed domain, and reads the audit log and the usage", async () => {
            const id = await run(
                async (ctx) => await ctx.db.insert("organizationDomains", { createdAt: 1, domain: "acme.com", organizationId: ORG, token: "tok" }),
            );

            await expect(check(id as string)).resolves.toStrictEqual({ result: "found" });
            await expect(as(OWNER).query(listAuditEvents as never, {} as never)).resolves.toMatchObject({ page: expect.any(Array) });
            await expect(as(OWNER).mutation(startAuditExport as never, { format: "csv" } as never)).resolves.toHaveProperty("before");
            await expect(as(OWNER).query(readAuditExportPage as never, { before: Date.now() + 1, cursor: null } as never)).resolves.toMatchObject({ page: [] });
            await expect(usage()).resolves.toMatchObject({ projects: [] });
        });
    });

    describe("without Team (free, and no tier)", () => {
        beforeEach(async () => await tier("free"));

        it("refuses setting up every feature, and writes nothing", async () => {
            await seedDomain();

            for (const attempt of [
                async () => await setRule("strong"),
                async () => await setHours(24),
                async () => await setRanges([RANGE]),
                async () => await setLog(true),
                async () => await setJoin(true),
                async () => await add("other.com"),
                async () => await token(),
            ]) {
                await expect(attempt()).rejects.toMatchObject(NEEDS_TEAM);
            }

            expect(await rows("organizationSecurity")).toHaveLength(0);
            expect(await rows("scimTokens")).toHaveLength(0);
            expect(await rows("organizationDomains")).toHaveLength(1);
        });

        it("treats an organization with no tier at all as not Team", async () => {
            await tier(null);
            await expect(setRule("strong")).rejects.toMatchObject(NEEDS_TEAM);
        });

        it("refuses a domain's proof for a domain that is not proved yet, and leaves it unproved", async () => {
            const id = (await run(
                async (ctx) => await ctx.db.insert("organizationDomains", { createdAt: 1, domain: "new.com", organizationId: ORG, token: "tok" }),
            )) as string;

            await expect(check(id)).rejects.toMatchObject(NEEDS_TEAM);
            expect(await first("organizationDomains")).not.toHaveProperty("verifiedDomain");
        });

        it("refuses reading and exporting the audit log, and exporting leaves no entry", async () => {
            await seedSecurity({ auditLogSince: 1 });

            await expect(as(OWNER).query(listAuditEvents as never, {} as never)).rejects.toMatchObject(NEEDS_TEAM);
            await expect(as(OWNER).mutation(startAuditExport as never, { format: "json" } as never)).rejects.toMatchObject(NEEDS_TEAM);
            await expect(as(OWNER).query(readAuditExportPage as never, { before: Date.now() + 1, cursor: null } as never)).rejects.toMatchObject(NEEDS_TEAM);
            await expect(events()).resolves.not.toContain("audit_log.exported");
        });

        it("refuses the organization's usage analytics, an admin's and an owner's", async () => {
            await expect(usage(ADMIN)).rejects.toMatchObject(NEEDS_TEAM);
            await expect(usage(OWNER)).rejects.toMatchObject(NEEDS_TEAM);
        });

        it("tells a member, who may not do any of it, the ordinary refusal and nothing of the plan", async () => {
            for (const attempt of [
                async () => await setRule("strong", 0, MEMBER),
                async () => await setLog(true, 0, MEMBER),
                async () => await add("other.com", MEMBER),
                async () => await as(MEMBER).query(listAuditEvents as never, {} as never),
                async () => await usage(MEMBER),
            ]) {
                let error: { code?: string; data?: { code?: string } } | undefined;

                try {
                    await attempt();
                } catch (error_) {
                    error = error_ as typeof error;
                }

                expect(error?.code).toBe("FORBIDDEN");
                expect(error?.data?.code).toBeUndefined();
            }
        });

        it("asks whether the feature is available first: a closed feature is never answered with the plan", async () => {
            flag.on = false;

            await expect(setRule("strong")).rejects.toMatchObject(NOT_AVAILABLE);
            await expect(setLog(true)).rejects.toMatchObject(NOT_AVAILABLE);
            await expect(add("other.com")).rejects.toMatchObject(NOT_AVAILABLE);
            await expect(token()).rejects.toMatchObject(NOT_AVAILABLE);
        });

        it("keeps a closed feature closed on Team too", async () => {
            await tier("pro");
            flag.on = false;
            await expect(setRule("strong")).rejects.toMatchObject(NOT_AVAILABLE);
            await expect(setRule("strong")).rejects.not.toHaveProperty("data.code", "TEAM_PLAN_REQUIRED");
        });

        it("limits nothing with the switch off", async () => {
            env.TEAM_PLAN_LIMITS = false;
            await expect(setRule("strong")).resolves.toStrictEqual({ revision: 1 });
            await expect(setLog(true, 1)).resolves.toStrictEqual({ revision: 2 });
            await expect(as(OWNER).query(listAuditEvents as never, {} as never)).resolves.toMatchObject({ page: expect.any(Array) });
            await expect(usage()).resolves.toMatchObject({ projects: [] });
        });

        it("limits nothing where Team cannot be bought", async () => {
            env.CREEM_PRODUCT_TEAM = "";
            await expect(setRule("strong")).resolves.toStrictEqual({ revision: 1 });
            env.CREEM_PRODUCT_TEAM = "prod_team";
        });
    });

    describe("what stays possible without Team", () => {
        beforeEach(async () => await tier("free"));

        it("takes a rule back, loosens it, and switches a feature off", async () => {
            await seedSecurity({ auditLogSince: 1, domainJoin: true, ipRanges: [RANGE], sessionMaxHours: 24, signInRule: "strong" });
            await seedDomain();

            await expect(setRule(null, 1)).resolves.toStrictEqual({ revision: 2 });
            await expect(setHours(72, 2)).resolves.toStrictEqual({ revision: 3 });
            await expect(setHours(null, 3)).resolves.toStrictEqual({ revision: 4 });
            await expect(setRanges([RANGE, OTHER_RANGE], 4)).resolves.toStrictEqual({ revision: 5 });
            await expect(setJoin(false, 5)).resolves.toStrictEqual({ revision: 6 });
            await expect(setRanges([], 6)).resolves.toStrictEqual({ revision: 7 });
            await expect(setLog(false, 7)).resolves.toStrictEqual({ revision: 8 });
            expect(await security()).toMatchObject({ revision: 8 });
            expect(await security()).not.toHaveProperty("signInRule");
        });

        it("takes a rule back and switches the log off with the feature closed", async () => {
            await seedSecurity({ auditLogSince: 1, signInRule: "strong" });
            flag.on = false;

            await expect(setRule(null, 1)).resolves.toStrictEqual({ revision: 2 });
            await expect(setLog(false, 2)).resolves.toStrictEqual({ revision: 3 });
        });

        it("keeps a domain that lapsed provable on free, and refuses one never proved", async () => {
            const lapsed = (await seedDomain({ verifiedAt: 1, verifiedDomain: undefined })) as string;

            await expect(check(lapsed)).resolves.toStrictEqual({ result: "found" });
            expect(await first("organizationDomains")).toMatchObject({ verifiedDomain: "acme.com" });
        });

        it("keeps the first proof's time when the daily re-check takes a domain back, and counts the domain as unproved", async () => {
            await seedDomain({ proofMissingSince: 1, verifiedAt: 5 });
            proof.result = "missing";
            await t.action(async (ctx: any) => await ctx.runAction(recheckDomains, {}));
            expect(await first("organizationDomains")).toMatchObject({ verifiedAt: 5 });
            expect(await first("organizationDomains")).not.toHaveProperty("verifiedDomain");
        });

        it("loosens a single sign-on rule to a second factor, and sets what is set again", async () => {
            await seedSecurity({ sessionMaxHours: 24, signInRule: "sso" });
            await run(async (ctx) => {
                await ctx.db.insert("ssoProvider", {
                    domain: "acme.com",
                    domainVerified: true,
                    issuer: "https://idp.acme.com",
                    organizationId: ORG,
                    providerId: "p1",
                    userId: OWNER,
                });
            });

            await expect(setHours(24, 1)).resolves.toStrictEqual({ revision: 2 });
            await expect(setRule("strong", 2)).resolves.toStrictEqual({ revision: 3 });
        });

        it("refuses a request that loosens one rule and tightens another, and a swapped address list", async () => {
            await seedSecurity({ ipRanges: [RANGE], sessionMaxHours: 72, signInRule: "strong" });

            await expect(
                run(async (ctx) =>
                    ctx.runMutation(registry.get("organization_security_settings:saveRules") as never, {
                        address: ADDRESS,
                        expectedRevision: 1,
                        organizationId: ORG,
                        rules: { sessionMaxHours: 8, signInRule: null },
                        sessionId: `s-${OWNER}`,
                        userId: OWNER,
                    }),
                ),
            ).rejects.toMatchObject(NEEDS_TEAM);
            await expect(setRanges([OTHER_RANGE], 1)).rejects.toMatchObject(NEEDS_TEAM);
            expect(await security()).toMatchObject({ revision: 1, signInRule: "strong" });
        });

        it("removes a domain, asks about a proved one again, and goes on with the daily re-check", async () => {
            const id = (await seedDomain({ verifiedAt: 1 })) as string;

            await expect(check(id)).resolves.toStrictEqual({ result: "found" });

            // DNS says the record is gone: the domain is first warned about, and the re-check works on free.
            proof.result = "missing";
            await t.action(async (ctx: any) => await ctx.runAction(recheckDomains, {}));
            expect(await first("organizationDomains")).toHaveProperty("proofMissingSince");

            await expect(as(OWNER).action(removeDomain as never, { domainId: id, organizationId: ORG } as never)).resolves.toBeNull();
            expect(await rows("organizationDomains")).toHaveLength(0);
        });

        it("renews a SCIM token and disconnects the directory", async () => {
            await seedDomain();
            await run(async (ctx) => await ctx.db.insert("scimTokens", { connectedAt: 1, createdAt: 1, organizationId: ORG, tokenHash: "old" }));

            await expect(token()).resolves.toMatchObject({ token: expect.any(String) });
            expect(await first("scimTokens")).toMatchObject({ connectedAt: 1, tokenHash: expect.not.stringMatching(OLD_HASH) });
            await expect(as(OWNER).action(disconnectScim as never, { organizationId: ORG } as never)).resolves.toBeNull();
            expect(await rows("scimTokens")).toHaveLength(0);
        });

        it("goes on recording into the audit log, and turning it off is its own last entry", async () => {
            await seedSecurity({ auditLogSince: 1, signInRule: "strong" });
            await seedDomain();

            await expect(setRule(null, 1)).resolves.toStrictEqual({ revision: 2 });
            await run(async (ctx) => await recordAuditEvent(ctx, ORG, { actorId: OWNER, kind: "domain.added", to: "x.com" }));
            await expect(setLog(false, 2)).resolves.toStrictEqual({ revision: 3 });
            await expect(events()).resolves.toEqual(expect.arrayContaining(["security.sign_in_rule_changed", "domain.added", "audit_log.turned_off"]));
        });

        it("shows every screen what the organization may do", async () => {
            await expect(as(OWNER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ isTeamPlan: false });
            await expect(as(MEMBER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ isTeamPlan: false });
            await expect(as(OWNER).query(getScim as never, {} as never)).resolves.toMatchObject({ isTeamPlan: false });
            // The flags stay the flags: a screen tells "not available" from "needs Team" by the two together.
            await expect(as(OWNER).action(getSecurityFeatures as never, {} as never)).resolves.toMatchObject({ signInRule: true, sso: true });

            await tier("pro");
            await expect(as(OWNER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ isTeamPlan: true });
            await expect(as(OWNER).query(getScim as never, {} as never)).resolves.toMatchObject({ isTeamPlan: true });
            env.TEAM_PLAN_LIMITS = false;
            await tier("free");
            await expect(as(OWNER).query(getOrganizationSecurity as never, {} as never)).resolves.toMatchObject({ isTeamPlan: true });
        });
    });

    describe("telling an owner that Team has ended", () => {
        const securityOf = async (userId: string) => await as(userId).query(getOrganizationSecurity as never, {} as never);
        /** What the two writers of a tier leave behind when Team ends (`billing/team-ended.ts#teamEndingPatch`). */
        const endTeam = async (teamEndedAt: number) => await run(async (ctx) => await ctx.db.patch("organization", ORG, { baseTier: "free", teamEndedAt }));

        it("says that Team ended, and when, to the owner, whoever ended it", async () => {
            await endTeam(1_000_000);

            await expect(securityOf(OWNER)).resolves.toMatchObject({ hadTeam: true, isTeamPlan: false, teamEndedAt: 1_000_000 });
        });

        it("says that it ended, without a date, when that was before the date was stored", async () => {
            await run(async (ctx) => await ctx.db.patch("organization", ORG, { baseTier: "free", creemSubscriptionId: "sub_1" }));

            await expect(securityOf(OWNER)).resolves.toMatchObject({ hadTeam: true, teamEndedAt: null });
        });

        it("says nothing of it to an organization that never had Team, or to a member or an admin", async () => {
            await expect(securityOf(OWNER)).resolves.toMatchObject({ hadTeam: false, isTeamPlan: false, teamEndedAt: null });

            await endTeam(1_000_000);

            for (const userId of [ADMIN, MEMBER]) {
                const answer = await securityOf(userId);

                expect(answer).toMatchObject({ isTeamPlan: false });
                expect(answer).not.toHaveProperty("hadTeam");
                expect(answer).not.toHaveProperty("teamEndedAt");
            }
        });

        it("adds nothing to the answer on Team, or with the switch off or Team not for sale", async () => {
            await endTeam(1_000_000);
            await tier("pro");
            await expect(securityOf(OWNER)).resolves.not.toHaveProperty("hadTeam");

            await tier("free");
            env.TEAM_PLAN_LIMITS = false;
            await expect(securityOf(OWNER)).resolves.not.toHaveProperty("hadTeam");

            env.TEAM_PLAN_LIMITS = true;
            env.CREEM_PRODUCT_TEAM = "";
            await expect(securityOf(OWNER)).resolves.not.toHaveProperty("teamEndedAt");
            env.CREEM_PRODUCT_TEAM = "prod_team";
        });
    });

    describe("a plan that ended between the start and the write", () => {
        beforeEach(async () => await tier("free"));

        const owner = { organizationId: ORG, sessionId: `s-${OWNER}`, userId: OWNER };

        it("refuses each write called on its own", async () => {
            await seedDomain({ verifiedDomain: undefined });

            const call = async (name: string, args: object) => await run(async (ctx) => await ctx.runMutation(registry.get(name) as never, args as never));
            const row = (await first("organizationDomains"))!;

            await expect(
                call("organization_security_settings:saveRules", { ...owner, address: ADDRESS, expectedRevision: 0, rules: { signInRule: "strong" } }),
            ).rejects.toMatchObject(NEEDS_TEAM);
            await expect(call("organization_security_domain_store:addDomainRow", { ...owner, domain: "x.com", token: "t" })).rejects.toMatchObject(NEEDS_TEAM);
            await expect(call("organization_security_domain_store:markDomainVerified", { ...owner, domainId: row._id })).rejects.toMatchObject(NEEDS_TEAM);
            await expect(call("scim_functions:saveToken", { owner, tokenHash: "h" })).rejects.toMatchObject(NEEDS_TEAM);
        });

        it("refuses the proof of a domain when Team ends while DNS is being asked", async () => {
            await tier("pro");

            const id = (await run(
                async (ctx) => await ctx.db.insert("organizationDomains", { createdAt: 1, domain: "new.com", organizationId: ORG, token: "tok" }),
            )) as string;

            proof.duringCheck = async () => await tier("free");
            await expect(check(id)).rejects.toMatchObject(NEEDS_TEAM);
            expect(await first("organizationDomains")).not.toHaveProperty("verifiedDomain");
        });

        it("stops a walk of the usage that began on Team, between two of its pages", async () => {
            await tier("pro");
            await run(async (ctx) => {
                for (let index = 0; index < 60; index += 1) {
                    await ctx.db.insert("usageOrganizationContributors", {
                        cohort: cohortOfBooking(index),
                        createdAt: index,
                        organizationId: ORG,
                        userId: `m${String(index).padStart(2, "0")}`,
                    });
                }
            });

            const since = Date.now() - 30 * 24 * 3_600_000;
            const page = async (cursor?: string) =>
                await as(ADMIN).action(getOrganizationProjectUsage as never, { organizationId: ORG, since, ...(cursor && { cursor }) } as never);
            const opened = (await page()) as { nextCursor?: string };

            expect(opened.nextCursor).toBeTypeOf("string");
            await tier("free");
            await expect(page(opened.nextCursor)).rejects.toMatchObject(NEEDS_TEAM);
        });
    });

    describe("rules that are set keep holding, whatever the plan", () => {
        beforeEach(async () => await tier("free"));

        const NOW = 1_000_000_000_000;
        const member = (fields: object = {}) => {
            return { isOwner: false, organizationId: ORG, organizationName: "Acme", ...fields };
        };
        const session = (fields: object = {}) => {
            return { impersonated: false, kind: "session" as const, startedAt: NOW, ...fields };
        };
        const judge = (rules: object, signIn: object, account: object = {}, address: string | null | undefined = ADDRESS) =>
            judgeFacts({ account: { banned: false, twoFactorEnabled: false, ...account }, rules: [rules], signIn } as never, { address, now: NOW });

        it("holds a member to a required second factor, a stored one read from the database", async () => {
            await seedSecurity({ signInRule: "strong" });
            await run(async (ctx) => {
                await ctx.db.insert(
                    "user",
                    { _id: "plain", createdAt: 1, email: "plain@acme.com", emailVerified: true, name: "plain", updatedAt: 1 },
                    { allowExplicitId: true },
                );
                await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId: "plain" });
            });

            await expect(run(async (ctx) => await judgeAccount(ctx, "plain"))).resolves.toMatchObject({ status: "refused" });
            await expect(run(async (ctx) => await judgeAccount(ctx, MEMBER))).resolves.toMatchObject({ status: "refused" });
            await expect(run(async (ctx) => await judgeAccount(ctx, OWNER))).resolves.toStrictEqual({ status: "ok" });
        });

        it("asks a member for single sign-on, a session's end and an address", async () => {
            const sso = { domains: ["acme.com"], providerId: "p1" };

            expect(judge(member({ signInRule: "sso", sso }), session(), { emailDomain: "acme.com" })).toMatchObject({
                refusals: [{ reason: "sso" }],
                status: "refused",
            });
            expect(
                judge(member({ signInRule: "sso", sso }), session({ signInMethod: "sso", ssoOrganizationId: ORG }), { emailDomain: "acme.com" }),
            ).toStrictEqual({ status: "ok" });
            expect(judge(member({ sessionMaxHours: 8 }), session({ startedAt: NOW - 9 * 3_600_000 }))).toMatchObject({
                refusals: [{ reason: "session_expired" }],
            });
            expect(judge(member({ ipRanges: [OTHER_RANGE] }), session())).toMatchObject({ refusals: [{ reason: "ip_address" }] });
            expect(judge(member({ ipRanges: [RANGE] }), session())).toStrictEqual({ status: "ok" });
        });

        it("lets the owner take each rule back, and the account a directory closed stays closed", async () => {
            await seedSecurity({ ipRanges: [RANGE], sessionMaxHours: 24, signInRule: "strong" });
            await expect(setRule(null, 1)).resolves.toStrictEqual({ revision: 2 });
            await expect(setHours(null, 2)).resolves.toStrictEqual({ revision: 3 });
            await expect(setRanges([], 3)).resolves.toStrictEqual({ revision: 4 });

            await seedDomain();
            await run(async (ctx) => {
                await ctx.db.insert("scimUsers", {
                    active: false,
                    address: "user-member@acme.com",
                    createdAt: 1,
                    domain: "acme.com",
                    organizationId: ORG,
                    updatedAt: 1,
                    userId: MEMBER,
                    userName: "user-member@acme.com",
                    userNameKey: "user-member@acme.com",
                });
            });
            await expect(run(async (ctx) => await isAccountClosed(ctx, MEMBER))).resolves.toBe(true);
            await expect(run(async (ctx) => await judgeAccount(ctx, MEMBER))).resolves.toMatchObject({ status: "refused" });
        });

        it("never asks for the plan: no file that enforces or records a rule reads it", async () => {
            const { readFileSync } = await import("node:fs");

            for (const file of [
                "access-reader.ts",
                "access-rows.ts",
                "access-worker.ts",
                "rules.ts",
                "audit-record.ts",
                "audit-gdpr.ts",
                "refused-caller.ts",
            ]) {
                expect(readFileSync(new URL(file, import.meta.url).pathname, "utf8"), file).not.toMatch(PLAN_WORDS);
            }
        });
    });
});

describe(tightensRules, () => {
    const none = { domainJoin: undefined, ipRanges: undefined, sessionMaxHours: undefined, signInRule: undefined };

    it.each([
        ["a rule set", none, { ...none, signInRule: "strong" }, true],
        ["a rule made stricter", { ...none, signInRule: "strong" }, { ...none, signInRule: "sso" }, true],
        ["a rule made weaker", { ...none, signInRule: "sso" }, { ...none, signInRule: "strong" }, false],
        ["a rule taken back", { ...none, signInRule: "sso" }, none, false],
        ["a limit set", none, { ...none, sessionMaxHours: 72 }, true],
        ["a limit made shorter", { ...none, sessionMaxHours: 72 }, { ...none, sessionMaxHours: 24 }, true],
        ["a limit made longer or taken back", { ...none, sessionMaxHours: 24 }, { ...none, sessionMaxHours: 72 }, false],
        ["addresses listed", none, { ...none, ipRanges: ["8.8.8.0/24"] }, true],
        ["an address dropped from the list", { ...none, ipRanges: ["8.8.8.0/24", "9.9.9.0/24"] }, { ...none, ipRanges: ["8.8.8.0/24"] }, true],
        ["an address added to the list", { ...none, ipRanges: ["8.8.8.0/24"] }, { ...none, ipRanges: ["8.8.8.0/24", "9.9.9.0/24"] }, false],
        ["a range widened", { ...none, ipRanges: ["8.8.8.0/25"] }, { ...none, ipRanges: ["8.8.8.0/24"] }, false],
        ["a range narrowed", { ...none, ipRanges: ["8.8.8.0/24"] }, { ...none, ipRanges: ["8.8.8.0/25"] }, true],
        ["a single address a kept range covers dropped", { ...none, ipRanges: ["8.8.8.0/24", "8.8.8.7/32"] }, { ...none, ipRanges: ["8.8.8.0/24"] }, false],
        ["a range swapped for another", { ...none, ipRanges: ["8.8.8.0/24"] }, { ...none, ipRanges: ["9.9.9.0/24"] }, true],
        ["an IPv6 range widened", { ...none, ipRanges: ["2001:db8::/48"] }, { ...none, ipRanges: ["2001:db8::/32"] }, false],
        ["the list taken back", { ...none, ipRanges: ["8.8.8.0/24"] }, none, false],
        ["joining opened", none, { ...none, domainJoin: true }, true],
        ["joining closed", { ...none, domainJoin: true }, none, false],
        ["nothing changed", { ...none, sessionMaxHours: 8, signInRule: "strong" }, { ...none, sessionMaxHours: 8, signInRule: "strong" }, false],
    ])("reads %s", (_name, before, after, expected) => {
        expect(tightensRules(before, after)).toBe(expected);
    });
});
