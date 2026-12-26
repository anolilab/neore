/**
 * Whether an organization is on the Team plan, and the one refusal every way of adding people gives when it is not.
 *
 * Team is stored as `organization.baseTier` `pro` (`billing/plans.ts`), and `enterprise` includes it. A PERSON's own Pro is on `user.baseTier`
 * and must never count here, so nothing in this file reads `resolveUserPlan` or the caller's plan.
 *
 * Nothing is limited unless `TEAM_PLAN_LIMITS` is on AND this installation can sell Team (a Creem key and a Team product, {@link isTeamLimitInForce}): a self-hosted or test
 * installation has nothing to buy. Everything that adds a person or a team, sets up or tightens a security feature, or reads the organization's usage
 * analytics or audit log asks {@link isTeamPlan}, {@link requireTeamPlan} or, in a better-auth hook with no `ctx.db`, the {@link TeamPlanReader}.
 * Removing, leaving, taking a rule back or loosening it, repairing, and enforcing a rule that is set never ask.
 */
import type { D1DatabaseLike } from "@lunora/d1";
import { LunoraError } from "lunorash/server";

import type { QueryCtx } from "../_generated/server";
import { CREEM_API_KEY, CREEM_PRODUCT_TEAM, CREEM_PRODUCT_TEAM_YEARLY, CREEM_YEARLY_CHECKOUT, TEAM_PLAN_LIMITS } from "../env";
import { ERROR_CODES, getErrorMessage } from "../lib/error-codes";

export const { TEAM_PLAN_REQUIRED } = ERROR_CODES;

/** The tiers of an organization on Team: `pro` is how Team is stored, `enterprise` includes it. */
const TEAM_TIERS: ReadonlySet<string> = new Set(["enterprise", "pro"]);

/**
 * Whether the limit holds: the switch is on and Team can be bought here, as checkout decides it (`billing/checkout.ts#assertConfigured`,
 * `billing/products.ts#checkoutProducts`): there is a Creem key, and a Team product, the yearly one only while yearly checkout is open.
 * Read without `checkoutProducts`, which throws on a repeated id: this must answer, not fail a sign-in.
 */
export const isTeamLimitInForce = (): boolean =>
    TEAM_PLAN_LIMITS &&
    CREEM_API_KEY.trim() !== "" &&
    (CREEM_PRODUCT_TEAM.trim() !== "" || (CREEM_YEARLY_CHECKOUT === "true" && CREEM_PRODUCT_TEAM_YEARLY.trim() !== ""));

/** Whether the organization may add people and teams: the limit is not in force, or its tier is Team's. An unknown tier, or no organization, is not. */
export const isTeamPlan = (organization: { baseTier?: null | string } | null | undefined): boolean =>
    !isTeamLimitInForce() || (organization?.baseTier != null && TEAM_TIERS.has(organization.baseTier));

/** The refusal, with the organization it is about so a screen can offer the checkout for it. */
export const teamPlanRequired = (organizationId: string): LunoraError =>
    new LunoraError("FORBIDDEN", getErrorMessage(TEAM_PLAN_REQUIRED), { data: { code: TEAM_PLAN_REQUIRED, organizationId } });

/**
 * Throws {@link TEAM_PLAN_REQUIRED} unless the organization is on Team. Read from the primary: a replica that has not seen a payment yet would
 * refuse the person who just paid, and one that has not seen the end of Team would let somebody in. With the limit off it reads nothing.
 */
export const requireTeamPlan = async (ctx: Pick<QueryCtx, "db">, organizationId: string): Promise<void> => {
    if (!(await hasTeamPlan(ctx, organizationId))) {
        throw teamPlanRequired(organizationId);
    }
};

/** The same question as {@link requireTeamPlan}, answered as a boolean for a caller with its own refusal form, such as SCIM. */
export const hasTeamPlan = async (ctx: Pick<QueryCtx, "db">, organizationId: string): Promise<boolean> => {
    if (!isTeamLimitInForce()) {
        return true;
    }

    const organization = await ctx.db.organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", organizationId) } });

    return isTeamPlan(organization);
};

/** What a better-auth hook needs of an organization: its tier, how many people it has, and the organization role of one given person (`null`: not a member). */
export interface TeamPlanFacts {
    baseTier: null | string;
    members: number;
    role: null | string;
}

/** Reads {@link TeamPlanFacts}, or `null` for no such organization. Raw and primary: better-auth's own adapter does not return `baseTier`. */
export type TeamPlanReader = (organizationId: string, userId?: string) => Promise<TeamPlanFacts | null>;

const FACTS_SQL = `SELECT o."baseTier" AS baseTier, (SELECT COUNT(*) FROM "member" m WHERE m."organizationId" = o."id") AS members, (SELECT m."role" FROM "member" m WHERE m."organizationId" = o."id" AND m."userId" = ? LIMIT 1) AS role FROM "organization" o WHERE o."id" = ?`;

/** Over the Worker's D1 binding, which reads the primary. Throws when D1 cannot be read: a hook must not guess who may add people. */
export const createTeamPlanReader =
    (database: Pick<D1DatabaseLike, "prepare">): TeamPlanReader =>
    async (organizationId, userId) => {
        const row = await database
            .prepare(FACTS_SQL)
            .bind(userId ?? "", organizationId)
            .first<{ baseTier: null | string; members: number; role: null | string }>();

        return row === null ? null : { baseTier: row.baseTier, members: Number(row.members), role: row.role };
    };
