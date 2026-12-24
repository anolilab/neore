import { getModelRejectionReason, MODEL_LOOKUP, VOICE_TRANSCRIPTION_MODEL, VOICE_TRANSCRIPTION_PROVIDER } from "@neore/ai/models";
import { LunoraError } from "lunorash/server";

import type { ActionCtx } from "../../_generated/server";
import type { PolicySpace } from "./policy-space";
import { readOrganizationModelList } from "./model-filter-rules";
import { threadPolicySpace } from "./policy-space";

export const ORGANIZATION_MODEL_NOT_LISTED_MESSAGE = "Your organization's policy does not allow this model. Pick one of the models it allows.";

/**
 * Refuses a model, or a model of a provider, that an organization's policy does not list, for the media and voice calls that reach their provider without the
 * gateway's chat filter (image, video, music, speech and transcription). Only the organization's lists are judged here, never the
 * person's own filters, which these calls have never been held to. A policy that cannot be read refuses too.
 *
 * `space` is the call's space when the caller already holds it. `threadId` is the chat the call is for (the workflow sentinel `"workflow"` or none: no chat), `organizationId` the space the call
 * started in, for a call with no chat of its own. `organizationUnknown`: the request's sign-in could not be placed, so a chat with no organization of its own
 * (or no chat at all) is refused rather than judged personal.
 */
export const assertOrganizationAllowsModel = async (
    ctx: Pick<ActionCtx, "runQuery">,
    call: { modelId: string; organizationId?: string | null; organizationUnknown?: boolean; space?: PolicySpace; threadId?: string; userId: string },
): Promise<void> => {
    const hasChat = call.threadId !== undefined && call.threadId !== "workflow";
    // A caller that already holds the call's space (a session action) passes it; the others name the chat and the starting organization.
    const unknown = call.organizationUnknown === true;
    const space: PolicySpace =
        call.space ??
        (hasChat
            ? await threadPolicySpace(ctx, call.threadId!, call.organizationId, undefined, unknown)
            : { organizationId: call.organizationId ?? null, ...(unknown && !call.organizationId && { organizationUnknown: true as const }) });
    const list = await readOrganizationModelList(ctx, space, call.userId);

    if (list.kind === "none") {
        return;
    }

    // The voice transcription model is no registry model: its provider is the one the gateway route runs.
    const provider = MODEL_LOOKUP.get(call.modelId)?.provider ?? (call.modelId === VOICE_TRANSCRIPTION_MODEL ? VOICE_TRANSCRIPTION_PROVIDER : "");

    const rules = { ...(list.allowed && { allowedModels: [...list.allowed] }), ...(list.providers && { allowedProviders: [...list.providers] }) };

    if (getModelRejectionReason({ modelId: call.modelId, provider }, rules) !== null) {
        throw new LunoraError("FORBIDDEN", ORGANIZATION_MODEL_NOT_LISTED_MESSAGE);
    }
};

export { ORGANIZATION_MODEL_POLICY_MESSAGE, OrganizationModelPolicyError } from "./policy-space";
