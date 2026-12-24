/**
 * An organization's model policy on the embedding model and the reranker: `providers.allowed` must name `cloudflare`, and
 * `models.allowed`, when set, must name each model's own id; the two lists apply independently; a personal run reads
 * nothing; a policy that cannot be read, or a space that could not be placed, allows neither. Listing the two ids opens no chat model.
 */
import { getModelRejectionReason, MODEL_REGISTRY } from "@neore/ai/models";
import { describe, expect, it, vi } from "vitest";

import { parseOrganizationPolicy } from "../../auth/lib/organization-policy";
import { EMBEDDING_MODEL_ID, RERANK_MODEL_ID, WORKERS_AI_PROVIDER } from "./embedding-model-ids";
import { embeddingSpace, organizationAllowsEmbeddingsOrThrow, organizationModelAccess, searchSpaceArgs, sessionEmbeddingSpace } from "./embedding-policy";
import { createGatewayEmbeddingModel } from "./gateway-embedding-model";
import type { PolicySpace } from "./policy-space";

const ORG_REF = "getOrganizationModelListQuery";
const THREAD_REF = "getThreadInternal";

type OrgAnswer = Error | { allowed?: string[]; kind: "list"; providers?: string[] } | { kind: "none" } | { kind: "refused" };

const ctxOf = (organization: OrgAnswer, thread: object | null | Error = null) => {
    const orgReads: unknown[] = [];
    const runQuery = vi.fn(async (reference: unknown, args: unknown) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes(THREAD_REF)) {
            if (thread instanceof Error) {
                throw thread;
            }

            return thread;
        }

        expect(name).toContain(ORG_REF);
        orgReads.push(args);

        if (organization instanceof Error) {
            throw organization;
        }

        return organization;
    });

    return { ctx: { runQuery } as never, orgReads, runQuery };
};

const ORGANIZATION: PolicySpace = { organizationId: "org-1" };
const BOTH = { embeddings: true, rerank: true };
const NEITHER = { embeddings: false, rerank: false };
const accessOf = async (organization: OrgAnswer, space: PolicySpace = ORGANIZATION) => await organizationModelAccess(ctxOf(organization).ctx, space, "member");

describe(organizationModelAccess, () => {
    it("reads no policy for a personal run and allows both", async () => {
        const { ctx, runQuery } = ctxOf({ kind: "refused" });

        expect(await organizationModelAccess(ctx, { organizationId: null }, "member")).toEqual(BOTH);
        expect(runQuery).not.toHaveBeenCalled();
    });

    it("allows neither, with no read, for a space that could not be placed", async () => {
        const { ctx, runQuery } = ctxOf({ kind: "none" });

        expect(await organizationModelAccess(ctx, { organizationId: null, organizationUnknown: true }, "member")).toEqual(NEITHER);
        expect(runQuery).not.toHaveBeenCalled();
    });

    it("allows both for an organization with no list, and reads the policy for the thread owner's membership", async () => {
        const { ctx, orgReads } = ctxOf({ kind: "none" });

        expect(await organizationModelAccess(ctx, { organizationId: "org-1", policyUserId: "owner" }, "member")).toEqual(BOTH);
        expect(orgReads).toEqual([{ organizationId: "org-1", policyUserId: "owner" }]);
    });

    it("allows neither when the providers do not name cloudflare, whatever the model list says", async () => {
        expect(await accessOf({ kind: "list", providers: ["openai", "anthropic"] })).toEqual(NEITHER);
        expect(await accessOf({ allowed: [EMBEDDING_MODEL_ID, RERANK_MODEL_ID], kind: "list", providers: ["openai"] })).toEqual(NEITHER);
    });

    it("allows both for providers naming cloudflare and no model list", async () => {
        expect(await accessOf({ kind: "list", providers: ["openai", WORKERS_AI_PROVIDER] })).toEqual(BOTH);
    });

    it("applies the model list on its own: no embedding without bge-m3, no rerank without bge-reranker-base", async () => {
        expect(await accessOf({ allowed: ["openai/gpt-5"], kind: "list" })).toEqual(NEITHER);
        expect(await accessOf({ allowed: ["openai/gpt-5", EMBEDDING_MODEL_ID], kind: "list" })).toEqual({ embeddings: true, rerank: false });
        expect(await accessOf({ allowed: ["openai/gpt-5", RERANK_MODEL_ID], kind: "list" })).toEqual({ embeddings: false, rerank: true });
        expect(await accessOf({ allowed: ["openai/gpt-5", EMBEDDING_MODEL_ID, RERANK_MODEL_ID], kind: "list" })).toEqual(BOTH);
    });

    it("needs both lists to pass: the model list cannot lift a provider list, nor the provider list a model list", async () => {
        expect(await accessOf({ allowed: [EMBEDDING_MODEL_ID, RERANK_MODEL_ID], kind: "list", providers: ["cloudflare"] })).toEqual(BOTH);
        expect(await accessOf({ allowed: ["openai/gpt-5"], kind: "list", providers: ["cloudflare"] })).toEqual(NEITHER);
        expect(await accessOf({ allowed: [EMBEDDING_MODEL_ID], kind: "list", providers: ["cloudflare"] })).toEqual({ embeddings: true, rerank: false });
    });

    it("fails closed when the policy cannot be read or is refused, and says a failed read was no answer", async () => {
        expect(await accessOf(new Error("policy read failed"))).toEqual({ ...NEITHER, unreadable: true });
        expect(await accessOf({ kind: "refused" })).toEqual({ ...NEITHER, unreadable: true });
        expect(await accessOf({ kind: "list", providers: ["openai"] })).not.toHaveProperty("unreadable");
    });
});

describe(embeddingSpace, () => {
    it("is the person's own with neither a chat nor an organization, and reads nothing", async () => {
        const { ctx, runQuery } = ctxOf({ kind: "none" });

        expect(await embeddingSpace(ctx, {})).toEqual({ organizationId: null });
        expect(runQuery).not.toHaveBeenCalled();
    });

    it("is the organization the run started in when no chat is named", async () => {
        expect(await embeddingSpace(ctxOf({ kind: "none" }).ctx, { organizationId: "org-1" })).toEqual({ organizationId: "org-1" });
    });

    it("takes the chat's own organization before the one the run started in, judged by the chat owner", async () => {
        const { ctx } = ctxOf({ kind: "none" }, { organizationId: "org-chat", userId: "owner" });

        expect(await embeddingSpace(ctx, { organizationId: "org-start", threadId: "thread-1" })).toEqual({ organizationId: "org-chat", policyUserId: "owner" });
    });

    it("is a space that could not be placed when the chat cannot be read, never a personal one", async () => {
        expect(await embeddingSpace(ctxOf({ kind: "none" }, null).ctx, { threadId: "thread-1" })).toEqual({ organizationId: null, organizationUnknown: true });
        expect(await embeddingSpace(ctxOf({ kind: "none" }, new Error("down")).ctx, { threadId: "thread-1" })).toEqual({
            organizationId: null,
            organizationUnknown: true,
        });
    });
});

describe("listing the two model ids", () => {
    it("is a list the policy parser accepts", () => {
        const parsed = parseOrganizationPolicy(
            JSON.stringify({
                models: { allowed: ["openai/gpt-5", EMBEDDING_MODEL_ID, RERANK_MODEL_ID] },
                providers: { allowed: ["openrouter", "cloudflare"] },
                schemaVersion: 1,
            }),
        );

        expect(parsed).toMatchObject({ ok: true });
    });

    it("opens no chat model: the registry knows neither id, and no model passes a list that names only them", () => {
        const ids = new Set(MODEL_REGISTRY.map((model) => model.id));

        expect(ids.has(EMBEDDING_MODEL_ID)).toBe(false);
        expect(ids.has(RERANK_MODEL_ID)).toBe(false);

        const rules = { allowedModels: [EMBEDDING_MODEL_ID, RERANK_MODEL_ID] };

        expect(MODEL_REGISTRY.filter((model) => getModelRejectionReason({ modelId: model.id, provider: model.provider }, rules) === null)).toEqual([]);
    });

    it("adds nothing to a list of chat models: only the listed chat model passes", () => {
        const [chat] = MODEL_REGISTRY;
        const rules = { allowedModels: [chat!.id, EMBEDDING_MODEL_ID, RERANK_MODEL_ID] };
        const passing = MODEL_REGISTRY.filter((model) => getModelRejectionReason({ modelId: model.id, provider: model.provider }, rules) === null);

        expect(passing.map((model) => model.id)).toEqual([chat!.id]);
    });

    it("names the ids the gateway adapter embeds with", () => {
        expect(createGatewayEmbeddingModel(async () => new Response("{}")).modelId).toBe(EMBEDDING_MODEL_ID);
    });
});

describe(sessionEmbeddingSpace, () => {
    const SESSION_REF = "getSessionOrganizationForCap";
    const sessionCtx = (identity: Record<string, unknown> | Error | null, placed: Error | { organizationId: string | null } | null) => {
        const runQuery = vi.fn(async (reference: unknown) => {
            expect(JSON.stringify(reference) + String(reference)).toContain(SESSION_REF);

            if (placed instanceof Error) {
                throw placed;
            }

            return placed;
        });
        const getIdentity = vi.fn(async () => {
            if (identity instanceof Error) {
                throw identity;
            }

            return identity;
        });

        return { ctx: { auth: { getIdentity }, runQuery } as never, runQuery };
    };

    it("is the person's own for an API key, which names no sign-in, and reads nothing", async () => {
        const { ctx, runQuery } = sessionCtx({ keyId: "key-1" }, null);

        expect(await sessionEmbeddingSpace(ctx, "member")).toEqual({ organizationId: null });
        expect(runQuery).not.toHaveBeenCalled();
    });

    it("is the organization a web session or an app grant is active in", async () => {
        expect(await sessionEmbeddingSpace(sessionCtx({ sessionId: "s-1" }, { organizationId: "org-a" }).ctx, "member")).toMatchObject({
            organizationId: "org-a",
        });
        expect(await sessionEmbeddingSpace(sessionCtx({ grantSessionId: "g-1" }, { organizationId: "org-a" }).ctx, "member")).toMatchObject({
            organizationId: "org-a",
        });
    });

    it("is the personal space for a session that is verified personal", async () => {
        expect(await sessionEmbeddingSpace(sessionCtx({ sessionId: "s-1" }, { organizationId: null }).ctx, "member")).toEqual({ organizationId: null });
    });

    it("is a space that could not be placed when the sign-in is not found, or any read fails", async () => {
        const unplaced = { organizationId: null, organizationUnknown: true };

        expect(await sessionEmbeddingSpace(sessionCtx({ sessionId: "gone" }, null).ctx, "member")).toEqual(unplaced);
        expect(await sessionEmbeddingSpace(sessionCtx({ sessionId: "s-1" }, new Error("down")).ctx, "member")).toEqual(unplaced);
        expect(await sessionEmbeddingSpace(sessionCtx(new Error("no identity"), null).ctx, "member")).toEqual(unplaced);
    });
});

describe(searchSpaceArgs, () => {
    it("carries the organization, or that the space could not be placed, and nothing for a personal space", () => {
        expect(searchSpaceArgs({ organizationId: null })).toEqual({});
        expect(searchSpaceArgs({ organizationId: "org-a" })).toEqual({ organizationId: "org-a" });
        expect(searchSpaceArgs({ organizationId: null, organizationUnknown: true })).toEqual({ organizationUnknown: true });
    });
});

describe(organizationAllowsEmbeddingsOrThrow, () => {
    it("answers an organization's yes or no, and throws on a policy it could not read", async () => {
        const ask = async (organization: OrgAnswer) => await organizationAllowsEmbeddingsOrThrow(ctxOf(organization).ctx, ORGANIZATION, "member");

        expect(await ask({ kind: "none" })).toBe(true);
        expect(await ask({ kind: "list", providers: ["openai"] })).toBe(false);
        await expect(ask(new Error("policy read failed"))).rejects.toThrow("could not be read");
    });
});
