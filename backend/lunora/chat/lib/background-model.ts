import { type ModelFilterRules, requiresPaidPlan } from "@neore/ai/models";

import type { ActionCtx } from "../../_generated/server";
import { pickUtilityModelId } from "../../lib/utility-model";
import type { PolicySpace } from "./policy-space";
import { loadModelFilterRules, loadSharedModelFilterRules } from "./model-filter-rules";

/**
 * The model for a background agent call that builds its own agent (titles, categories, summaries, follow-ups):
 * `preferred`, or the first fallback the user's model filter rules allow, with the rules to hand to
 * `getAgent({ modelFilterRules })`. `undefined` when the rules allow none, or when the organization's policy cannot be read: the caller skips
 * its step. `space` is the call's space (required: the organization's model list applies in it); `space.planUserId` is whose plan opens paid models when the
 * rules' owner is not the one paying.
 *
 * `billedUserId` is set only when the model chosen is outside the free tier (a paid fallback): the platform's own
 * default stays unmetered, as before, while a model the user's plan unlocked is metered to `planUserId` (the payer, else `userId`).
 *
 * `sharedWithCaller` is for a call whose prompt also carries the caller's own input (`getAgentForUser`, a collaborator's
 * follow-up): the model must then satisfy the caller's rules as well as `userId`'s, whoever pays (`planUserId`).
 */
export const resolveBackgroundModel = async (
    ctx: Pick<ActionCtx, "runQuery">,
    userId: string | undefined,
    preferred: string,
    space: PolicySpace & { sharedWithCaller?: string },
): Promise<{ billedUserId?: string; model: string; modelFilterRules: ModelFilterRules } | undefined> => {
    // Unreadable rules skip the step: picking a model without them could send the content to one the user forbade.
    const { planUserId, sharedWithCaller } = space;
    let load: Promise<ModelFilterRules>;

    if (!userId) {
        load = Promise.resolve({});
    } else if (sharedWithCaller) {
        // The plan that grades the paid fallback is the payer's, the same payer `billedUserId` names below.
        load = loadSharedModelFilterRules(ctx, sharedWithCaller, userId, { ...space, planUserId: planUserId ?? userId });
    } else {
        load = loadModelFilterRules(ctx, userId, space);
    }

    const modelFilterRules = await load.catch(() => undefined);

    if (modelFilterRules === undefined) {
        return undefined;
    }

    const model = pickUtilityModelId(modelFilterRules, preferred);

    if (model === undefined) {
        return undefined;
    }

    const billedUserId = requiresPaidPlan({ id: model }) ? (planUserId ?? userId) : undefined;

    return { ...(billedUserId && { billedUserId }), model, modelFilterRules };
};
