import type { ModelFilterRules } from "@neore/ai/models";

import { resolveRetiredModelId } from "@neore/ai/models";
import { LunoraError } from "lunorash/server";

import type { ModelListState } from "../../auth/lib/run-settings";
import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { callOnShard } from "../../lib/cross-shard";
import type { ServiceFetch } from "../../lib/services";
import { servesUser } from "../../lib/shard-context";
import { getUtilityModel, NO_ALLOWED_UTILITY_MODEL_MESSAGE, NoAllowedUtilityModelError, withPaidPlanGrant } from "../../lib/utility-model";
import type { PolicySpace } from "./policy-space";
import { ORGANIZATION_MODEL_POLICY_MESSAGE, OrganizationModelPolicyError } from "./policy-space";
import { withUserSensitiveTerms } from "./sensitive-terms-read";

export const MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE = "Your model settings could not be read; try again.";

/**
 * The user's model filters could not be read. Not "no rules": a background call that carried on would send content to
 * a model the user may have forbidden, so it skips (or, for a gate, asks) like a call whose rules allow no model.
 */
export class ModelFilterRulesUnavailableError extends NoAllowedUtilityModelError {
    constructor() {
        super();
        this.message = MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE;
        this.name = "ModelFilterRulesUnavailableError";
    }
}

const FAILED = Symbol("read failed");

/** A query's answer, or `FAILED` when it threw (or could not be sent). */
const settled = async <T>(read: () => Promise<T>): Promise<T | typeof FAILED> => {
    try {
        return await read();
    } catch {
        return FAILED;
    }
};

/**
 * The user's model filters (`{}` when they set none), for a run to read once and hand to both the gateway models
 * (`getAgent({ modelFilterRules })`, which is where `requireZDR` / `denyDataCollection` reach the provider routing)
 * and `resolveBackupModelIds`. Every run path loads them here, so the chosen model and its backups are routed alike.
 * Background model calls (`getUtilityModel`) read them the same way, and the returned rules also carry whether the
 * user's plan opens paid-plan models, which `pickUtilityModelId` applies to its candidates.
 *
 * `space` is the run's space (`PolicySpace`, required): in an organization the owner's model list (`models.allowed` of its
 * policy) is merged in, so the rules a run reads can only be narrower than it. It fails closed: a policy that cannot be read
 * throws `OrganizationModelPolicyError`, never "no list".
 *
 * `space.planUserId` names whose plan opens paid-plan models when that is not the rules' owner: a collaborator's call on
 * the owner's thread runs under the owner's filters (privacy) but is paid for, and so graded, as the caller.
 *
 * The preferences are read on the user's OWN shard: a collaborator's turn on a shared thread runs on the owner's,
 * which holds no preferences row for them, and reading there would find no rules.
 *
 * Throws `ModelFilterRulesUnavailableError` when the read fails: that is not the same as "no rules". An unreadable
 * plan is just "free".
 */
export const loadModelFilterRules = async (ctx: Pick<ActionCtx, "runQuery">, userId: string, space: PolicySpace): Promise<ModelFilterRules> => {
    const [rules, list] = await Promise.all([loadUserModelFilterRules(ctx, userId, space.planUserId ?? userId), readOrganizationModelList(ctx, space, userId)]);

    return withOrganizationModelList(rules, list);
};

/** The user's own rules and plan grant, with no organization. */
const loadUserModelFilterRules = async (ctx: Pick<ActionCtx, "runQuery">, userId: string, planUserId: string): Promise<ModelFilterRules> => {
    const [preferences, plan] = await Promise.all([
        settled(async () =>
            servesUser(userId)
                ? await ctx.runQuery(internal.auth.functions.getAgentModulePreferencesQuery, { userId })
                : await callOnShard(internal.auth.functions.getAgentModulePreferencesQuery, { userId }, { shardKey: userId }),
        ),
        settled(async () => await ctx.runQuery(internal.auth.functions.getUserRunPlanQuery, { userId: planUserId })),
    ]);

    if (preferences === FAILED || preferences?.readFailed === true) {
        throw new ModelFilterRulesUnavailableError();
    }

    return withPaidPlanGrant(preferences?.modelFilterRules ?? {}, plan !== FAILED && plan !== null && (plan.isAdmin || plan.plan === "premium"));
};

/**
 * What the organization's policy says about models in `space`: no read at all for a personal run. A read that throws is a
 * refusal (`OrganizationModelPolicyError`): not knowing the policy is never "no policy".
 */
export const readOrganizationModelList = async (
    ctx: Pick<ActionCtx, "runQuery">,
    space: PolicySpace,
    fallbackPolicyUserId: string,
): Promise<Exclude<ModelListState, { kind: "refused" }>> => {
    if (!space.organizationId) {
        if (space.organizationUnknown) {
            throw new OrganizationModelPolicyError();
        }

        return { kind: "none" };
    }

    const state = await settled(
        async () =>
            await ctx.runQuery(internal.auth.organization_policy.getOrganizationModelListQuery, {
                organizationId: space.organizationId!,
                policyUserId: space.policyUserId ?? fallbackPolicyUserId,
            }),
    );

    if (state === FAILED || state.kind === "refused") {
        throw new OrganizationModelPolicyError();
    }

    return state.kind === "list"
        ? { kind: "list", ...(state.allowed && { allowed: state.allowed }), ...(state.providers && { providers: state.providers }) }
        : { kind: "none" };
};

/** Marks rules that carry an organization's model list (a symbol key: it survives a spread, and stays out of the gateway's JSON). */
const ORGANIZATION_MODEL_LIST = Symbol("neore.organizationModelList");

/** Whether `rules` carry an organization's model or provider list: a model of the user's own endpoint is outside every such list. */
export const organizationModelListApplies = (rules: ModelFilterRules): boolean => (rules as Record<symbol, unknown>)[ORGANIZATION_MODEL_LIST] === true;

/** `rules` with the organization's model and provider lists in force: allow lists intersect, so a member's own list can only narrow them. */
export const withOrganizationModelList = (rules: ModelFilterRules, list: ModelListState): ModelFilterRules =>
    list.kind === "list"
        ? ({
              ...mergeModelFilterRules(rules, {
                  ...(list.allowed && { allowedModels: [...list.allowed] }),
                  ...(list.providers && { allowedProviders: [...list.providers] }),
              }),
              [ORGANIZATION_MODEL_LIST]: true,
          } as ModelFilterRules)
        : rules;

const intersect = (a: string[] | undefined, b: string[] | undefined): string[] | undefined => {
    const left = a && a.length > 0 ? a : undefined;
    const right = b && b.length > 0 ? b : undefined;

    if (!left || !right) {
        return left ?? right;
    }

    const both = left.filter((entry) => right.includes(entry));

    // An empty allow-list reads as "no restriction", so two lists with nothing in common must stay non-empty and match nothing.
    return both.length > 0 ? both : [NOTHING_ALLOWED];
};

const NOTHING_ALLOWED = "\u{0}none";

/** An allow-list with each entry as the model that runs it, so a removed model's id and its replacement are one entry. */
const canonicalModels = (ids: string[] | undefined): string[] | undefined => (ids ? [...new Set(ids.map((id) => resolveRetiredModelId(id)))] : undefined);

const union = (a: string[] | undefined, b: string[] | undefined): string[] | undefined => (a || b ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);

/**
 * Rules a model must satisfy to serve two users at once: block lists join, allow lists intersect, and a ZDR or
 * data-collection requirement from either holds. The plan grant (a symbol key) is the first argument's: it is the
 * caller's, who pays.
 */
export const mergeModelFilterRules = (payer: ModelFilterRules, other: ModelFilterRules): ModelFilterRules => {
    const merged: ModelFilterRules = {
        ...payer,
        allowedModels: intersect(canonicalModels(payer.allowedModels), canonicalModels(other.allowedModels)),
        allowedProviders: intersect(payer.allowedProviders, other.allowedProviders),
        allowedRegions: intersect(payer.allowedRegions, other.allowedRegions),
        blockedModels: union(payer.blockedModels, other.blockedModels),
        blockedProviders: union(payer.blockedProviders, other.blockedProviders),
        blockedRegions: union(payer.blockedRegions, other.blockedRegions),
        denyDataCollection: payer.denyDataCollection === true || other.denyDataCollection === true ? true : undefined,
        requireZDR: payer.requireZDR === true || other.requireZDR === true ? true : undefined,
    };

    for (const key of Object.keys(merged) as (keyof ModelFilterRules)[]) {
        if (merged[key] === undefined) {
            delete merged[key];
        }
    }

    return merged;
};

/**
 * The rules for a call that carries the thread owner's content AND the caller's own input: both users' filters
 * apply, so the model is one each of them allows. The paying user's plan grades the paid-plan rule: the caller's by
 * default, or `planUserId` when someone else pays (the owner, for a collaborator who turned suggestions off). For the
 * owner's own call it is just their rules.
 */
export const loadSharedModelFilterRules = async (
    ctx: Pick<ActionCtx, "runQuery">,
    callerId: string,
    ownerId: string | undefined,
    space: PolicySpace,
): Promise<ModelFilterRules> => {
    const planUserId = space.planUserId ?? callerId;
    // The organization's list is read once, for the one space the call is in; the thread's owner's membership decides it.
    const list = await readOrganizationModelList(ctx, space, callerId);
    const caller = await loadUserModelFilterRules(ctx, callerId, planUserId);

    if (!ownerId || ownerId === callerId) {
        return withOrganizationModelList(caller, list);
    }

    return withOrganizationModelList(mergeModelFilterRules(caller, await loadUserModelFilterRules(ctx, ownerId, planUserId)), list);
};

/**
 * A background model for a user-facing action. With `filterUserId` (the thread owner) the call carries the owner's
 * content and the caller's input, so BOTH users' filter rules apply (`loadSharedModelFilterRules`); `userId` is the
 * caller who is metered and whose plan applies. Reading the rules and resolving the model share one failure
 * boundary, so a refusal (no allowed model) or an unreadable rules read both reach the client as a BAD_REQUEST that
 * says why, rather than as an internal error.
 */
export const getUtilityModelForUser = async (
    ctx: Pick<ActionCtx, "runQuery">,
    gateway: ServiceFetch,
    context: { filterUserId?: string; space: PolicySpace; threadId?: string; userId: string },
    preferred?: string,
): ReturnType<typeof getUtilityModel> => {
    try {
        const { filterUserId, space, ...who } = context;

        // The model carries the person's own text (their sensitive terms are masked; `filterUserId` only shares the rules).
        return await withUserSensitiveTerms(
            ctx,
            who.userId,
            await getUtilityModel(gateway, { ...who, rules: await loadSharedModelFilterRules(ctx, who.userId, filterUserId, space) }, preferred),
        );
    } catch (error) {
        if (error instanceof OrganizationModelPolicyError) {
            throw new LunoraError("BAD_REQUEST", ORGANIZATION_MODEL_POLICY_MESSAGE);
        }

        if (error instanceof ModelFilterRulesUnavailableError) {
            throw new LunoraError("BAD_REQUEST", MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE);
        }

        throw error instanceof NoAllowedUtilityModelError ? new LunoraError("BAD_REQUEST", NO_ALLOWED_UTILITY_MODEL_MESSAGE) : error;
    }
};
