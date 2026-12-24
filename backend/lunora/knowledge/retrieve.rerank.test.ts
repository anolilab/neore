/**
 * The reranker reorders the fused candidates; whatever goes wrong with it, the
 * caller still gets the fused order cut to five.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import { applyRerank, RERANK_CANDIDATES, searchKnowledgeBase } from "./retrieve";

const mocks = vi.hoisted(() => {
    return {
        callOnShard: vi.fn(async () => []),
        embeddingModelAllowed: vi.fn(() => true),
        embedMany: vi.fn(async () => {
            return { embeddings: [Array.from({ length: 768 }, (_unused, index) => index / 768)] };
        }),
        gateway: vi.fn(),
    };
});

vi.mock("../chat/lib/gateway-embedding-model", () => {
    return {
        createGatewayEmbeddingModel: () => {
            return {};
        },
        embeddingModelAllowed: mocks.embeddingModelAllowed,
    };
});
vi.mock("../agent/client/search", () => {
    return { embedMany: mocks.embedMany };
});
vi.mock("../agent/vector/index", () => {
    return { searchVectors: async () => [] };
});
vi.mock("../lib/cross-shard", () => {
    return { callOnShard: mocks.callOnShard };
});
vi.mock("../lib/services", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/services")>()), gatewayFetch: () => mocks.gateway };
});

const hit = (n: number) => {
    return { chunkId: `c${String(n)}`, chunkIndex: n, content: `chunk ${String(n)}`, fileId: "f", fileName: "f.md", score: 1 / (60 + n) };
};
const candidates = (count: number) => Array.from({ length: count }, (_, i) => hit(i + 1));

describe(applyRerank, () => {
    it("is the fused order cut to five without scores", () => {
        expect(applyRerank(candidates(12), null).map((h) => h.chunkId)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
        expect(applyRerank(candidates(12), []).map((h) => h.chunkId)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    });

    it("leaves five or fewer candidates alone", () => {
        const few = candidates(4);

        expect(applyRerank(few, [{ index: 3, score: 1 }])).toEqual(few);
    });

    it("promotes a candidate the reranker rates far above the rest", () => {
        const scores = candidates(12).map((_, index) => {
            return { index, score: index === 9 ? 0.99 : 0.1 - index / 1000 };
        });
        const ids = applyRerank(candidates(12), scores).map((h) => h.chunkId);

        expect(ids).toContain("c10");
        expect(ids[0]).toBe("c1");
        expect(ids).toHaveLength(5);
    });

    it("cannot bury what the fusion ranked first by reversing the order", () => {
        const reversed = candidates(12).map((_, index) => {
            return { index, score: index };
        });

        expect(applyRerank(candidates(12), reversed).map((h) => h.chunkId)).toContain("c1");
    });

    it("keeps the fused order when the reranker scored only some of the candidates", () => {
        const ids = applyRerank(candidates(12), [{ index: 11, score: 0.01 }]).map((h) => h.chunkId);

        expect(ids).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    });

    it("ignores scores for candidates that do not exist", () => {
        const ids = applyRerank(candidates(8), [
            { index: 99, score: 1 },
            { index: 7, score: 0.5 },
        ]).map((h) => h.chunkId);

        expect(ids).toHaveLength(5);
    });
});

describe("searchKnowledgeBase reranking", () => {
    const ctx = {
        runQuery: vi.fn(async (reference: unknown) => {
            if (reference === internal.knowledge.functions.getIndexedFileIds) {
                return ["own-1"];
            }

            if (reference === internal.knowledge.functions.keywordSearchChunks) {
                return candidates(RERANK_CANDIDATES);
            }

            return [];
        }),
    } as never;

    beforeEach(() => {
        mocks.gateway.mockReset();
        mocks.embedMany.mockClear();
    });

    it("sends the candidates to the gateway and returns five", async () => {
        mocks.gateway.mockResolvedValue(
            Response.json({
                results: Array.from({ length: RERANK_CANDIDATES }, (_, index) => {
                    return { index, score: index === 9 ? 0.99 : 0.1 };
                }),
            }),
        );

        const hits = await searchKnowledgeBase(ctx, { query: "what is c10", userId: "u" });
        const [url, init] = mocks.gateway.mock.calls[0] as [string, { body: string }];
        const body = JSON.parse(init.body) as { documents: string[]; query: string };

        expect(url).toContain("/internal/rerank");
        expect(body.documents).toHaveLength(RERANK_CANDIDATES);
        expect(body.query).toBe("what is c10");
        expect(hits).toHaveLength(5);
        expect(hits.map((h) => h.chunkId)).toContain("c10");
    });

    it.each([
        ["503 (no reranker bound)", () => new Response("{}", { status: 503 })],
        ["a malformed body", () => Response.json({ nope: true })],
    ])("keeps the fused order on %s", async (_name, make) => {
        mocks.gateway.mockResolvedValue(make());

        const hits = await searchKnowledgeBase(ctx, { query: "q", userId: "u" });

        expect(hits.map((h) => h.chunkId)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    });

    it("keeps the fused order when the gateway call throws", async () => {
        mocks.gateway.mockRejectedValue(new Error("network"));
        vi.spyOn(console, "warn").mockImplementation(() => undefined);

        const hits = await searchKnowledgeBase(ctx, { query: "q", userId: "u" });

        expect(hits.map((h) => h.chunkId)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    });
});

describe("searchKnowledgeBase under an organization's model list", () => {
    type OrgAnswer = Error | { allowed?: string[]; kind: "list"; providers?: string[] } | { kind: "none" };

    const orgReads: unknown[] = [];
    const ctxOf = (organization: OrgAnswer) =>
        ({
            runQuery: vi.fn(async (reference: unknown, args: unknown) => {
                if (reference === internal.knowledge.functions.getIndexedFileIds) {
                    return ["own-1"];
                }

                if (reference === internal.knowledge.functions.keywordSearchChunks) {
                    return candidates(RERANK_CANDIDATES);
                }

                if (String(reference).includes("getOrganizationModelListQuery") || JSON.stringify(reference).includes("getOrganizationModelListQuery")) {
                    orgReads.push(args);

                    if (organization instanceof Error) {
                        throw organization;
                    }

                    return organization;
                }

                return [];
            }),
        }) as never;
    const answer = () =>
        mocks.gateway.mockResolvedValue(
            Response.json({
                results: Array.from({ length: RERANK_CANDIDATES }, (_, index) => {
                    return { index, score: index === 9 ? 0.99 : 0.1 };
                }),
            }),
        );
    const search = async (organization: OrgAnswer, organizationId: string | null = "org-a") =>
        await searchKnowledgeBase(ctxOf(organization), { query: "what is c10", userId: "u", ...(organizationId && { organizationId }) });

    beforeEach(() => {
        mocks.gateway.mockReset();
        mocks.embedMany.mockClear();
        mocks.embeddingModelAllowed.mockReturnValue(true);
        orgReads.length = 0;
        answer();
    });

    it("leaves a personal search's rerank alone when its own rules refuse the embedding model: only the query goes unembedded", async () => {
        mocks.embeddingModelAllowed.mockReturnValue(false);

        await search({ kind: "none" }, null);

        expect(orgReads).toEqual([]);
        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(mocks.gateway).toHaveBeenCalledTimes(1);
    });

    it("reads no policy for a personal search, which embeds and reranks as before", async () => {
        await search({ kind: "none" }, null);

        expect(orgReads).toEqual([]);
        expect(mocks.embedMany).toHaveBeenCalledTimes(1);
        expect(mocks.gateway).toHaveBeenCalledTimes(1);
    });

    it("keeps the keyword results and sends nothing to Workers AI when the providers do not name cloudflare", async () => {
        const hits = await search({ kind: "list", providers: ["openai"] });

        expect(hits.map((h) => h.chunkId)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(mocks.gateway).not.toHaveBeenCalled();
    });

    it("applies the model list on its own: bge-m3 keeps the query embedding, bge-reranker-base the rerank", async () => {
        await search({ allowed: ["bge-m3"], kind: "list", providers: ["cloudflare"] });
        expect(mocks.embedMany).toHaveBeenCalledTimes(1);
        expect(mocks.gateway).not.toHaveBeenCalled();

        mocks.embedMany.mockClear();
        await search({ allowed: ["bge-reranker-base"], kind: "list" });
        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(mocks.gateway).toHaveBeenCalledTimes(1);

        mocks.gateway.mockClear();
        answer();
        await search({ allowed: ["bge-m3", "bge-reranker-base"], kind: "list", providers: ["cloudflare"] });
        expect(mocks.embedMany).toHaveBeenCalledTimes(1);
        expect(mocks.gateway).toHaveBeenCalledTimes(1);
    });

    it("sends nothing to Workers AI for a model list naming chat models only", async () => {
        await search({ allowed: ["openai/gpt-5"], kind: "list" });

        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(mocks.gateway).not.toHaveBeenCalled();
    });

    it("fails closed when the policy cannot be read", async () => {
        const hits = await search(new Error("policy read failed"));

        expect(hits).toHaveLength(5);
        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(mocks.gateway).not.toHaveBeenCalled();
    });

    it("fails closed for a run whose space could not be placed", async () => {
        const hits = await searchKnowledgeBase(ctxOf({ kind: "none" }), { organizationUnknown: true, query: "what is c10", userId: "u" });

        expect(hits).toHaveLength(5);
        expect(orgReads).toEqual([]);
        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(mocks.gateway).not.toHaveBeenCalled();
    });
});
