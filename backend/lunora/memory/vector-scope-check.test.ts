/**
 * The staging check of the memory scope filter: the walk is run to its end, keyless vectors are counted, a probe is queried
 * through the `memory_scope` filter (Vectorize faked over the harness's own vector rows) and always removed again.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registerModule, registeredApi } from "../../test/registered-api";
import { runInShard } from "../lib/shard-context";
import schema from "../schema";
import { checkMemoryVectorScope, countKeylessMemoryVectors, PROBE_RETRY_MS, PROBE_TEXT, PROBE_TRIES, removeScopeProbe } from "./vector-scope-check";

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
const fakeVectors = (ctx: any, options: { blindFor?: number; throws?: boolean } = {}) => {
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
                        Object.entries(input.filter).every(([key, wanted]) =>
                            typeof wanted === "object" && wanted !== null && "$in" in wanted
                                ? (wanted as { $in: unknown[] }).$in.includes(row[key])
                                : row[key] === wanted,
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
const checked = async (options: { blindFor?: number; seed?: (ctx: any) => Promise<void>; throws?: boolean } = {}) => {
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
    it("runs the walk to its end, finds the probe through the filter and removes it", async () => {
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

        expect(result).toStrictEqual({ done: true, filteredHits: 5, keyless: 0, memoryVectors: 40, probeFound: true });
        expect(sleep).not.toHaveBeenCalled();

        // The query is the user's own, filtered on the key, top 5, with the probe's fixed vector.
        expect(queries).toHaveLength(1);
        expect(queries[0]?.topK).toBe(5);
        expect(queries[0]?.filter).toStrictEqual({ memory_scope: { $in: ["u"] }, model_table_userId: `${MODEL}|memories|${OWNER}` });

        // The probe is gone, memory and vector; everything else is as it was.
        expect(memories.some((memory) => memory.memory === PROBE_TEXT)).toBe(false);
        expect(memories).toHaveLength(41);
        expect(vectors).toHaveLength(seeded.length + 1);
    });

    it("tries again while the index has not caught up, and says so when it never does", async () => {
        const lagging = await checked({ blindFor: 2 });

        expect(lagging.result).toStrictEqual({ done: true, filteredHits: 1, keyless: 0, memoryVectors: 0, probeFound: true });
        expect(lagging.sleep).toHaveBeenCalledTimes(2);
        expect(lagging.sleep).toHaveBeenCalledWith(PROBE_RETRY_MS);

        const blind = await checked({ blindFor: 100 });

        expect(blind.result).toStrictEqual({ done: true, filteredHits: 0, keyless: 0, memoryVectors: 0, probeFound: false });
        expect(blind.queries).toHaveLength(PROBE_TRIES);
        expect(blind.sleep).toHaveBeenCalledTimes(PROBE_TRIES - 1);
        expect(blind.memories).toHaveLength(0);
        expect(blind.vectors).toHaveLength(0);
    });

    it("removes the probe memory and its vector when the query throws", async () => {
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

describe("removing a probe", () => {
    it("leaves a memory that is not the user's probe alone", async () => {
        const { others, own } = await run(async (ctx) => {
            const mine = await seedMemory(ctx, OWNER);
            const theirs = await seedMemory(ctx, OTHER, {}, { memory: PROBE_TEXT });

            return { others: theirs.memoryId, own: mine.memoryId };
        });

        await run(async (ctx) => {
            await ctx.runMutation(removeScopeProbe as never, { memoryId: own, userId: OWNER } as never);
            await ctx.runMutation(removeScopeProbe as never, { memoryId: others, userId: OWNER } as never);
        });

        const rows = await run(async (ctx) => await ctx.db.query("memories").collect());

        expect(rows).toHaveLength(2);
    });
});
