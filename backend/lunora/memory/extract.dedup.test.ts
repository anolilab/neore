/**
 * Extraction's vector dedup: vectors are shared by the user and their bots, so a hit from
 * the other scope is passed over, and the run's own row past the 50-row window is read by
 * its vector id instead of being taken as "no match".
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalQuery } from "../_generated/server";
import schema from "../schema";
import { extractMemories } from "./extract";

const { embedMany, generateText, registry, searchVectors } = vi.hoisted(() => {
    return { embedMany: vi.fn(), generateText: vi.fn(), registry: new Map<string, unknown>(), searchVectors: vi.fn() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
// The thread's space is not what these tests are about: a personal one, so no organization's model list is read.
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
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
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
// Built at run time, so no token-shaped literal sits in the source.
const TOKEN = ["gh", "p_", "Zq8LmV2xR7tYw4KpN3bC9dF6hJ1sA5gE0uIo"].join("");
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

        return await ctx.db.insert("threads", { status: "regular", title: "Vases", updatedAt: Date.now(), userId: USER });
    });
});

afterEach(() => {
    harness.close();
    embedMany.mockReset();
    generateText.mockReset();
    searchVectors.mockReset();
});

describe("extraction vector dedup", () => {
    it("passes over another scope's hit and confirms the user's own row past the window", async () => {
        expect.assertions(3);

        const { botRow, ownRow } = await harness.run(async (ctx: any) => {
            const botId = await ctx.db.insert("bots", {
                computerEnabled: false,
                createdAt: 1,
                instructions: "",
                model: "m",
                name: "Ada",
                updatedAt: 1,
                userId: USER,
            });
            const botVector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });
            const ownVector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([
                { _id: botVector, _score: 1 },
                { _id: ownVector, _score: 0.97 },
            ]);

            const ids = {
                botRow: await ctx.db.insert("memories", { botId, embeddingId: botVector, memory: FACT, type: "activity", userId: USER }),
                // The window reads by type first: newer preferences push the activity row out of its 50.
                ownRow: await ctx.db.insert("memories", { embeddingId: ownVector, memory: "The user owns a blue Lisbon vase", type: "activity", userId: USER }),
            };

            for (let index = 0; index < 60; index += 1) {
                await ctx.db.insert("memories", { memory: `Preference number ${String(index)} of the user`, type: "preference", userId: USER });
            }

            return ids;
        });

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

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());

        expect(rows).toHaveLength(62);
        expect(rows.find((row: { _id: string }) => row._id === ownRow)?.lastConfirmedAt).toBeTypeOf("number");
        expect(rows.find((row: { _id: string }) => row._id === botRow)?.lastConfirmedAt).toBeUndefined();
    });

    it("never revises a pinned row, and saves the fact beside it", async () => {
        expect.assertions(2);

        const pinned = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", {
                embeddingId: vector,
                memory: "The user owns a blue vase",
                pinned: true,
                type: "activity",
                userId: USER,
            });
        });

        generateText
            .mockResolvedValueOnce({ output: { facts: [{ confidence: 90, importance: 80, memory: FACT, quote: "blue vase in Lisbon", type: "activity" }] } })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: `${FACT} and keeps it on a shelf` } });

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

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());

        expect(rows.find((row: { _id: string }) => row._id === pinned)?.memory).toBe("The user owns a blue vase");
        expect(rows).toHaveLength(2);
    });

    it("saves the fact as new when a revision says UPDATE without merged text", async () => {
        expect.assertions(2);

        const rowId = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", { embeddingId: vector, memory: "The user owns a blue vase", type: "activity", userId: USER });
        });

        generateText
            .mockResolvedValueOnce({ output: { facts: [{ confidence: 90, importance: 80, memory: FACT, quote: "blue vase in Lisbon", type: "activity" }] } })
            .mockResolvedValueOnce({ output: { action: "UPDATE" } });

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

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());

        expect(rows.find((row: { _id: string }) => row._id === rowId)?.memory).toBe("The user owns a blue vase");
        expect(rows.map((row: { memory: string }) => row.memory)).toContain(FACT);
    });

    it("saves the fact as new when reading a revised row past the window fails", async () => {
        expect.assertions(2);

        const rowId = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            const id = await ctx.db.insert("memories", { embeddingId: vector, memory: "The user owns a blue vase", type: "activity", userId: USER });

            // The window reads by type first: newer preferences push the activity row out of its 50.
            for (let index = 0; index < 60; index += 1) {
                await ctx.db.insert("memories", { memory: `Preference number ${String(index)} of the user`, type: "preference", userId: USER });
            }

            return id;
        });

        generateText
            .mockResolvedValueOnce({ output: { facts: [{ confidence: 90, importance: 80, memory: FACT, quote: "blue vase in Lisbon", type: "activity" }] } })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: `${FACT} and keeps it on a shelf` } });

        const getMemoryById = registry.get("memory_functions:getMemoryById");

        registry.set(
            "memory_functions:getMemoryById",
            internalQuery.input({ memoryId: v.id("memories") }).query(async () => {
                throw new Error("read failed");
            }),
        );

        try {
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
        } finally {
            registry.set("memory_functions:getMemoryById", getMemoryById);
        }

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());

        expect(rows.find((row: { _id: string }) => row._id === rowId)?.memory).toBe("The user owns a blue vase");
        expect(rows.map((row: { memory: string }) => row.memory)).toContain(FACT);
    });

    it("schedules a new vector for a row an extraction merged into", async () => {
        expect.assertions(1);

        const rowId = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", { embeddingId: vector, memory: "The user owns a blue vase", type: "activity", userId: USER });
        });

        generateText
            .mockResolvedValueOnce({ output: { facts: [{ confidence: 90, importance: 80, memory: FACT, quote: "blue vase in Lisbon", type: "activity" }] } })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: `${FACT} and keeps it on a shelf` } });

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

        expect(harness.scheduler.list().map((job) => job.args)).toContainEqual({ memoryId: rowId, userId: USER, wording: expect.any(String) });
    });

    it("revises a row once per run, comparing a second fact to the text the first revision wrote", async () => {
        expect.assertions(2);

        const rowId = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", { embeddingId: vector, memory: "The user owns a blue vase", type: "activity", userId: USER });
        });

        generateText
            .mockResolvedValueOnce({
                output: {
                    facts: [
                        { confidence: 90, importance: 80, memory: "The user owns a blue vase from Lisbon", quote: "blue vase in Lisbon", type: "activity" },
                        {
                            confidence: 90,
                            importance: 80,
                            memory: "The user owns a blue vase from Lisbon today",
                            quote: "blue vase in Lisbon",
                            type: "activity",
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: "The user owns a blue vase from Lisbon" } })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: "The user owns a blue vase from Lisbon today" } });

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

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());

        expect(rows).toHaveLength(1);
        expect(rows.find((row: { _id: string }) => row._id === rowId)?.memory).toBe("The user owns a blue vase from Lisbon today");
    });

    it("keeps the higher confidence a row's first revision set when a later, less confident fact revises it again", async () => {
        expect.assertions(1);

        const rowId = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", {
                confidence: 50,
                embeddingId: vector,
                memory: "The user owns a blue vase",
                type: "activity",
                userId: USER,
            });
        });

        generateText
            .mockResolvedValueOnce({
                output: {
                    facts: [
                        { confidence: 90, importance: 80, memory: "The user owns a blue vase from Lisbon", quote: "blue vase in Lisbon", type: "activity" },
                        {
                            confidence: 40,
                            importance: 80,
                            memory: "The user owns a blue vase from Lisbon today",
                            quote: "blue vase in Lisbon",
                            type: "activity",
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: "The user owns a blue vase from Lisbon" } })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: "The user owns a blue vase from Lisbon today" } });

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

        const row = await harness.run(async (ctx: any) => await ctx.db.get("memories", rowId));

        expect(row?.confidence).toBe(90);
    });

    it("does not revise a row an earlier fact of the run supersedes, so no two active rows contradict each other", async () => {
        expect.assertions(3);

        const rowId = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", { embeddingId: vector, memory: "The user owns a blue vase", type: "activity", userId: USER });
        });

        generateText
            .mockResolvedValueOnce({
                output: {
                    facts: [
                        { confidence: 90, importance: 80, memory: "The user sold the blue vase in Lisbon", quote: "blue vase in Lisbon", type: "activity" },
                        {
                            confidence: 90,
                            importance: 80,
                            memory: "The user owns a blue vase from Lisbon today",
                            quote: "blue vase in Lisbon",
                            type: "activity",
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({ output: { action: "SUPERSEDE" } });

        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(extractMemories, {
                    assistantResponse: "A lovely vase.",
                    quotablePrompt: "I sold my blue vase in Lisbon, please remember that about me",
                    threadId,
                    userId: USER,
                    userMessage: "I sold my blue vase in Lisbon, please remember that about me",
                }),
        );

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());
        const active = rows.filter((row: { supersededBy?: string }) => !row.supersededBy);

        expect(rows).toHaveLength(3);
        expect(rows.find((row: { _id: string }) => row._id === rowId)?.supersededBy).toBeTypeOf("string");
        expect(active.map((row: { memory: string }) => row.memory).toSorted((a: string, b: string) => a.localeCompare(b))).toStrictEqual([
            "The user owns a blue vase from Lisbon today",
            "The user sold the blue vase in Lisbon",
        ]);
    });

    it("gives a legacy memory with no quote the quote of a restatement", async () => {
        expect.assertions(1);

        const rowId = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.97 }]);

            return await ctx.db.insert("memories", { embeddingId: vector, memory: FACT, type: "activity", userId: USER });
        });

        generateText.mockResolvedValueOnce({
            output: { facts: [{ confidence: 90, importance: 80, memory: FACT, quote: "blue vase in Lisbon", type: "activity" }] },
        });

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

        const row = await harness.run(async (ctx: any) => await ctx.db.get("memories", rowId));

        expect(row?.evidence?.quote).toBe("blue vase in Lisbon");
    });

    it("stores a revision's wording redacted, and keeps it when a later revision of the row is only a secret", async () => {
        expect.assertions(3);

        const rowId = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", { embeddingId: vector, memory: "The user owns a blue vase", type: "activity", userId: USER });
        });

        generateText
            .mockResolvedValueOnce({
                output: {
                    facts: [
                        { confidence: 90, importance: 80, memory: "The user owns a blue vase from Lisbon", quote: "blue vase in Lisbon", type: "activity" },
                        {
                            confidence: 90,
                            importance: 80,
                            memory: "The user owns a blue vase from Lisbon today",
                            quote: "blue vase in Lisbon",
                            type: "activity",
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: `The user owns a blue vase from Lisbon, CI token ${TOKEN}` } })
            .mockResolvedValueOnce({ output: { action: "UPDATE", mergedMemory: `token=${TOKEN}` } });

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

        const rows: { _id: string; memory: string }[] = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());
        const revised = rows.find((row) => row._id === rowId)?.memory;

        expect(rows.some((row) => row.memory.includes(TOKEN))).toBe(false);
        expect(revised?.startsWith("The user owns a blue vase from Lisbon")).toBe(true);
        // The secret-only revision is no revision: its fact is saved as new, as for one that cannot apply.
        expect(rows.map((row) => row.memory)).toContain("The user owns a blue vase from Lisbon today");
    });

    it("saves a restatement the extractor returned twice once", async () => {
        expect.assertions(2);

        const STAY = "The user is in Lisbon until 2026-12-05";

        const oldRow = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 1 }]);

            return await ctx.db.insert("memories", {
                embeddingId: vector,
                memory: "The user is in Lisbon until 2026-11-20",
                type: "context",
                userId: USER,
                validUntil: "2026-11-20",
            });
        });
        const fact = { confidence: 90, importance: 80, memory: STAY, quote: "staying in Lisbon until December 5th", type: "context", validUntil: "2026-12-05" };

        generateText.mockResolvedValue({ output: { facts: [fact, fact] } });

        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(extractMemories, {
                    assistantResponse: "Enjoy Lisbon.",
                    messageAt: Date.UTC(2026, 10, 18, 12),
                    quotablePrompt: "I'm staying in Lisbon until December 5th now, remember that",
                    threadId,
                    userId: USER,
                    userMessage: "I'm staying in Lisbon until December 5th now, remember that",
                }),
        );

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());

        expect(rows.filter((row: { memory: string }) => row.memory === STAY)).toHaveLength(1);
        expect(rows.find((row: { _id: string }) => row._id === oldRow)?.supersededBy).toBeTypeOf("string");
    });

    it("keeps a second trip on another day beside the first, whatever belief revision says", async () => {
        expect.assertions(2);

        const SECOND = "The user flies to Paris on 2026-12-18";

        const firstTrip = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", {
                embeddingId: vector,
                eventStart: "2026-11-20",
                memory: "The user flies to Paris on 2026-11-20",
                type: "activity",
                userId: USER,
            });
        });

        generateText
            .mockResolvedValueOnce({
                output: {
                    facts: [
                        {
                            confidence: 90,
                            eventStart: "2026-12-18",
                            importance: 80,
                            memory: SECOND,
                            quote: "fly to Paris again on December 18th",
                            type: "activity",
                        },
                    ],
                },
            })
            .mockResolvedValue({ output: { action: "SUPERSEDE" } });

        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(extractMemories, {
                    assistantResponse: "Bon voyage again.",
                    messageAt: Date.UTC(2026, 10, 18, 12),
                    quotablePrompt: "I fly to Paris again on December 18th, remember that",
                    threadId,
                    userId: USER,
                    userMessage: "I fly to Paris again on December 18th, remember that",
                }),
        );

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());

        expect(rows.find((row: { _id: string }) => row._id === firstTrip)?.supersededBy).toBeUndefined();
        expect(rows.filter((row: { memory: string }) => row.memory === SECOND)).toHaveLength(1);
    });

    it("saves an update beside a pinned memory, leaving its text and dates", async () => {
        expect.assertions(3);

        const PINNED = "The user is in Lisbon until 2026-11-20";
        const NEWER = "The user is in Lisbon working from a cafe";

        const pinnedRow = await harness.run(async (ctx: any) => {
            const vector = await ctx.db.insert("embeddings_128", { model: "m", table: "memories", userId: USER, vector: VECTOR });

            searchVectors.mockResolvedValue([{ _id: vector, _score: 0.9 }]);

            return await ctx.db.insert("memories", {
                embeddingId: vector,
                memory: PINNED,
                pinned: true,
                type: "context",
                userId: USER,
                validUntil: "2026-11-20",
            });
        });

        generateText
            .mockResolvedValueOnce({
                output: { facts: [{ confidence: 90, importance: 80, memory: NEWER, quote: "working from a cafe in Lisbon", type: "context" }] },
            })
            .mockResolvedValue({ output: { action: "UPDATE", mergedMemory: "The user is in Lisbon, working from a cafe" } });

        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(extractMemories, {
                    assistantResponse: "Sounds lovely.",
                    messageAt: Date.UTC(2026, 10, 18, 12),
                    quotablePrompt: "I'm working from a cafe in Lisbon, remember that",
                    threadId,
                    userId: USER,
                    userMessage: "I'm working from a cafe in Lisbon, remember that",
                }),
        );

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());
        const pinned = rows.find((row: { _id: string }) => row._id === pinnedRow);

        expect(pinned?.memory).toBe(PINNED);
        expect(pinned?.validUntil).toBe("2026-11-20");
        expect(rows.filter((row: { memory: string }) => row.memory === NEWER)).toHaveLength(1);
    });
});
