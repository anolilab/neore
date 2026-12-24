/**
 * Whether an organization's model policy lets a run's text go to the embedding model and the reranker. Both are Workers AI
 * models no one picks, so the policy applies to them as to any model: `providers.allowed` must name `cloudflare`, and
 * `models.allowed`, when it is set, must name the model's own id (`bge-m3`, `bge-reranker-base`). The two lists apply
 * independently. A policy that cannot be read, or a space that could not be placed, allows neither (fail closed): the caller
 * then searches by keyword and skips the rerank.
 *
 * The user's own rules are judged apart (`embeddingModelAllowed`): they carry a member's chat-model lists that are not about
 * these models, so the organization's lists are read here from the policy itself and never from the merged rules.
 */
import { getModelRejectionReason } from "@neore/ai/models";

import type { ActionCtx } from "../../_generated/server";
import { EMBEDDING_MODEL_ID, RERANK_MODEL_ID, WORKERS_AI_PROVIDER } from "./embedding-model-ids";
import { requestSignIn } from "../../auth/lib/request-sign-in";
import { readOrganizationModelList } from "./model-filter-rules";
import type { PolicySpace } from "./policy-space";
import { PERSONAL_SPACE, threadPolicySpace } from "./policy-space";
import { sessionPolicySpace } from "./session-space";

export interface OrganizationModelAccess {
    readonly embeddings: boolean;
    readonly rerank: boolean;
    /** The policy could not be read: both are refused, but not because the organization said no, so a background job retries instead of parking. */
    readonly unreadable?: true;
}

const OPEN: OrganizationModelAccess = { embeddings: true, rerank: true };
const CLOSED: OrganizationModelAccess = { embeddings: false, rerank: false };
const UNREADABLE: OrganizationModelAccess = { embeddings: false, rerank: false, unreadable: true };

/**
 * What the organization of `space` lets the run send to the embedding model and the reranker. A personal space reads no policy
 * and allows both; a space that could not be placed, or a read that fails, allows neither.
 */
export const organizationModelAccess = async (ctx: Pick<ActionCtx, "runQuery">, space: PolicySpace, userId: string): Promise<OrganizationModelAccess> => {
    if (!space.organizationId) {
        return space.organizationUnknown === true ? CLOSED : OPEN;
    }

    try {
        const list = await readOrganizationModelList(ctx, space, userId);

        if (list.kind === "none") {
            return OPEN;
        }

        const rules = { ...(list.allowed && { allowedModels: [...list.allowed] }), ...(list.providers && { allowedProviders: [...list.providers] }) };
        const allows = (modelId: string): boolean => getModelRejectionReason({ modelId, provider: WORKERS_AI_PROVIDER }, rules) === null;

        return { embeddings: allows(EMBEDDING_MODEL_ID), rerank: allows(RERANK_MODEL_ID) };
    } catch {
        return UNREADABLE;
    }
};

const UNPLACED: PolicySpace = { organizationId: null, organizationUnknown: true };

/**
 * The space of a session action that names no chat (the palette's meaning search, the public knowledge search): the request's own
 * sign-in, placed on the server (`sessionPolicySpace`). A sign-in that cannot be placed is a space that could not be placed. A request
 * that names no sign-in at all is an API key, which belongs to no organization: it is the person's own.
 */
export const sessionEmbeddingSpace = async (ctx: Pick<ActionCtx, "auth" | "runQuery">, userId: string): Promise<PolicySpace> => {
    try {
        if (requestSignIn(await ctx.auth.getIdentity()) === undefined) {
            return PERSONAL_SPACE;
        }

        return await sessionPolicySpace(ctx, userId);
    } catch {
        return UNPLACED;
    }
};

/** A space as the arguments of `knowledge_retrieve.search` carry it. */
export const searchSpaceArgs = (space: PolicySpace): { organizationId?: string; organizationUnknown?: true } => {
    return {
        ...(space.organizationId && { organizationId: space.organizationId }),
        ...(space.organizationUnknown === true && { organizationUnknown: true as const }),
    };
};

/** Whether the organization of `space` lets the run's text go to the embedding model (`organizationModelAccess`). */
export const organizationAllowsEmbeddings = async (ctx: Pick<ActionCtx, "runQuery">, space: PolicySpace, userId: string): Promise<boolean> => {
    const access = await organizationModelAccess(ctx, space, userId);

    return access.embeddings;
};

/** The organization's model policy could not be read: no answer, so a job the scheduler retries fails with it instead of recording a refusal. */
export class OrganizationPolicyUnreadableError extends Error {
    constructor() {
        super("The organization's model policy could not be read");
        this.name = "OrganizationPolicyUnreadableError";
    }
}

/**
 * As {@link organizationAllowsEmbeddings}, but a policy that could not be read throws, for a job the scheduler retries: an
 * organization's "no" is an answer to record, a failed read is not.
 */
export const organizationAllowsEmbeddingsOrThrow = async (ctx: Pick<ActionCtx, "runQuery">, space: PolicySpace, userId: string): Promise<boolean> => {
    const access = await organizationModelAccess(ctx, space, userId);

    if (access.unreadable) {
        throw new OrganizationPolicyUnreadableError();
    }

    return access.embeddings;
};

/**
 * The space of a call that carries a run's text, as `policyOrganizationOf` places a run: the chat's own organization first,
 * and `organizationId` (the one the run started in) only for a chat with none. A chat that cannot be read is a space that
 * could not be placed, never a personal one. With no chat, `organizationId` is the space; with neither the call is the
 * person's own and reads nothing.
 */
export const embeddingSpace = async (ctx: Pick<ActionCtx, "runQuery">, run: { organizationId?: string | null; threadId?: string }): Promise<PolicySpace> => {
    if (run.threadId === undefined) {
        return run.organizationId ? { organizationId: run.organizationId } : PERSONAL_SPACE;
    }

    try {
        return await threadPolicySpace(ctx, run.threadId, run.organizationId);
    } catch {
        return UNPLACED;
    }
};
