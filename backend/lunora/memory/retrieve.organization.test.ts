/**
 * Retrieval and organizations, end to end over the test database: a memory learned in an organization reaches a run only inside that
 * organization (the window, the vector hits, the keyword hits and `search_memory`'s search alike) and only while the person is still
 * a member of it. A personal run, a run in another organization, a person who left and a chat that could not be read read the person's
 * own memories alone.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { retrieveRelevantMemories } from "./retrieve";

const { embeddingModelAllowed, embedMany, gateway, registry, searchVectors } = vi.hoisted(() => {
    return {
        embeddingModelAllowed: vi.fn(),
        embedMany: vi.fn(),
        gateway: vi.fn(),
        registry: new Map<string, unknown>(),
        searchVectors: vi.fn(),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
        // The organizations list no models: the embedding and rerank models are open.
        readOrganizationModelList: async () => {
            return { kind: "none" };
        },
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => gateway, SERVICE_ORIGIN: { llmGateway: "https://gateway.test" } };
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
        embeddingModelAllowed,
    };
});

const USER = "user-a";
const ORG_A = "org-a";
const ORG_B = "org-b";
const QUERY_VECTOR = Array.from({ length: 128 }, (_, axis) => (axis === 0 ? 1 : 0));

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "memory_functions", await import("./functions"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    embedMany.mockResolvedValue({ embeddings: [QUERY_VECTOR] });
    embeddingModelAllowed.mockReturnValue(true);
    gateway.mockImplementation(async () => new Response("{}", { status: 503 }));
    searchVectors.mockResolvedValue([]);
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });
    });
});

afterEach(() => {
    harness.close();
    vi.resetAllMocks();
});

const join = async (organizationId: string): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: USER });
    });
};

const seed = async (memory: string, extra: Record<string, unknown> = {}): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("memories", {
            lastConfirmedAt: Date.now(),
            memory,
            source: "auto",
            type: "preference",
            updatedAt: Date.now(),
            userId: USER,
            ...extra,
        });
    });
};

const hits = (...found: [string, number][]) =>
    searchVectors.mockImplementation(async (_context: unknown, _vector: unknown, args: { limit: number }) =>
        found.slice(0, args.limit).map(([id, score]) => {
            return { _id: id, _score: score };
        }),
    );

const retrieve = async (args: Record<string, unknown> = {}): Promise<string[]> => {
    const rows = (await harness.action(
        async (ctx: any) => await ctx.runAction(retrieveRelevantMemories, { searchText: "what do I like to drink with the team", userId: USER, ...args }),
    )) as { memory: string }[];

    return rows.map((row) => row.memory).toSorted((a, b) => a.localeCompare(b));
};

describe("what a run reads of an organization's memories", () => {
    beforeEach(async () => {
        await seed("likes tea", { embeddingId: "emb-own" });
        await seed("the Acme team drinks coffee", { embeddingId: "emb-a", organizationId: ORG_A });
        await seed("the Beta team drinks water", { embeddingId: "emb-b", organizationId: ORG_B });
        await join(ORG_A);
        await join(ORG_B);
        // The vectors rank the organizations' rows above the person's own.
        hits(["emb-a", 0.95], ["emb-b", 0.9], ["emb-own", 0.6]);
    });

    it("injects none of them into a personal run, whatever the vectors say", async () => {
        expect(await retrieve()).toEqual(["likes tea"]);
    });

    it("injects its organization's, beside the person's own, into a run in that organization", async () => {
        expect(await retrieve({ organizationId: ORG_A })).toEqual(["likes tea", "the Acme team drinks coffee"]);
        expect(await retrieve({ organizationId: ORG_B })).toEqual(["likes tea", "the Beta team drinks water"]);
    });

    it("answers a search of the `search_memory` tool the same way", async () => {
        expect(await retrieve({ search: true })).toEqual(["likes tea"]);
        expect(await retrieve({ organizationId: ORG_A, search: true })).toEqual(["likes tea", "the Acme team drinks coffee"]);
    });

    it("answers a key's search, which names no organization, with the person's own alone", async () => {
        expect(await retrieve({ headroom: true, search: true })).toEqual(["likes tea"]);
    });

    it("finds them by keyword in their own organization only", async () => {
        searchVectors.mockResolvedValue([]);

        expect(await retrieve({ searchText: "Acme coffee" })).toEqual([]);
        expect(await retrieve({ organizationId: ORG_A, searchText: "Acme coffee" })).toEqual(["the Acme team drinks coffee"]);
        expect(await retrieve({ organizationId: ORG_B, searchText: "Acme coffee" })).toEqual([]);
    });

    it("injects them in the chat's own organization before the one the run started in", async () => {
        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { organizationId: ORG_B, status: "active", userId: USER }));

        expect(await retrieve({ organizationId: ORG_A, threadId })).toEqual(["likes tea", "the Beta team drinks water"]);
    });

    it("uses none of them for a person who left the organization", async () => {
        await harness.run(async (ctx: any) => {
            const member = await ctx.db.member.findFirst({ where: { organizationId: ORG_A, userId: USER } });

            await ctx.db.delete("member", member._id);
        });

        expect(await retrieve({ organizationId: ORG_A })).toEqual(["likes tea"]);
        expect(await retrieve({ organizationId: ORG_B })).toEqual(["likes tea", "the Beta team drinks water"]);
    });

    it("uses none of them when the chat the run named cannot be read, so its organization is not known", async () => {
        const gone = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("threads", { organizationId: ORG_A, status: "active", userId: USER });

            await ctx.db.delete("threads", id);

            return id;
        });

        // With no organization to place the run in, the embedding model is not used either (fails closed): found by keyword.
        expect(await retrieve({ organizationId: ORG_A, searchText: "likes tea, the Acme team drinks coffee", threadId: gone })).toEqual(["likes tea"]);
    });

    it("keeps an organization's rows out of the window a personal run reads, however many newer ones there are", async () => {
        searchVectors.mockResolvedValue([]);

        for (let index = 0; index < 30; index += 1) {
            await seed(`the Acme team drinks filler ${String(index)}`, { organizationId: ORG_A });
        }

        expect(await retrieve({ searchText: "what do the Acme team drinks" })).toEqual([]);
    });
});
