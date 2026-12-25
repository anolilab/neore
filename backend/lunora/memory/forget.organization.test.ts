/**
 * "Forget that" in a chat of an organization: the lookup lists the person's own memories and the chat's organization's, never
 * another's, and a delete re-checks that organization in its own write. A requested memory is saved beside a personal row of the
 * same text rather than confirming it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { saveMemoryBatch } from "./functions";
import { forgetFor } from "./forget";

const { createGatewayEmbeddingModel, embedMany, generateText, registry, searchVectors } = vi.hoisted(() => {
    return {
        createGatewayEmbeddingModel: vi.fn(() => {
            return {};
        }),
        embedMany: vi.fn(),
        generateText: vi.fn(),
        registry: new Map<string, unknown>(),
        searchVectors: vi.fn(),
    };
});

// The thread's space is not what this file tests: a personal one, so no organization's model list is read.
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
        NoAllowedUtilityModelError: class extends Error {},
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
        // The organization lists no models: the embedding and rerank models are open.
        readOrganizationModelList: async () => {
            return { kind: "none" };
        },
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
    return { createGatewayEmbeddingModel, embeddingModelAllowed: () => true };
});
vi.mock("../agent/table-writes", async (importOriginal) => {
    const original = await importOriginal<typeof import("../agent/table-writes")>();

    return { ...original, deleteVectorRow: vi.fn(original.deleteVectorRow) };
});

const USER = "user-a";
const REPLY = "stream-1";

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
    registerModule(registry, "memory_functions", await import("./functions"));
    registerModule(registry, "memory_forget", await import("./forget"));
    registerModule(registry, "memory_retrieve", await import("./retrieve"));
    registerModule(registry, "memory_extract", await import("./extract"));
    registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
    registerModule(registry, "lib_claim_once", await import("../lib/claim-once"));
    registerModule(registry, "memory_remember", await import("./remember"));
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
    embedMany.mockResolvedValue({ embeddings: [Array.from({ length: 128 }, (_, axis) => (axis === 0 ? 1 : 0))] });
    searchVectors.mockResolvedValue([]);
});

afterEach(() => {
    harness.close();
    vi.clearAllMocks();
});

type Setup = { thread?: Record<string, unknown> };

const ORG_A = "org-a";
const ORG_B = "org-b";

/** The user's chat with their typed prompt and this reply's pending row; the ids the tool passes. */
const setUp = async (setup: Setup = {}) =>
    await harness.run(async (ctx: any) => {
        const settings = await ctx.db.userSettings.findFirst({ where: { userId: USER } });

        if (!settings) {
            await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG_A, role: "member", userId: USER });
        }

        const threadId = await ctx.db.insert("threads", { status: "active", tags: ["chat"], userId: USER, ...setup.thread });
        const promptId = await ctx.db.insert("messages", {
            message: { content: "Forget that I live in Berlin", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: "Forget that I live in Berlin",
            threadId,
            tool: false,
        });

        await ctx.db.insert("messages", { order: 0, status: "pending", stepOrder: 1, threadId, tool: false });

        return { promptMessageId: promptId as string, replyKey: REPLY, threadId, userId: USER };
    });

type Seeded = { embeddingId: string; id: string };

/** A memory with a vector of its own. */
const seed = async (memory: string, extra: Record<string, unknown> = {}): Promise<Seeded> =>
    await harness.run(async (ctx: any) => {
        const embeddingId = await ctx.db.insert("embeddings_768", {
            model: "m",
            table: "memories",
            userId: USER,
            vector: Array.from({ length: 768 }, (_, index) => index / 768),
        });
        const id = await ctx.db.insert("memories", {
            embeddingId,
            lastConfirmedAt: Date.now(),
            memory,
            source: "auto",
            type: "context",
            userId: USER,
            ...extra,
        });

        return { embeddingId: embeddingId as string, id: id as string };
    });

/** The vector index answers with these memories and cosine scores, best first. */
const hits = (...found: [Seeded, number][]) =>
    searchVectors.mockResolvedValue(
        found.map(([row, score]) => {
            return { _id: row.embeddingId, _score: score };
        }),
    );

const forget = async (source: Awaited<ReturnType<typeof setUp>>, input: { memories?: { id: string; text: string }[]; query?: string }) => {
    const { promptMessageId, replyKey, threadId, userId } = source;

    return await harness.action(async (ctx: any) => await forgetFor(ctx, { promptMessageId, replyKey, threadId, userId, ...input }));
};

const rowOf = async (id: string) => await harness.run(async (ctx: any) => await ctx.db.get("memories", id));

/** One field of a stored memory. */
const fieldOf = async (id: string, field: string): Promise<unknown> => {
    const row = await rowOf(id);

    return row[field];
};

describe("forget in a chat of an organization", () => {
    it("lists a memory of the chat's organization beside the person's own, and none of another organization's", async () => {
        const source = await setUp({ thread: { organizationId: ORG_A } });
        const own = await seed("User lives in Berlin");
        const acme = await seed("User lives in Berlin during the Acme project", { organizationId: ORG_A });
        const beta = await seed("User lives in Berlin during the Beta project", { organizationId: ORG_B });

        hits([beta, 0.99], [acme, 0.98], [own, 0.97]);

        const result = (await forget(source, { query: "where do I live" })) as { candidates: { id: string }[] };

        expect(result.candidates.map((candidate) => candidate.id).toSorted((a, b) => a.localeCompare(b))).toEqual(
            [acme.id, own.id].toSorted((a, b) => a.localeCompare(b)),
        );
    });

    it("lists none of an organization's memories in a personal chat", async () => {
        const source = await setUp();
        const own = await seed("User lives in Berlin");
        const acme = await seed("User lives in Berlin during the Acme project", { organizationId: ORG_A });

        hits([acme, 0.99], [own, 0.97]);

        const result = (await forget(source, { query: "where do I live" })) as { candidates: { id: string }[] };

        expect(result.candidates.map((candidate) => candidate.id)).toEqual([own.id]);
    });

    it("deletes an organization's memory only from a chat of that organization, whatever id the model names", async () => {
        const personal = await setUp();
        const acme = await seed("User lives in Berlin during the Acme project", { organizationId: ORG_A });

        await forget(personal, { memories: [{ id: acme.id, text: "User lives in Berlin during the Acme project" }] });
        expect(await rowOf(acme.id)).not.toBeNull();

        const inside = await setUp({ thread: { organizationId: ORG_A } });

        await expect(forget(inside, { memories: [{ id: acme.id, text: "User lives in Berlin during the Acme project" }] })).resolves.toMatchObject({
            deleted: ["User lives in Berlin during the Acme project"],
            status: "deleted",
        });
        expect(await rowOf(acme.id)).toBeNull();
    });

    it("never deletes another organization's memory from a chat of this one", async () => {
        const inside = await setUp({ thread: { organizationId: ORG_A } });
        const beta = await seed("User lives in Berlin during the Beta project", { organizationId: ORG_B });

        await forget(inside, { memories: [{ id: beta.id, text: "User lives in Berlin during the Beta project" }] });

        expect(await rowOf(beta.id)).not.toBeNull();
    });
});

describe("a requested memory in an organization's chat", () => {
    it("is saved beside a personal row of the same text, which it never confirms", async () => {
        const source = await setUp({ thread: { organizationId: ORG_A } });
        const own = await seed("User lives in Berlin", { lastConfirmedAt: 1 });
        const saved = (await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(saveMemoryBatch, {
                    memories: [{ memory: "User lives in Berlin", organizationId: ORG_A, source: "requested", type: "context", userId: USER }],
                    requested: { organizationId: ORG_A, promptMessageId: source.promptMessageId, replyKey: REPLY, threadId: source.threadId, userId: USER },
                }),
        )) as unknown[];

        expect(typeof saved[0]).toBe("string");
        expect(saved[0]).not.toBe(own.id);
        expect(await fieldOf(own.id, "lastConfirmedAt")).toBe(1);
        expect(await fieldOf(saved[0] as string, "organizationId")).toBe(ORG_A);
    });
});
