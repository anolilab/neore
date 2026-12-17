/**
 * Reads a person's sensitive terms for a model call made from an action, and wraps the call's model with them. Every
 * model call that carries a person's text goes through here, the agent loop (`agent/client/stream-text.ts`) and each
 * utility call alike.
 */
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { LanguageModel } from "ai";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { createSensitiveTermMask, type SensitiveTermMask } from "./sensitive-terms";
import { withSensitiveTerms } from "./sensitive-terms-model";

/** The mask of the user's sensitive terms, or `undefined` when they have none. A column that will not decrypt fails the call. */
export const readSensitiveTermMask = async (ctx: Pick<ActionCtx, "runQuery">, userId: string): Promise<SensitiveTermMask | undefined> => {
    const terms = await ctx.runQuery(internal.chat.sensitive_terms_store.getSensitiveTermsQuery, { userId });

    return terms.length > 0 ? createSensitiveTermMask(terms) : undefined;
};

/** `model` masked with the person's terms. A call with no person (`userId` absent) gets the model unchanged. */
export const withUserSensitiveTerms = async (
    ctx: Pick<ActionCtx, "runQuery">,
    userId: string | null | undefined,
    model: LanguageModelV3,
): Promise<LanguageModelV3> => {
    if (!userId) {
        return model;
    }

    return withSensitiveTerms(model, await readSensitiveTermMask(ctx, userId));
};

/**
 * `model` for a call under `mask`. Every model the agents build is V3 and is wrapped. Any other kind (a string id, or a
 * model of another spec) cannot be wrapped here, so a person with terms is refused, never sent unmasked.
 */
export const maskCallModel = (mask: SensitiveTermMask | undefined, model: LanguageModel): LanguageModel => {
    if (!mask) {
        return model;
    }

    if (typeof model === "object" && model.specificationVersion === "v3") {
        return withSensitiveTerms(model, mask);
    }

    throw new Error("This model cannot be masked for the person's sensitive terms, so the call is refused.");
};

/** `model` for a call made for `userId`, masked with their terms. A call with no person gets the model unchanged. */
export const callModelFor = async (ctx: Pick<ActionCtx, "runQuery">, userId: string | null | undefined, model: LanguageModel): Promise<LanguageModel> => {
    if (!userId) {
        return model;
    }

    return maskCallModel(await readSensitiveTermMask(ctx, userId), model);
};

/**
 * The mask for a media prompt (an image or a video) of a run in `threadId`, or `undefined` when the person's terms stay out of
 * media. The prompt is a string, so the mask is applied to it directly: a media model is not a language model to wrap.
 */
export const mediaMaskFor = async (
    ctx: Pick<ActionCtx, "runQuery">,
    args: { organizationId?: string | null; threadId: Id<"threads">; userId: string },
): Promise<SensitiveTermMask | undefined> => {
    const enabled = await ctx.runQuery(internal.chat.sensitive_terms_store.getSensitiveTermsInMediaQuery, args);

    return enabled ? await readSensitiveTermMask(ctx, args.userId) : undefined;
};
