/**
 * Who counts as on Team, and when nobody is limited. A person's own Pro is on `user.baseTier` and never reaches this file's functions.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1 } from "../../test/sqlite-d1";
import { teamPlanOrganizationHooks } from "../auth/team-plan-guard";
import schema from "../schema";
import { tierForSubscription } from "./plans";

const env = vi.hoisted(() => {
    return { CREEM_API_KEY: "creem_key", CREEM_PRODUCT_TEAM: "prod_team", CREEM_PRODUCT_TEAM_YEARLY: "", CREEM_YEARLY_CHECKOUT: "", TEAM_PLAN_LIMITS: true };
});

// Getters, so a test can flip a setting after the module has imported it.
vi.mock("../env", async (importOriginal) => {
    const original = await importOriginal<typeof import("../env")>();

    return Object.defineProperties(
        { ...original },
        Object.fromEntries(Object.keys(env).map((key) => [key, { enumerable: true, get: () => env[key as keyof typeof env] }])),
    );
});

const { createTeamPlanReader, hasTeamPlan, isTeamLimitInForce, isTeamPlan, requireTeamPlan } = await import("./team-plan");

beforeEach(() => {
    env.CREEM_API_KEY = "creem_key";
    env.CREEM_PRODUCT_TEAM = "prod_team";
    env.CREEM_PRODUCT_TEAM_YEARLY = "";
    env.CREEM_YEARLY_CHECKOUT = "";
    env.TEAM_PLAN_LIMITS = true;
});

describe("isTeamPlan", () => {
    it.each([
        ["free", false],
        ["pro", true],
        ["enterprise", true],
        [undefined, false],
        [null, false],
        ["gold", false],
    ])("tier %s: %s", (baseTier, expected) => {
        expect(isTeamPlan({ baseTier })).toBe(expected);
    });

    it("is false for no organization at all while the limit holds", () => {
        expect(isTeamPlan(null)).toBe(false);
        expect(isTeamPlan(undefined)).toBe(false);
    });

    it("limits nobody while the switch is off", () => {
        env.TEAM_PLAN_LIMITS = false;

        expect(isTeamLimitInForce()).toBe(false);
        expect(isTeamPlan({ baseTier: "free" })).toBe(true);
    });

    it("limits nobody where no Team product is configured", () => {
        env.CREEM_PRODUCT_TEAM = "";

        expect(isTeamLimitInForce()).toBe(false);
        expect(isTeamPlan({ baseTier: "free" })).toBe(true);
    });

    it("limits nobody where Team cannot be paid for: no Creem key", () => {
        env.CREEM_API_KEY = "";

        expect(isTeamLimitInForce()).toBe(false);
        expect(isTeamPlan({ baseTier: "free" })).toBe(true);
    });

    it("counts the yearly Team product only while yearly checkout is open", () => {
        env.CREEM_PRODUCT_TEAM = "";
        env.CREEM_PRODUCT_TEAM_YEARLY = "prod_team_year";

        expect(isTeamLimitInForce()).toBe(false);
        expect(isTeamPlan({ baseTier: "free" })).toBe(true);

        env.CREEM_YEARLY_CHECKOUT = "true";

        expect(isTeamLimitInForce()).toBe(true);
        expect(isTeamPlan({ baseTier: "free" })).toBe(false);
        expect(isTeamPlan({ baseTier: "pro" })).toBe(true);
    });

    it("answers even where two products share an id, which checkout refuses", () => {
        env.CREEM_PRODUCT_TEAM = "prod_same";
        env.CREEM_PRODUCT_TEAM_YEARLY = "prod_same";
        env.CREEM_YEARLY_CHECKOUT = "true";

        expect(isTeamLimitInForce()).toBe(true);
    });

    it("keeps an organization on Team while a payment is retried, and not once the subscription ended", () => {
        const products = { pro: "prod_pro", team: "prod_team" };

        expect(isTeamPlan({ baseTier: tierForSubscription({ priceId: "prod_team", state: "past_due" }, products) })).toBe(true);
        expect(isTeamPlan({ baseTier: tierForSubscription({ priceId: "prod_team", state: "trialing" }, products) })).toBe(true);
        expect(isTeamPlan({ baseTier: tierForSubscription({ priceId: "prod_team", state: "canceled" }, products) })).toBe(false);
    });
});

describe("requireTeamPlan", () => {
    let harness: ReturnType<typeof lunoraTest>;

    const organization = async (baseTier?: string): Promise<string> =>
        (await harness.run(
            async (ctx: any) => await ctx.db.insert("organization", { createdAt: 1, name: "Acme", slug: "acme", ...(baseTier && { baseTier }) }),
        )) as string;
    const ask = async (organizationId: string, check = requireTeamPlan) => await harness.run(async (ctx: any) => await check(ctx, organizationId));

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("refuses free with the code and the organization", async () => {
        const id = await organization("free");

        await expect(ask(id)).rejects.toMatchObject({ code: "FORBIDDEN", data: { code: "TEAM_PLAN_REQUIRED", organizationId: id } });
        await expect(ask(await organization())).rejects.toMatchObject({ data: { code: "TEAM_PLAN_REQUIRED" } });
    });

    it.each(["pro", "enterprise"])("lets %s through", async (tier) => {
        await expect(ask(await organization(tier))).resolves.toBeUndefined();
    });

    it("refuses an organization that is not there", async () => {
        await expect(ask("missing")).rejects.toMatchObject({ data: { code: "TEAM_PLAN_REQUIRED" } });
    });

    it("reads nothing while the limit is off", async () => {
        env.TEAM_PLAN_LIMITS = false;

        await expect(ask("missing")).resolves.toBeUndefined();
        await expect(harness.run(async (ctx: any) => await hasTeamPlan(ctx, "missing"))).resolves.toBe(true);
    });
});

describe("the reader of a hook", () => {
    const database = () =>
        createSqliteD1(`
CREATE TABLE "organization" ("id" TEXT PRIMARY KEY, "baseTier" TEXT);
CREATE TABLE "member" ("id" TEXT PRIMARY KEY, "userId" TEXT, "organizationId" TEXT, "role" TEXT);
INSERT INTO "organization" VALUES ('free-org', NULL), ('team-org', 'pro');
INSERT INTO "member" VALUES ('m1', 'u1', 'team-org', 'owner'), ('m2', 'u2', 'team-org', 'member');
`);

    it("answers the tier, the people and the role of the asking person", async () => {
        const read = createTeamPlanReader(database());

        await expect(read("team-org", "u1")).resolves.toStrictEqual({ baseTier: "pro", members: 2, role: "owner" });
        await expect(read("team-org", "stranger")).resolves.toStrictEqual({ baseTier: "pro", members: 2, role: null });
        await expect(read("free-org")).resolves.toStrictEqual({ baseTier: null, members: 0, role: null });
        await expect(read("nowhere")).resolves.toBeNull();
    });

    it("lets the add-member hook pass for an organization with no member yet, and for one on Team", async () => {
        const hooks = teamPlanOrganizationHooks(createTeamPlanReader(database()));

        await expect(hooks.beforeAddMember({ member: { organizationId: "free-org" } })).resolves.toBeUndefined();
        await expect(hooks.beforeAddMember({ member: { organizationId: "team-org" } })).resolves.toBeUndefined();
    });

    it("refuses a second member of a free organization with the code", async () => {
        const db = database();

        db.sqlite.exec(`INSERT INTO "member" VALUES ('m3', 'u3', 'free-org', 'owner')`);

        const hooks = teamPlanOrganizationHooks(createTeamPlanReader(db));

        await expect(hooks.beforeAddMember({ member: { organizationId: "free-org" } })).rejects.toMatchObject({
            body: { code: "TEAM_PLAN_REQUIRED", organizationId: "free-org" },
            status: "FORBIDDEN",
        });
    });

    it("does nothing without a reader or with the limit off", async () => {
        const db = database();

        db.sqlite.exec(`INSERT INTO "member" VALUES ('m3', 'u3', 'free-org', 'owner')`);

        await expect(teamPlanOrganizationHooks(undefined).beforeCreateInvitation({ invitation: { organizationId: "free-org" } })).resolves.toBeUndefined();

        env.TEAM_PLAN_LIMITS = false;
        await expect(
            teamPlanOrganizationHooks(createTeamPlanReader(db)).beforeCreateInvitation({ invitation: { organizationId: "free-org" } }),
        ).resolves.toBeUndefined();
        expect(db.log).toStrictEqual([]);
    });
});
