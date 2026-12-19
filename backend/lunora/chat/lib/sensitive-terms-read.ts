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
import { policyOrganizationOf } from "../../auth/lib/run-settings";
import { callOnShard } from "../../lib/cross-shard";
import { servesUser } from "../../lib/shard-context";
import { createSensitiveTermMask, type SensitiveTermMask } from "./sensitive-terms";
import { withSensitiveTerms } from "./sensitive-terms-model";

/**
 * The person's terms are stored on their own shard. A run on another shard (a collaborator's turn in a shared thread runs on the
 * owner's) reads them there, so a missing row on this shard is never taken for "no terms".
 */
export const readSensitiveTermMask = async (ctx: Pick<ActionCtx, "runQuery">, userId: string): Promise<SensitiveTermMask | undefined> => {
    const entries = servesUser(userId)
        ? await ctx.runQuery(internal.chat.sensitive_terms_store.getSensitiveTermsQuery, { userId })
        : await callOnShard(internal.chat.sensitive_terms_store.getSensitiveTermsQuery, { userId }, { shardKey: userId });

    return entries.length > 0 ? createSensitiveTermMask(entries) : undefined;
};

/**
 * Whether `text` spells one of the terms of any of `userIds` (each person's list read once). Text that does is not kept
 * where another member could read it, so the caller drops it.
 */
export const holdsSensitiveTerm = async (
    ctx: Pick<ActionCtx, "runQuery">,
    userIds: ReadonlyArray<string | null | undefined>,
    text: string,
): Promise<boolean> => {
    const people = new Set(userIds);

    for (const userId of people) {
        if (!userId) {
            continue;
        }

        const mask = await readSensitiveTermMask(ctx, userId);

        if (mask && mask.mask(text) !== text) {
            return true;
        }
    }

    return false;
};

/** `model` masked with the person's terms. A call with no person (`userId` absent) gets the model unchanged. */
export const withUserSensitiveTerms = async (
    ctx: Pick<ActionCtx, "runQuery">,
    userId: string | null | undefined,
    model: LanguageModelV3,
    asJson = false,
): Promise<LanguageModelV3> => {
    if (!userId) {
        return model;
    }

    return withSensitiveTerms(model, await readSensitiveTermMask(ctx, userId), asJson);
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
 * The mask for a media prompt (an image, a video or speech) of a run in `threadId`, or `undefined` when the person's terms stay
 * out of media. The prompt is a string, so the mask is applied to it directly: a media model is not a language model to wrap.
 * The organization policy is the thread owner's (a collaborator's run is held to the owner's lock). A workflow run names no
 * thread (`"workflow"`), so its space is the one it started in.
 */
export const mediaMaskFor = async (
    ctx: Pick<ActionCtx, "runQuery">,
    args: { organizationId?: string | null; threadId?: string; userId: string },
): Promise<SensitiveTermMask | undefined> => {
    // No thread (speech) or the workflow sentinel: the space is the one the caller names, or none.
    const thread =
        args.threadId === undefined || args.threadId === "workflow"
            ? null
            : await ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: args.threadId as Id<"threads"> });
    const query = {
        organizationId: policyOrganizationOf(thread, args.organizationId),
        policyUserId: thread?.userId ?? args.userId,
        userId: args.userId,
    };
    const enabled = servesUser(args.userId)
        ? await ctx.runQuery(internal.chat.sensitive_terms_store.getSensitiveTermsInMediaQuery, query)
        : await callOnShard(internal.chat.sensitive_terms_store.getSensitiveTermsInMediaQuery, query, { shardKey: args.userId });

    return enabled ? await readSensitiveTermMask(ctx, args.userId) : undefined;
};
