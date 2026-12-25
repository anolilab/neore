/**
 * An extraction in an organization: the facts are embedded for vector dedup only when the organization lists the embedding
 * model, and a revision hands the organization to the re-embed job. Without a vector a fact is still saved, and found by keyword.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { extractMemories } from "./extract";

const { embedMany, generateText, organizationList, registry, searchVectors } = vi.hoisted(() => {
    return { embedMany: vi.fn(), generateText: vi.fn(), organizationList: vi.fn(), registry: new Map<string, unknown>(), searchVectors: vi.fn() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
// The chat belongs to an organization: its model list decides whether the facts are embedded.
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: "org-a" };
        },
        threadPolicySpace: async () => {
            return { organizationId: "org-a" };
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
        readOrganizationModelList: organizationList,
    };
});
vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
        NoAllowedUtilityModelError: class extends Error {},
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});
vi.mock("../agent/client/search", () => {
    return { embedMany };
});
vi.mock("../agent/vector/index", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../agent/vector/index")>()), searchVectors };
});
vi.mock("../chat/lib/gateway-embedding-model", () => {
    return {
        createGatewayEmbeddingModel: () => {
            return {};
        },
        embeddingModelAllowed: () => true,
    };
});

const USER = "user-a";
const FACT = "The user owns a blue vase from Lisbon";
const VECTOR = Array.from({ length: 128 }, (_, axis) => (axis === 0 ? 1 : 0));

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
    registerModule(registry, "memory_functions", await import("./functions"));
    registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
    registerModule(registry, "agent_vector", await import("../agent/vector/index"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    embedMany.mockImplementation(async (_ctx: unknown, { values }: { values: string[] }) => {
        return { embeddings: values.map(() => VECTOR) };
    });
    generateText.mockResolvedValue({ output: { facts: [{ confidence: 90, importance: 80, memory: FACT, quote: "blue vase in Lisbon", type: "activity" }] } });

    threadId = await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });
        // A fact is filed only under an organization the person belongs to.
        await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: USER });

        return await ctx.db.insert("threads", { status: "regular", title: "Vases", updatedAt: Date.now(), userId: USER });
    });
});

afterEach(() => {
    harness.close();
    embedMany.mockReset();
    generateText.mockReset();
    searchVectors.mockReset();
    organizationList.mockReset();
});

describe("extraction in an organization's chat", () => {
    const extract = async () =>
        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(extractMemories, {
                    assistantResponse: "A lovely vase.",
                    quotablePrompt: "I bought a blue vase in Lisbon, please remember that about me",
                    threadId,
                    userId: USER,
                    userMessage: "I bought a blue vase in Lisbon, please remember that about me",
                }),
        );
    const rows = async () => {
        const stored = (await harness.run(async (ctx: any) => await ctx.db.query("memories").collect())) as { embeddingId?: string; memory: string }[];

        return stored;
    };

    it("embeds nothing and still saves the fact when the organization lists no cloudflare provider", async () => {
        organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });
        searchVectors.mockResolvedValue([]);

        await extract();

        expect(embedMany).not.toHaveBeenCalled();
        const saved = await rows();

        expect(saved.map((row) => row.memory)).toEqual([FACT]);
    });

    it("embeds nothing when the model list lacks bge-m3, a reranker alone does not open it", async () => {
        organizationList.mockResolvedValue({ allowed: ["bge-reranker-base"], kind: "list", providers: ["cloudflare"] });
        searchVectors.mockResolvedValue([]);

        await extract();

        expect(embedMany).not.toHaveBeenCalled();
        expect(await rows()).toHaveLength(1);
    });

    it("embeds the facts when the organization lists bge-m3 and cloudflare", async () => {
        organizationList.mockResolvedValue({ allowed: ["bge-m3"], kind: "list", providers: ["cloudflare"] });
        searchVectors.mockResolvedValue([]);

        await extract();

        expect(embedMany).toHaveBeenCalled();
    });

    it("fails closed when the organization's policy cannot be read", async () => {
        organizationList.mockRejectedValue(new Error("policy read failed"));
        searchVectors.mockResolvedValue([]);

        await extract();

        expect(embedMany).not.toHaveBeenCalled();
    });
});
