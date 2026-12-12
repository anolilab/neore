/**
 * The staging check of the memory scope filter: the walk is run to its end, keyless vectors are counted, a probe is queried
 * through the `memory_scope` filter (Vectorize faked over the harness's own vector rows) and always removed again.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registerModule, registeredApi } from "../../test/registered-api";
import { internal } from "../_generated/internal";
import { runInShard } from "../lib/shard-context";
import schema from "../schema";
import { checkMemoryVectorScope, countKeylessMemoryVectors, PROBE_RETRY_MS, PROBE_TRIES } from "./vector-scope-check";

const { registry } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>() };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const OWNER = "owner-check";
const OTHER = "someone-else";
const MODEL = "bge-m3";
const VECTOR = Array.from({ length: 1024 }, (_, index) => (index === 1 ? 1 : 0));

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "memory_vector_scope", await import("./vector-scope"));
    registerModule(registry, "memory_vector_scope_check", await import("./vector-scope-check"));
    registerModule(registry, "memory_functions", await import("./functions"));
    registerModule(registry, "agent_vector", await import("../agent/vector/index"));
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => await runInShard(OWNER, async () => await harness.run(callback));

const seedVector = async (ctx: any, userId: string, fields: Record<string, unknown> = {}) =>
    await ctx.db.insert("embeddings_1024", {
        model: MODEL,
        model_table_userId: `${MODEL}|memories|${userId}`,
        table: "memories",
        userId,
        vector: VECTOR,
        ...fields,
    });

/** A memory of `userId` linked to a vector of its own; `vector: false` links none. */
const seedMemory = async (ctx: any, userId: string, vector: Record<string, unknown> | false = {}, fields: Record<string, unknown> = {}) => {
    const memoryId = await ctx.db.insert("memories", { memory: "Likes tea", type: "preference", userId, ...fields });

    if (vector !== false) {
        const vectorId = await seedVector(ctx, userId, vector);

        await ctx.db.patch("memories", memoryId, { embeddingId: vectorId });

        return { memoryId, vectorId: vectorId as string };
    }

    return { memoryId, vectorId: undefined };
};

interface Query {
    filter: Record<string, unknown>;
    topK: number;
    vector: number[];
}

const dot = (a: number[], b: number[]): number => a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);

/** Vectorize over the harness's vector rows: a row matches when every filter key equals, or is `$in`, its column; the best score first. */
const fakeVectors = (ctx: any, options: { blindFor?: number; ignoresScope?: boolean; throws?: boolean } = {}) => {
    const queries: Query[] = [];
    let blind = options.blindFor ?? 0;

    return {
        queries,
        vectors: {
            query: async (_index: string, input: Query) => {
                queries.push(input);

                if (options.throws) {
                    throw new Error("vectorize unavailable");
                }

                if (blind > 0) {
                    blind -= 1;

                    return { count: 0, matches: [] };
                }

                const rows = await ctx.db.query("embeddings_1024").collect();
                const matches = rows
                    .filter((row: Record<string, unknown>) =>
                        Object.entries(input.filter).every(
                            ([key, wanted]) =>
                                (options.ignoresScope === true && key === "memory_scope") ||
                                (typeof wanted === "object" && wanted !== null && "$in" in wanted
                                    ? (wanted as { $in: unknown[] }).$in.includes(row[key])
                                    : row[key] === wanted),
                        ),
                    )
                    .map((row: { _id: string; vector: number[] }) => {
                        return { id: row._id, score: dot(row.vector, input.vector) };
                    })
                    .toSorted((a: { score: number }, b: { score: number }) => b.score - a.score)
                    .slice(0, input.topK);

                return { count: matches.length, matches };
            },
        },
    };
};

/** The check on OWNER's shard, then what is left in the tables (read in the same run, so a thrown check cannot roll the read back). */
const checked = async (options: { blindFor?: number; ignoresScope?: boolean; seed?: (ctx: any) => Promise<void>; throws?: boolean } = {}) => {
    const sleep = vi.fn(async (_milliseconds: number) => undefined);

    const outcome = await run(async (ctx) => {
        await options.seed?.(ctx);

        const fake = fakeVectors(ctx, options);
        let error: unknown;
        let result: Awaited<ReturnType<typeof checkMemoryVectorScope>> | undefined;

        try {
            result = await checkMemoryVectorScope(Object.create(ctx, { vectors: { value: fake.vectors } }), OWNER, { sleep });
        } catch (error_) {
            error = error_;
        }

        const memories = (await ctx.db.query("memories").collect()) as { memory: string }[];
        const vectors = (await ctx.db.query("embeddings_1024").collect()) as { _id: string }[];

        return { error, memories, queries: fake.queries, result, vectors };
    });

    return { ...outcome, sleep };
};

describe("the memory scope check", () => {
    it("runs the walk to its end, finds the probe vector through the filter and removes it, writing no memory", async () => {
        const seeded: string[] = [];
        const { memories, queries, result, sleep, vectors } = await checked({
            seed: async (ctx) => {
                // More memories than one step reads, so the walk takes more than one step; one carries a wrong key.
                for (let index = 0; index < 40; index += 1) {
                    const { vectorId } = await seedMemory(ctx, OWNER, index === 3 ? { memory_scope: "b:old" } : {});

                    seeded.push(vectorId as string);
                }

                // Another user's keyed vector and a memory with no vector row: neither is the walk's to touch or count.
                await seedVector(ctx, OTHER, { memory_scope: "u" });
                await seedMemory(ctx, OWNER, false);
            },
        });

        expect(result).toStrictEqual({
            backfilledFound: true,
            counted: true,
            done: true,
            erasing: false,
            filteredHits: 41,
            keyless: 0,
            memoryVectors: 40,
            otherScopeExcluded: true,
            probeFound: true,
            probeRemoved: true,
        });
        expect(sleep).not.toHaveBeenCalled();

        // One try, three queries, each filtered on one key and the user's own: the user's probe and the other probe, each through
        // its own, then one of the user's walked vectors through its own key.
        expect(queries.map((query) => query.filter)).toStrictEqual([
            { memory_scope: { $in: ["u"] }, model_table_userId: `${MODEL}|memories|${OWNER}` },
            { memory_scope: { $in: ["b:memory-scope-check"] }, model_table_userId: `${MODEL}|memories|${OWNER}` },
            { memory_scope: { $in: ["u"] }, model_table_userId: `${MODEL}|memories|${OWNER}` },
        ]);
        expect(queries.every((query) => query.topK === 50)).toBe(true);

        // The probe is gone, memory and vector; everything else is as it was.
        // The probe is a vector alone: no memory row was written, so none of the user's is added or removed.
        expect(memories).toHaveLength(41);
        expect(vectors).toHaveLength(seeded.length + 1);
    });

    it("tries again while the index has not caught up, and says so when it never does", async () => {
        // Two tries blind (two queries each), found on the third.
        const lagging = await checked({ blindFor: 4 });

        expect(lagging.result).toMatchObject({
            backfilledFound: null,
            filteredHits: 1,
            memoryVectors: 0,
            otherScopeExcluded: true,
            probeFound: true,
            probeRemoved: true,
        });
        expect(lagging.sleep).toHaveBeenCalledTimes(2);
        expect(lagging.sleep).toHaveBeenCalledWith(PROBE_RETRY_MS);

        const blind = await checked({ blindFor: 100 });

        expect(blind.result).toMatchObject({ filteredHits: 0, otherScopeExcluded: false, probeFound: false, probeRemoved: true });
        // Two queries a try: the user's own probe through its filter, and the other probe through its own.
        expect(blind.queries).toHaveLength(PROBE_TRIES * 2);
        expect(blind.sleep).toHaveBeenCalledTimes(PROBE_TRIES - 1);
        expect(blind.memories).toHaveLength(0);
        expect(blind.vectors).toHaveLength(0);
    });

    it("does not pass when the index ignores the scope filter: the other scope's probe comes back too", async () => {
        const { result } = await checked({ ignoresScope: true });

        expect(result).toMatchObject({ otherScopeExcluded: false, probeFound: true });
    });

    it("says the probes stayed when removing them failed, and the check does not pass", async () => {
        const { result } = await run(async (ctx) => {
            const fake = fakeVectors(ctx);
            const failing = Object.create(ctx, {
                runMutation: {
                    value: async (reference: unknown, args: unknown) => {
                        if (reference === internal.agent.vector.deleteBatch) {
                            throw new Error("delete refused");
                        }

                        return await ctx.runMutation(reference, args);
                    },
                },
                vectors: { value: fake.vectors },
            });

            vi.spyOn(console, "error").mockImplementation(() => undefined);

            return { result: await checkMemoryVectorScope(failing, OWNER, { sleep: async () => undefined }) };
        });

        expect(result).toMatchObject({ probeFound: true, probeRemoved: false });
    });

    it("removes the probe vector when the query throws", async () => {
        const outcome = await checked({
            seed: async (ctx) => {
                await seedMemory(ctx, OWNER);
            },
            throws: true,
        });

        expect(outcome.error).toBeInstanceOf(Error);
        expect(outcome.result).toBeUndefined();
        expect(outcome.memories.map((memory) => memory.memory)).toStrictEqual(["Likes tea"]);
        expect(outcome.vectors).toHaveLength(1);
    });
});

describe("keyless memory vectors", () => {
    const keylessOf = async (): Promise<number> => {
        const { keyless } = await run(async (ctx) => await ctx.runQuery(countKeylessMemoryVectors as never, { userId: OWNER } as never));

        return keyless;
    };

    it("counts a vector with no key or a wrong one, and not what the walk leaves alone", async () => {
        await run(async (ctx) => {
            await seedMemory(ctx, OWNER);
            await seedMemory(ctx, OWNER, { memory_scope: "b:wrong" });
            await seedMemory(ctx, OWNER, { memory_scope: "u" });
            await seedMemory(ctx, OWNER, false);
            // A vector row of another user, one of another table and one that is gone are not the walk's to fix.
            await seedMemory(ctx, OWNER, { userId: OTHER });
            await seedMemory(ctx, OWNER, { table: "threadTitle" });

            const gone = await seedMemory(ctx, OWNER);

            await ctx.db.delete("embeddings_1024", gone.vectorId);
        });

        expect(await keylessOf()).toBe(2);
    });
});

describe("an account being erased", () => {
    it("refuses the check before it walks or writes anything", async () => {
        await run(async (ctx) => {
            await seedMemory(ctx, OWNER);
            await ctx.db.insert("gdprRequests", {
                requestedAt: 1,
                requestType: "deletion",
                status: "processing",
                userEmail: "owner@example.com",
                userId: OWNER,
            });
        });

        const outcome = await checked({});

        expect(outcome.result).toMatchObject({ erasing: true, probeFound: false });
        expect(outcome.queries).toHaveLength(0);
        expect(outcome.vectors).toHaveLength(1);
    });
});
