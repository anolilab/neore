/**
 * The read-back that gates the scope filter: a late walk whose index upsert failed is repaired and verified (never filtered out),
 * every page of memories is read, and the marker is recorded only for a clean run on a walk that was not restarted.
 */
import { v } from "lunorash/server";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { internalMutation } from "../_generated/server";
import { registerModule, registeredApi } from "../../test/registered-api";
import { currentUserShard, runInShard } from "../lib/shard-context";
import schema from "../schema";
import { countOlderMemoryVectors, getMemoryRetrievalGate } from "./functions";
import {
    BUCKET_INDEX_RETRY_MS,
    BUCKET_READY_CLAIM,
    isMemoryVectorScopeDone,
    RECHECK_CLAIM,
    RECHECK_INTERVAL_MS,
    isMemoryVectorScopeVerified,
    parseScopePlace,
    restartMemoryVectorScope,
    SCOPE_CLAIM,
    stepMemoryVectorScope,
    sweepMemoryVectorScope,
    VERIFIED_CLAIM,
    VERIFY_MAX_ATTEMPTS,
} from "./vector-scope";
import {
    BATCH_CALLS,
    CANARY_CALLS,
    memoryVectorEntriesPage,
    PROBE_BATCH,
    READINESS_TRIES,
    requeueMemoryVectors,
    requeueMemoryVectorsForRun,
    RUN_CALL_BUDGET,
    VERIFY_PAGE,
    verifyMemoryVectorScopeRun,
} from "./vector-scope-verify";

const { registry } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>() };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const OWNER = "owner-verify";
const CANARY_SCOPE = "b:memory-bucket-ready";
const READY_TIME = /^ready:\d+$/;
const BUCKET = /^(?:\d|1[0-5])$/;
const VERIFIED_TIME = /^verified:\d+$/;
const OTHER = "someone-else";
const VECTOR = Array.from({ length: 1024 }, (_, index) => (index === 1 ? 1 : 0));

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "memory_vector_scope", await import("./vector-scope"));
    registerModule(registry, "memory_vector_scope_verify", await import("./vector-scope-verify"));
    registerModule(registry, "memory_functions", await import("./functions"));

    // The harness's `ctx.vectors` is a stub that throws: the repair mutation runs with the current fake index in its place.
    registry.set(
        "memory_vector_scope_verify:requeueMemoryVectorsStep",
        internalMutation
            .input({ claimedAt: v.number(), ids: v.array(v.string()), recheck: v.optional(v.boolean()), token: v.optional(v.string()) })
            .output(v.array(v.string()))
            .mutation(async ({ args, ctx }) => {
                const index = currentIndex;

                await index?.beforeRequeue?.(ctx);

                const upsertedBefore = index?.upserts.length ?? 0;
                const written = await requeueMemoryVectorsForRun(
                    Object.create(ctx, { vectors: { value: index?.vectors } }),
                    currentUserShard() as string,
                    { claimedAt: args.claimedAt, ...(args.recheck === true && { recheck: true }), ...(args.token !== undefined && { token: args.token }) },
                    args.ids,
                );
                const upserted = new Set((index?.upserts.slice(upsertedBefore) ?? []).map((upsert) => upsert.id));

                // The platform's sync of a row the mutation patched (it queues that row's index write itself): the harness has none.
                const patched = written.filter((written_) => !upserted.has(written_));

                for (const id of patched) {
                    const row = await ctx.db.get("embeddings_1024", id as never);

                    if (row !== null) {
                        index?.sync(row);
                    }
                }

                return written;
            }),
    );
});

/** The fake index the repair mutation writes to while a test runs (see `beforeAll`). */
let currentIndex: ReturnType<typeof fakeIndex> | undefined;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    await run(async (ctx) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: OWNER });
    });
});

afterEach(() => {
    harness.close();
});

const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => await runInShard(OWNER, async () => await harness.run(callback));

/** The user's memory with a keyed vector of its own; returns the vector's id. */
const seedMemory = async (ctx: any, fields: Record<string, unknown> = {}, userId = OWNER, vectorFields: Record<string, unknown> = {}): Promise<string> => {
    const vectorId = await ctx.db.insert("embeddings_1024", {
        memory_bucket: "0",
        memory_scope: "u",
        model: "bge-m3",
        model_table_userId: `bge-m3|memories|${userId}`,
        table: "memories",
        userId,
        vector: VECTOR,
        ...vectorFields,
    });

    await ctx.db.insert("memories", { embeddingId: vectorId, memory: "Likes tea", type: "preference", userId, ...fields });

    return vectorId as string;
};

/** The walk's claim, finished; and the verification's, as the walk's end or a sweep armed it. */
const claimWalkDone = async (ctx: any): Promise<number> => {
    const claimedAt = Date.now() - 5000;

    await ctx.db.insert("idempotencyClaims", {
        claimedAt: claimedAt - 1000,
        expiresAt: Date.now() + 86_400_000,
        key: OWNER,
        result: `done:${String(claimedAt)}`,
        scope: SCOPE_CLAIM,
        userId: OWNER,
    });
    await ctx.db.insert("idempotencyClaims", {
        claimedAt,
        expiresAt: Date.now() + 86_400_000,
        key: OWNER,
        result: JSON.stringify({ attempts: 1, leaseUntil: Date.now() + 1000 }),
        scope: VERIFIED_CLAIM,
        userId: OWNER,
    });

    return claimedAt;
};

interface Upsert {
    embed?: (input: string) => ReadonlyArray<number>;
    id: string;
    input?: string;
    metadata?: Record<string, unknown>;
    /** What the embedding callback returned: the vector the index would store. */
    values?: ReadonlyArray<number>;
}

/** Vectorize with the ids it holds and the key each has; `upsertNow` stores, `getByIds` answers what it holds. */
const fakeIndex = (
    held: Record<string, string | undefined>,
    options: {
        beforeRequeue?: (ctx: any) => Promise<void>;
        /** False: the metadata index on the probe bucket is not built yet, so no filter on it finds a vector. */
        bucketIndexReady?: boolean;
        buckets?: Record<string, string>;
        dropUpserts?: boolean;
        failGet?: boolean;
        uncovered?: string[];
        userKeys?: Record<string, string>;
    } = {},
) => {
    const userKeys = options.userKeys ?? {};
    // The probe bucket each vector holds in the index: "0" unless a test says otherwise (the rows are seeded with it).
    const buckets = options.buckets ?? {};
    // The vectors the index's metadata index covers: only those a filtered query returns, whatever `getByIds` answers.
    const uncovered = new Set(options.uncovered);
    const queries: unknown[] = [];
    const holder: { ctx?: any } = {};
    const deletes: string[] = [];
    const upserts: Upsert[] = [];
    // The rows the platform's sync wrote to the index after a patch (no explicit upsert), by id.
    const syncs: string[] = [];
    const calls: string[][] = [];

    return {
        beforeRequeue: options.beforeRequeue,
        calls,
        deletes,
        holder,
        queries,
        sync: (row: { _id: string; memory_bucket?: string; memory_scope?: string; model_table_userId?: string }) => {
            syncs.push(row._id);

            // A write the index never applied: the vector stays as it was.
            if (options.dropUpserts === true) {
                return;
            }

            uncovered.delete(row._id);
            held[row._id] = row.memory_scope;
            userKeys[row._id] = row.model_table_userId as string;
            buckets[row._id] = row.memory_bucket as string;
        },
        syncs,
        upserts,
        vectors: {
            deleteByIds: async (_index: string, ids: string[]) => {
                deletes.push(...ids);

                for (const id of ids) {
                    delete held[id];
                }
            },
            getByIds: async (_index: string, ids: string[]) => {
                calls.push(ids);

                if (options.failGet) {
                    throw new Error("vectorize unavailable");
                }

                return ids.flatMap((id) =>
                    id in held
                        ? [
                              {
                                  id,
                                  metadata:
                                      held[id] === undefined
                                          ? {}
                                          : {
                                                memory_bucket: buckets[id] ?? "0",
                                                memory_scope: held[id],
                                                model_table_userId: userKeys[id] ?? `bge-m3|memories|${OWNER}`,
                                            },
                                  values: [],
                              },
                          ]
                        : [],
                );
            },
            query: async (
                _index: string,
                input: { filter: { memory_bucket?: string; memory_scope?: { $in: string[] }; model_table_userId?: string }; topK?: number },
            ) => {
                queries.push(input);

                // The readiness canary is a row the sync would write to the index: found when the bucket index serves the filter.
                if (input.filter.memory_scope?.$in?.includes(CANARY_SCOPE)) {
                    const rows = (await holder.ctx.db.query("embeddings_1024").collect()) as { _id: string; memory_bucket?: string; memory_scope?: string }[];
                    const canaries =
                        options.bucketIndexReady === false
                            ? []
                            : rows
                                  .filter((row) => row.memory_scope === CANARY_SCOPE && row.memory_bucket === input.filter.memory_bucket)
                                  .map((row) => {
                                      return { id: row._id, score: 1 };
                                  });

                    return { count: canaries.length, matches: canaries };
                }

                const matches = Object.keys(held)
                    .filter(
                        (id) =>
                            !uncovered.has(id) &&
                            (input.filter.memory_bucket === undefined || (buckets[id] ?? "0") === input.filter.memory_bucket) &&
                            (input.filter.memory_scope?.$in ?? []).includes(held[id] as string) &&
                            (input.filter.model_table_userId === undefined || (userKeys[id] ?? `bge-m3|memories|${OWNER}`) === input.filter.model_table_userId),
                    )
                    .map((id) => {
                        return { id, score: 1 };
                    })
                    // Identical embeddings tie, and the index keeps the first `topK` of them.
                    .slice(0, input.topK ?? 10);

                return { count: matches.length, matches };
            },
            upsert: async (_index: string, input: Upsert) => {
                // Vectorize rejects a write without a vector of the index's width: the stub does too. The values it was given are kept.
                const values = input.embed?.("");

                if (values?.length !== 1024) {
                    throw new Error("the write carries no 1024-wide vector");
                }

                upserts.push({ ...input, values });

                // A write the mutation queued and the index never applied (a failed after-commit write is not reported).
                if (options.dropUpserts === true) {
                    return;
                }

                uncovered.delete(input.id);
                held[input.id] = input.metadata?.memory_scope as string | undefined;
                userKeys[input.id] = input.metadata?.model_table_userId as string;
                buckets[input.id] = input.metadata?.memory_bucket as string;
            },
        },
    };
};

/** The calls the last `verify` made through `runQuery` and `runMutation`, counted as they happen. */
const observed = { calls: 0 };

const verify = async (
    index: ReturnType<typeof fakeIndex>,
    claimedAt: number,
    start?: { after?: string; backfill?: boolean; callBudget?: number; cursor?: string; dirty: boolean; recheck?: boolean; token?: string },
) =>
    await run(async (ctx) => {
        vi.spyOn(ctx.log, "event").mockImplementation(() => undefined);
        index.holder.ctx = ctx;
        currentIndex = index;
        observed.calls = 0;

        // The job's token is the claim's current one, as the scheduler hands it over; a test of a stale job names its own.
        const row = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q: any) => q.eq("scope", start?.recheck === true ? RECHECK_CLAIM : VERIFIED_CLAIM).eq("key", OWNER))
            .first();
        const token = start?.token ?? (JSON.parse(row?.result?.startsWith("{") === true ? row.result : "{}") as { token?: string }).token;
        // As the scheduler hands it over: the shard's claim says whether the index was seen serving the bucket filter.
        const ready = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q: any) => q.eq("scope", BUCKET_READY_CLAIM).eq("key", OWNER))
            .first();

        // Every call the run makes to the platform is counted as it is made, not by a total typed in by the test.
        const counted = Object.create(ctx, {
            runMutation: {
                value: async (...args: unknown[]) => {
                    observed.calls += 1;

                    return await (ctx.runMutation as (...a: unknown[]) => Promise<unknown>)(...args);
                },
            },
            runQuery: {
                value: async (...args: unknown[]) => {
                    observed.calls += 1;

                    return await (ctx.runQuery as (...a: unknown[]) => Promise<unknown>)(...args);
                },
            },
            vectors: { value: index.vectors },
        });

        return await verifyMemoryVectorScopeRun(counted, OWNER, claimedAt, {
            // The call budget is the real one only in the tests that are about it.
            callBudget: 10_000,
            ...(ready?.result?.startsWith("ready:") === true && { bucketReady: true }),
            sleep: async () => undefined,
            ...start,
            dirty: start?.dirty ?? false,
            ...(token !== undefined && { token }),
        });
    });

const claimResult = async (scope: string): Promise<string | undefined> =>
    await run(async (ctx) => {
        const row = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q: any) => q.eq("scope", scope).eq("key", OWNER))
            .first();

        return row?.result as string | undefined;
    });

/** Runs the jobs the scheduler would hand over, at the real call budget, until the shard is verified. How many runs. */
const driveToVerified = async (index: ReturnType<typeof fakeIndex>, claimedAt: number, callBudget = RUN_CALL_BUDGET): Promise<number> => {
    for (let runs = 1; runs <= 80; runs += 1) {
        const state = await claimResult(VERIFIED_CLAIM);
        const saved = state?.startsWith("{") === true ? (JSON.parse(state) as { after?: string; cursor?: string; dirty: boolean }) : undefined;

        await verify(index, claimedAt, {
            callBudget,
            dirty: saved?.dirty ?? false,
            ...(saved?.cursor !== undefined && { cursor: saved.cursor }),
            ...(saved?.after !== undefined && { after: saved.after }),
        });

        const after = await claimResult(VERIFIED_CLAIM);

        if (after?.startsWith("verified:") === true) {
            return runs;
        }
    }

    throw new Error("never verified");
};

const isWalkDone = async (): Promise<boolean> => await run(async (ctx) => await isMemoryVectorScopeDone(ctx, OWNER));

const gate = async () => await run(async (ctx) => await ctx.runQuery(getMemoryRetrievalGate, { userId: OWNER }));

const filterOn = async (): Promise<boolean> => {
    const { scopeFilter } = await gate();

    return scopeFilter;
};

describe("a late walk whose index upsert failed", () => {
    it("is repaired and verified before the filter turns on, however long ago the walk ended", async () => {
        const { claimedAt, ids } = await run(async (ctx) => {
            const first = await seedMemory(ctx);
            const lost = await seedMemory(ctx);
            const armedAt = await claimWalkDone(ctx);

            // The walk's patch of `lost` never reached the index; `first` is there.
            return { claimedAt: armedAt, ids: { first, lost } };
        });
        const index = fakeIndex({ [ids.first]: "u" });

        // A day, a week: time repairs nothing. The marker is the gate.
        expect(await filterOn()).toBe(false);

        const first = await verify(index, claimedAt);

        expect(first).toEqual({ read: 2, repaired: 1, verified: false });
        expect(index.upserts).toHaveLength(1);
        expect(index.upserts[0]).toMatchObject({ id: ids.lost, metadata: { memory_scope: "u", model_table_userId: `bge-m3|memories|${OWNER}` } });
        // A run that repaired is not trusted: the index answers from a moment ago.
        expect(await filterOn()).toBe(false);

        const second = await verify(index, claimedAt);

        expect(second).toEqual({ read: 2, repaired: 0, verified: true });
        expect(index.upserts).toHaveLength(1);
        expect(await run(async (ctx) => await isMemoryVectorScopeVerified(ctx, OWNER))).toBe(true);
        expect(await gate()).toMatchObject({ enabled: true, scopeFilter: true });
    });

    it("is found on the second page, and every page is read before the marker is recorded", async () => {
        const total = VERIFY_PAGE + 5;
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n < total; n += 1) {
                seeded.push(await seedMemory(ctx));
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        // Every vector is in the index but the last one: it is beyond the first page and past the first `getByIds` chunk.
        const held = Object.fromEntries(ids.slice(0, -1).map((id) => [id, "u"]));
        const index = fakeIndex(held);

        expect(await verify(index, claimedAt)).toEqual({ read: total, repaired: 1, verified: false });
        expect(index.upserts.map((upsert) => upsert.id)).toEqual([ids.at(-1)]);
        expect(Math.max(...index.calls.map((call) => call.length))).toBeLessThanOrEqual(PROBE_BATCH);
        expect(index.calls.flat()).toHaveLength(total);
        expect(await filterOn()).toBe(false);
        expect(await verify(index, claimedAt)).toEqual({ read: total, repaired: 0, verified: true });
        expect(await filterOn()).toBe(true);
    });

    it("writes nothing for a memory deleted between the read and the repair: the repair is queued only from the row it re-reads", async () => {
        const { claimedAt, memoryId, vectorId } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);
            const memory = await ctx.db.query("memories").first();

            return { claimedAt: await claimWalkDone(ctx), memoryId: memory._id, vectorId: seeded };
        });
        let reached = 0;
        // The memory (and its vector row) is deleted after the scan read it and before the repair writes.
        const index = fakeIndex(
            {},
            {
                beforeRequeue: async (ctx) => {
                    reached += 1;
                    await ctx.db.delete("memories", memoryId);
                    await ctx.db.delete("embeddings_1024", vectorId);
                },
            },
        );

        await verify(index, claimedAt);

        // The repair mutation ran, and the rows were deleted in it; neither the index write nor a delete followed.
        expect(reached).toBe(1);

        const { memory, vector } = await run(async (ctx) => {
            return { memory: await ctx.db.get("memories", memoryId), vector: await ctx.db.get("embeddings_1024", vectorId) };
        });

        expect(memory).toBeNull();
        expect(vector).toBeNull();
        expect(index.upserts).toEqual([]);
        expect(index.syncs).toEqual([]);
        expect(index.deletes).toEqual([]);
    });

    it("a run stops at its call budget inside a page and the next run goes on after the vectors handled: a lost vector past the stopping point is still repaired", async () => {
        const total = VERIFY_PAGE * 4;
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n < total; n += 1) {
                seeded.push(await seedMemory(ctx));
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        // Every vector is in the index but the last: it is on the last page, past what the first runs reach.
        const index = fakeIndex(Object.fromEntries(ids.slice(0, -1).map((id) => [id, "u"])));
        const first = await verify(index, claimedAt, { callBudget: 30, dirty: false });
        const firstState = JSON.parse(String(await claimResult(VERIFIED_CLAIM))) as { after?: string };

        // The first run stopped short of the shard, inside its first page (a probe per vector fills the budget).
        expect(first.read).toBeLessThanOrEqual(VERIFY_PAGE);
        expect(firstState.after).toBeDefined();
        expect(index.upserts).toEqual([]);

        const runs = await driveToVerified(index, claimedAt, 30);

        expect(runs).toBeGreaterThan(2);
        expect(index.upserts.map((upsert) => upsert.id)).toEqual([ids.at(-1)]);
        expect(await filterOn()).toBe(true);
    });

    it("does not record the shard verified while a queued repair write was dropped, and repairs it on the pass that finds it missing", async () => {
        const { claimedAt, vectorId } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);

            return { claimedAt: await claimWalkDone(ctx), vectorId: seeded };
        });
        const held: Record<string, string | undefined> = {};
        const dropping = fakeIndex(held, { dropUpserts: true });

        expect(await verify(dropping, claimedAt)).toMatchObject({ repaired: 1, verified: false });
        expect(held[vectorId]).toBeUndefined();

        // The next pass reads the index back, finds the vector still missing and queues it again: not verified yet.
        const dropped = fakeIndex(held, { dropUpserts: true });

        expect(await verify(dropped, claimedAt)).toMatchObject({ repaired: 1, verified: false });
        expect(await filterOn()).toBe(false);

        // Once a write lands, the pass after it finds the vector and records the marker.
        const working = fakeIndex(held);

        expect(await verify(working, claimedAt)).toMatchObject({ repaired: 1, verified: false });
        expect(await verify(working, claimedAt)).toMatchObject({ repaired: 0, verified: true });
        expect(await filterOn()).toBe(true);
    });

    it("resumes inside a page by the last vector handled, not a count: a row deleted between runs does not hide the rows after it", async () => {
        const total = VERIFY_PAGE;
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n < total; n += 1) {
                seeded.push(await seedMemory(ctx));
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        // The index holds none of them. A budget of 30 stops the first run inside the page, after the first batches.
        const index = fakeIndex({});

        await verify(index, claimedAt, { callBudget: 30, dirty: false });

        const saved = JSON.parse(String(await claimResult(VERIFIED_CLAIM))) as { after?: string; cursor?: string; dirty: boolean };

        expect(saved.after).toBeDefined();

        const handled = new Set(index.upserts.map((upsert) => upsert.id));

        expect(handled.size).toBeGreaterThan(0);
        expect(handled.size).toBeLessThan(total);

        // A memory (and its vector) that was handled is deleted before the next run: a count of rows would now point past the
        // first unhandled vector.
        const gone = [...handled][0] as string;

        await run(async (ctx) => {
            const memory = await ctx.db
                .query("memories")
                .withIndex("embeddingId", (q: any) => q.eq("embeddingId", gone))
                .first();

            await ctx.db.delete("memories", memory._id);
            await ctx.db.delete("embeddings_1024", gone);
        });

        await verify(index, claimedAt, { callBudget: 10_000, dirty: true, ...(saved.cursor !== undefined && { cursor: saved.cursor }), after: saved.after });

        // Every other vector of the page was written, including the ones after the deleted row.
        expect(new Set(index.upserts.map((upsert) => upsert.id))).toEqual(new Set(ids));
    });

    it("reaches verified when more vectors tie than the probe keeps: an id left out of a full answer is not read as missing", async () => {
        // Near-duplicates: far more vectors of one owner and scope than the probe's top-K, all in the index.
        const total = 120;
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n < total; n += 1) {
                seeded.push(await seedMemory(ctx));
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        const index = fakeIndex(Object.fromEntries(ids.map((id) => [id, "u"])));

        expect(await verify(index, claimedAt)).toMatchObject({ read: total, repaired: 0, verified: true });
        expect(index.upserts).toEqual([]);
        expect(await filterOn()).toBe(true);
    });

    it("detects the one of 101 identical vectors the metadata index does not cover and queues only it, with its bucket", async () => {
        // 101 covered ones in one bucket (more than the probe's top-K, so a probe of it is full) and the uncovered target alone in
        // another (a short answer without it proves it missing).
        const covered = 101;
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n <= covered; n += 1) {
                const id = await seedMemory(ctx);

                await ctx.db.patch("embeddings_1024", id, { memory_bucket: n === covered ? "1" : "0" });
                seeded.push(id);
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        const target = ids[covered] as string;
        const buckets = Object.fromEntries(ids.map((id) => [id, id === target ? "1" : "0"]));
        const index = fakeIndex(Object.fromEntries(ids.map((id) => [id, "u"])), { buckets, uncovered: [target] });

        expect(await verify(index, claimedAt)).toMatchObject({ read: covered + 1, repaired: 1, verified: false });
        expect(index.upserts.map((upsert) => upsert.id)).toEqual([target]);
        expect(index.upserts[0]?.metadata).toMatchObject({ memory_bucket: "1" });

        // Once written the vector is covered: the next pass is clean and the shard verified.
        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 0, verified: true });
        expect(await filterOn()).toBe(true);
    });

    it("gives a vector written before the bucket field one in the same transaction as its queued write, and verifies the shard once the index holds it", async () => {
        const { claimedAt, vectorId } = await run(async (ctx) => {
            // No bucket: the row of a vector written before the field existed.
            const seeded = await seedMemory(ctx, {}, OWNER, { memory_bucket: undefined });

            return { claimedAt: await claimWalkDone(ctx), vectorId: seeded };
        });
        const index = fakeIndex({ [vectorId]: "u" });

        // Held by the index without a bucket: the row is patched in the requeue, whose sync is the one write queued for it.
        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 1, verified: false });
        expect(index.upserts).toEqual([]);
        expect(index.syncs).toEqual([vectorId]);

        const row = await run(async (ctx) => await ctx.db.get("embeddings_1024", vectorId));

        expect(row.memory_bucket).toMatch(BUCKET);
        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 0, verified: true });
        expect(index.syncs).toHaveLength(1);
        expect(index.upserts).toEqual([]);
    });

    it("queues the bucketless vector again on the next pass when the write was dropped, and verifies the shard after it", async () => {
        const { claimedAt, vectorId } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx, {}, OWNER, { memory_bucket: undefined });

            return { claimedAt: await claimWalkDone(ctx), vectorId: seeded };
        });
        const held: Record<string, string | undefined> = { [vectorId]: "u" };
        // The index holds the vector under a bucket the row will never draw, so the difference shows whichever bucket it is given.
        const buckets: Record<string, string> = { [vectorId]: "none" };

        expect(await verify(fakeIndex(held, { buckets, dropUpserts: true }), claimedAt)).toMatchObject({ repaired: 1, verified: false });

        // The row has its bucket now, the index does not: the read-back finds the difference and queues it again.
        const retry = fakeIndex(held, { buckets });

        expect(await verify(retry, claimedAt)).toMatchObject({ repaired: 1, verified: false });
        expect(retry.upserts).toHaveLength(1);
        expect(await verify(retry, claimedAt)).toMatchObject({ repaired: 0, verified: true });
    });

    it("spends no more calls in a run than its budget, counting the calls it makes: reads, probes and the queued writes of a repair", async () => {
        const { claimedAt } = await run(async (ctx) => {
            for (let n = 0; n < VERIFY_PAGE; n += 1) {
                await seedMemory(ctx);
            }

            return { claimedAt: await claimWalkDone(ctx) };
        });
        const rows = await run(async (ctx) => await ctx.db.query("embeddings_1024").collect());
        // Five of them are lost: the run repairs through the mutation as well as reading and probing.
        const index = fakeIndex(Object.fromEntries(rows.slice(PROBE_BATCH).map((row: { _id: string }) => [row._id, "u"])));

        await verify(index, claimedAt, { callBudget: RUN_CALL_BUDGET, dirty: false });

        // Observed: queries and mutations the run called, `getByIds`, probes and writes queued. The run keeps two calls for its own
        // progress save and scheduling, which the count above already includes the save of.
        const observedTotal = observed.calls + index.calls.length + index.queries.length + index.upserts.length + index.syncs.length;

        expect(index.upserts).toHaveLength(PROBE_BATCH);
        expect(index.queries.length).toBeGreaterThanOrEqual(PROBE_BATCH);
        expect(observedTotal).toBeLessThanOrEqual(RUN_CALL_BUDGET);
    });

    it("keeps the shard unverified while a forced backfill write was dropped and the filtered query does not find the vector", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            const base = Date.now();

            vi.setSystemTime(base);

            const oldId = await run(async (ctx) => await seedMemory(ctx));

            vi.setSystemTime(base + 10_000);

            const claimedAt = await run(async (ctx) => {
                const armed = await claimWalkDone(ctx);
                const walk = await ctx.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", SCOPE_CLAIM).eq("key", OWNER))
                    .first();

                await ctx.db.patch("idempotencyClaims", walk._id, { claimedAt: base + 10_000 });

                return armed;
            });
            // `getByIds` answers with the right key, the filtered query does not return the vector (written before the metadata index).
            const held: Record<string, string | undefined> = { [oldId]: "u" };
            const dropping = fakeIndex(held, { dropUpserts: true, uncovered: [oldId] });

            // The backfill pass forces the upsert, which the index drops: not verified.
            expect(await verify(dropping, claimedAt, { backfill: true, dirty: false })).toMatchObject({ repaired: 1, verified: false });
            // The read-back pass: `getByIds` is fine, the probe is not: queued again, still not verified.
            expect(await verify(dropping, claimedAt)).toMatchObject({ repaired: 1, verified: false });
            expect(await filterOn()).toBe(false);

            // Once the write lands the probe finds it, and the pass after a repair is clean.
            const working = fakeIndex(held, { uncovered: [oldId] });

            expect(await verify(working, claimedAt)).toMatchObject({ repaired: 1, verified: false });
            expect(await verify(working, claimedAt)).toMatchObject({ repaired: 0, verified: true });
            expect(working.queries.length).toBeGreaterThan(0);
            expect(await filterOn()).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it("repairs a vector the index holds with another key", async () => {
        const { claimedAt, vectorId } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);

            return { claimedAt: await claimWalkDone(ctx), vectorId: seeded };
        });
        const index = fakeIndex({ [vectorId]: undefined });

        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 1 });
        expect(index.upserts[0]).toMatchObject({ id: vectorId, metadata: { memory_scope: "u" } });
    });
});

describe("what keeps the marker off", () => {
    it("records nothing when the index cannot be read", async () => {
        const claimedAt = await run(async (ctx) => {
            await seedMemory(ctx);

            return await claimWalkDone(ctx);
        });

        await expect(verify(fakeIndex({}, { failGet: true }), claimedAt)).rejects.toThrow("vectorize unavailable");
        expect(await filterOn()).toBe(false);
    });

    it("records nothing for a row the walk left without its key", async () => {
        const claimedAt = await run(async (ctx) => {
            const id = await seedMemory(ctx);

            await ctx.db.patch("embeddings_1024", id, { memory_scope: "b:other-bot" });

            return await claimWalkDone(ctx);
        });
        const index = fakeIndex({});

        expect(await verify(index, claimedAt)).toMatchObject({ verified: false });
        expect(index.upserts).toHaveLength(0);
    });

    it("records nothing for a walk restarted since the run began, nor before a walk is done", async () => {
        const armed = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);

            return { claimedAt: await claimWalkDone(ctx), id: seeded };
        });
        const index = fakeIndex({ [armed.id]: "u" });

        await run(async (ctx) => await restartMemoryVectorScope(ctx, OWNER));

        expect(await verify(index, armed.claimedAt)).toMatchObject({ verified: false });
        expect(await run(async (ctx) => await isMemoryVectorScopeVerified(ctx, OWNER))).toBe(false);
    });

    it("drops the verified marker when the walk starts over", async () => {
        const { claimedAt, id } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);

            return { claimedAt: await claimWalkDone(ctx), id: seeded };
        });

        expect(await verify(fakeIndex({ [id]: "u" }), claimedAt)).toMatchObject({ verified: true });
        await run(async (ctx) => await restartMemoryVectorScope(ctx, OWNER));
        expect(await filterOn()).toBe(false);
    });

    it("leaves other users' vectors alone", async () => {
        const claimedAt = await run(async (ctx) => {
            await seedMemory(ctx, {}, OTHER);

            return await claimWalkDone(ctx);
        });
        const index = fakeIndex({});

        expect(await verify(index, claimedAt)).toEqual({ read: 0, repaired: 0, verified: true });
        expect(index.calls).toHaveLength(0);
    });
});

describe("from the walk's end to the gate", () => {
    it("a real walk arms the verification, whose run on that claim turns the filter on", async () => {
        const { lost } = await run(async (ctx) => {
            // Walked memories: their vectors carry no key yet, and the index holds none of them.
            const seeded = await seedMemory(ctx);

            await ctx.db.patch("embeddings_1024", seeded, { memory_scope: "b:old" });

            return { lost: seeded };
        });

        await run(async (ctx) => await ctx.runMutation(sweepMemoryVectorScope, {}));

        for (let steps = 0; steps < 5 && !(await isWalkDone()); steps += 1) {
            const place = parseScopePlace(await claimResult(SCOPE_CLAIM));

            await run(
                async (ctx) =>
                    await ctx.runMutation(stepMemoryVectorScope, { chain: place.chain!, ...(place.cursor !== undefined && { cursor: place.cursor }) }),
            );
        }

        const armed = await run(async (ctx) => {
            const row = await ctx.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                .first();

            return row?.claimedAt as number | undefined;
        });

        expect(armed).toBeDefined();
        expect(await filterOn()).toBe(false);

        const index = fakeIndex({});

        expect(await verify(index, armed!)).toMatchObject({ repaired: 1, verified: false });
        expect(index.upserts[0]).toMatchObject({ id: lost, metadata: { memory_scope: "u" } });
        expect(await verify(index, armed!)).toMatchObject({ repaired: 0, verified: true });
        expect(await filterOn()).toBe(true);
    });
});

describe("the scan, the run token and the backfill", () => {
    it("verifies a memory edited mid-scan in the same pass: the scan's order does not depend on the memory's type", async () => {
        const total = VERIFY_PAGE + 5;
        const seen: string[] = [];
        const first = await run(async (ctx) => {
            for (let n = 0; n < total; n += 1) {
                await seedMemory(ctx, { type: n % 2 === 0 ? "activity" : "preference" });
            }

            return await ctx.runQuery(memoryVectorEntriesPage, { userId: OWNER });
        });

        seen.push(...first.entries.map((entry: { vectorId: string }) => entry.vectorId));
        expect(first.next).not.toBeNull();

        // Every memory's type is edited after the first page: a scan ordered by type would now skip or repeat rows.
        const second = await run(async (ctx) => {
            const all = await ctx.db.query("memories").collect();

            for (const memory of all) {
                await ctx.db.patch("memories", memory._id, { type: "identity" });
            }

            return await ctx.runQuery(memoryVectorEntriesPage, { cursor: first.next, userId: OWNER });
        });

        seen.push(...second.entries.map((entry: { vectorId: string }) => entry.vectorId));
        expect(second.next).toBeNull();
        expect(seen).toHaveLength(total);
        expect(new Set(seen).size).toBe(total);
    });

    it("a late job cannot rewind progress or record the marker once a newer run holds the claim", async () => {
        const { claimedAt } = await run(async (ctx) => {
            await seedMemory(ctx);

            return { claimedAt: await claimWalkDone(ctx) };
        });
        const rows = await run(async (ctx) => await ctx.db.query("embeddings_1024").collect());
        const index = fakeIndex(Object.fromEntries(rows.map((row: { _id: string }) => [row._id, "u"])));

        // The claim names run "t2", at a saved place; the late job of run "t1" arrives.
        await run(async (ctx) => {
            const row = await ctx.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                .first();

            await ctx.db.patch("idempotencyClaims", row._id, {
                result: JSON.stringify({ attempts: 2, cursor: "later-place", dirty: false, leaseUntil: Date.now() + 1000, token: "t2" }),
            });
        });

        const before = await claimResult(VERIFIED_CLAIM);
        const late = await verify(index, claimedAt, { dirty: false, token: "t1" });

        expect(late.verified).toBe(false);
        expect(await claimResult(VERIFIED_CLAIM)).toBe(before);
        expect(await filterOn()).toBe(false);

        // The current run, with the same pass found clean, does record it.
        expect(await verify(index, claimedAt, { dirty: false, token: "t2" })).toMatchObject({ verified: true });
    });

    it("backfills a vector written before the walk (already keyed), then verifies it, and leaves newer vectors alone", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            const base = Date.now();
            let oldId = "";
            let newId = "";
            let claimedAt = 0;

            // `old` is written, the walk begins 10 s later, `fresh` 10 s after that.
            vi.setSystemTime(base);
            oldId = await run(async (ctx) => await seedMemory(ctx));
            vi.setSystemTime(base + 10_000);
            claimedAt = await run(async (ctx) => {
                const armed = await claimWalkDone(ctx);
                const walk = await ctx.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", SCOPE_CLAIM).eq("key", OWNER))
                    .first();
                const verifying = await ctx.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                    .first();

                await ctx.db.patch("idempotencyClaims", walk._id, { claimedAt: base + 10_000 });
                await ctx.db.patch("idempotencyClaims", verifying._id, {
                    result: JSON.stringify({ attempts: 1, backfill: true, dirty: false, leaseUntil: base + 900_000, token: "first" }),
                });

                return armed;
            });
            vi.setSystemTime(base + 20_000);
            newId = await run(async (ctx) => await seedMemory(ctx));

            // The index already answers with the right key for both: only the old one is upserted again.
            const index = fakeIndex({ [newId]: "u", [oldId]: "u" });
            const backfill = await verify(index, claimedAt, { backfill: true, dirty: false });

            expect(index.upserts.map((upsert) => upsert.id)).toEqual([oldId]);
            // The backfill pass is followed by a read-back pass before the marker.
            expect(backfill.verified).toBe(false);
            expect(await filterOn()).toBe(false);

            const state = JSON.parse(String(await claimResult(VERIFIED_CLAIM))) as { backfill?: boolean };

            expect(state.backfill).toBeUndefined();
            expect(await verify(index, claimedAt, { dirty: false })).toMatchObject({ repaired: 0, verified: true });
            expect(index.upserts).toHaveLength(1);
            expect(await filterOn()).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("a merged guest's vector", () => {
    it("is repaired when the index holds its scope but still names the guest, and then verified", async () => {
        const { claimedAt, vectorId } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);

            return { claimedAt: await claimWalkDone(ctx), vectorId: seeded };
        });
        // Right scope in the index, the guest's user key: the scope check alone passes it, the filtered query never matches it.
        const userKeys = { [vectorId]: "bge-m3|memories|guest-old" };
        const index = fakeIndex({ [vectorId]: "u" }, { userKeys });

        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 1, verified: false });
        expect(index.upserts[0]?.metadata).toMatchObject({ memory_scope: "u", model_table_userId: `bge-m3|memories|${OWNER}` });
        expect(userKeys[vectorId]).toBe(`bge-m3|memories|${OWNER}`);

        // The index now matches what the filtered query selects on: the next pass is clean.
        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 0, verified: true });
        expect(await filterOn()).toBe(true);
    });
});

describe("a merged guest memory's stored owner key", () => {
    const GUEST_KEY = "bge-m3|memories|guest-old";
    const OWNER_KEY = `bge-m3|memories|${OWNER}`;

    it("is flagged by the scan, so a pass repairs it even when the index already holds the right key, and then finds nothing", async () => {
        const { claimedAt, vectorId } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);

            await ctx.db.patch("embeddings_1024", seeded, { model_table_userId: GUEST_KEY });

            return { claimedAt: await claimWalkDone(ctx), vectorId: seeded };
        });
        const index = fakeIndex({ [vectorId]: "u" });

        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 1, verified: false });

        const row = await run(async (ctx) => await ctx.db.get("embeddings_1024", vectorId));

        expect(row.model_table_userId).toBe(OWNER_KEY);
        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 0, verified: true });
    });
});

describe("before the index serves the bucket filter", () => {
    const canaryRows = async (): Promise<number> =>
        await run(async (ctx) => {
            const rows = (await ctx.db.query("embeddings_1024").collect()) as { memory_scope?: string }[];

            return rows.filter((row) => row.memory_scope === CANARY_SCOPE).length;
        });

    const verifyState = async () => JSON.parse(String(await claimResult(VERIFIED_CLAIM))) as { attempts: number; leaseUntil: number };

    it("probes and writes no bucket, spends no attempt and puts the run off for a retry interval", async () => {
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded = [await seedMemory(ctx, {}, OWNER, { memory_bucket: undefined }), await seedMemory(ctx)];

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        const index = fakeIndex(Object.fromEntries(ids.map((id) => [id, "u"])), { bucketIndexReady: false });
        const before = await verifyState();
        const result = await verify(index, claimedAt);

        expect(result).toEqual({ read: 0, repaired: 0, verified: false });
        // Only the canary was asked for, `READINESS_TRIES` times; no vector was read back, probed or written.
        expect(index.queries).toHaveLength(READINESS_TRIES);
        expect(index.calls).toEqual([]);
        expect(index.upserts).toEqual([]);

        const row = await run(async (ctx) => await ctx.db.get("embeddings_1024", ids[0] as string));

        expect(row.memory_bucket).toBeUndefined();
        expect(await canaryRows()).toBe(0);

        // The attempt the arming counted is given back, and the lease says when the sweep may arm it again.
        const after = await verifyState();

        expect(after.attempts).toBe(before.attempts - 1);
        expect(after.leaseUntil).toBeGreaterThanOrEqual(Date.now() + BUCKET_INDEX_RETRY_MS - 60_000);
        expect(await filterOn()).toBe(false);
    });

    it("never uses up a shard's attempts however many times the index is found not ready", async () => {
        const { claimedAt, id } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);

            return { claimedAt: await claimWalkDone(ctx), id: seeded };
        });
        const index = fakeIndex({ [id]: "u" }, { bucketIndexReady: false });

        for (let round = 0; round < VERIFY_MAX_ATTEMPTS + 3; round += 1) {
            // The lease lapsed: the sweep arms a run (one attempt counted), which finds the index not ready and gives it back.
            await run(async (ctx) => {
                const row = await ctx.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                    .first();

                await ctx.db.patch("idempotencyClaims", row._id, { result: JSON.stringify({ ...JSON.parse(row.result), leaseUntil: 0 }) });
                await ctx.runMutation(sweepMemoryVectorScope, {});
            });
            await verify(index, claimedAt);
        }

        const state = await verifyState();

        expect(state.attempts).toBeLessThan(VERIFY_MAX_ATTEMPTS - 1);
    });

    it("goes on once the canary is found, records it, and does not write a canary in the runs after", async () => {
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded = [await seedMemory(ctx), await seedMemory(ctx)];

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        const index = fakeIndex(Object.fromEntries(ids.map((id) => [id, "u"])));
        const first = await verify(index, claimedAt);

        expect(first).toMatchObject({ read: 2, repaired: 0, verified: true });
        expect(await canaryRows()).toBe(0);
        expect(String(await claimResult(BUCKET_READY_CLAIM))).toMatch(READY_TIME);

        const canaryQueries = () =>
            index.queries.filter((query) => (query as { filter: { memory_scope?: { $in: string[] } } }).filter.memory_scope?.$in.includes(CANARY_SCOPE));

        expect(canaryQueries()).toHaveLength(1);

        // A later run reads the readiness from the claim: no second canary.
        await verify(index, claimedAt);
        expect(canaryQueries()).toHaveLength(1);
    });

    it("leaves room in a run's budget for the canary check and one batch", () => {
        expect(2 + CANARY_CALLS + 1 + BATCH_CALLS).toBeLessThanOrEqual(RUN_CALL_BUDGET);
    });
});

describe("a superseded job", () => {
    const GUEST_KEY = "bge-m3|memories|guest-old";
    const OWNER_KEY = `bge-m3|memories|${OWNER}`;

    it("writes no corrected row and queues no index write for a job whose token is no longer the claim's", async () => {
        const index = fakeIndex({});
        const result = await run(async (ctx) => {
            const vectorId = await seedMemory(ctx);

            await ctx.db.patch("embeddings_1024", vectorId, { model_table_userId: GUEST_KEY });

            const claimedAt = await claimWalkDone(ctx);
            const claim = await ctx.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                .first();

            await ctx.db.patch("idempotencyClaims", claim._id, {
                result: JSON.stringify({ attempts: 2, dirty: false, leaseUntil: Date.now() + 1000, token: "t2" }),
            });

            const wrapped = Object.create(ctx, { vectors: { value: index.vectors } });
            const stale = await requeueMemoryVectorsForRun(wrapped, OWNER, { claimedAt, token: "t1" }, [vectorId]);
            const afterStale = await ctx.db.get("embeddings_1024", vectorId);
            const current = await requeueMemoryVectorsForRun(wrapped, OWNER, { claimedAt, token: "t2" }, [vectorId]);
            const afterCurrent = await ctx.db.get("embeddings_1024", vectorId);

            return { afterCurrent: afterCurrent.model_table_userId, afterStale: afterStale.model_table_userId, current, stale };
        });

        expect(result.stale).toEqual([]);
        expect(result.afterStale).toBe(GUEST_KEY);
        expect(index.upserts).toEqual([]);
        expect(result.current).toHaveLength(1);
        expect(result.afterCurrent).toBe(OWNER_KEY);
    });

    it("writes nothing for a job of a walk a guest merge restarted since: its claim is gone", async () => {
        const index = fakeIndex({});
        const written = await run(async (ctx) => {
            const vectorId = await seedMemory(ctx);
            const claimedAt = await claimWalkDone(ctx);

            await restartMemoryVectorScope(ctx, OWNER);

            return await requeueMemoryVectorsForRun(Object.create(ctx, { vectors: { value: index.vectors } }), OWNER, { claimedAt }, [vectorId]);
        });

        expect(written).toEqual([]);
        expect(index.upserts).toEqual([]);
    });

    it("repairs nothing: its token no longer matches the claim, so no page is served", async () => {
        const { claimedAt } = await run(async (ctx) => {
            await seedMemory(ctx);

            return { claimedAt: await claimWalkDone(ctx) };
        });
        const index = fakeIndex({});

        await run(async (ctx) => {
            const row = await ctx.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                .first();

            await ctx.db.patch("idempotencyClaims", row._id, {
                result: JSON.stringify({ attempts: 2, dirty: false, leaseUntil: Date.now() + 1000, token: "t2" }),
            });
        });

        await verify(index, claimedAt, { dirty: false, token: "t1" });

        expect(index.upserts).toEqual([]);
        expect(index.calls).toEqual([]);
    });
});

describe("a repair that patches the row", () => {
    const GUEST_KEY = "bge-m3|memories|guest-old";

    it("queues one index write for it, the patch's own sync, and fills in the vector text the sync reads", async () => {
        const { bucketless, claimedAt, guest } = await run(async (ctx) => {
            const first = await seedMemory(ctx);
            const second = await seedMemory(ctx, {}, OWNER, { memory_bucket: undefined });

            await ctx.db.patch("embeddings_1024", first, { model_table_userId: GUEST_KEY });

            return { bucketless: second, claimedAt: await claimWalkDone(ctx), guest: first };
        });
        const index = fakeIndex({ [bucketless]: "u", [guest]: "u" });

        expect(await verify(index, claimedAt)).toMatchObject({ read: 2, repaired: 2, verified: false });
        // One write per row, by the sync of its patch: the explicit upsert is for a row that needed none.
        expect(index.upserts).toEqual([]);
        expect(new Set(index.syncs)).toEqual(new Set([bucketless, guest]));
        expect(index.syncs).toHaveLength(2);

        const rows = await run(async (ctx) => await Promise.all([ctx.db.get("embeddings_1024", guest), ctx.db.get("embeddings_1024", bucketless)]));

        expect(rows[0].model_table_userId).toBe(`bge-m3|memories|${OWNER}`);
        expect(rows[1].memory_bucket).toMatch(BUCKET);

        // The sync reads `vectorText`: a row without it would be deleted from the index, so the patch carries it.
        for (const row of rows) {
            expect(JSON.parse(row.vectorText as string)).toHaveLength(1024);
        }

        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 0, verified: true });
    });

    it("keeps the explicit upsert for a row that needs no patch, and a run with a whole page of patched rows stays inside its budget", async () => {
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n < VERIFY_PAGE; n += 1) {
                const id = await seedMemory(ctx);

                await ctx.db.patch("embeddings_1024", id, { model_table_userId: GUEST_KEY });
                seeded.push(id);
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        const index = fakeIndex(Object.fromEntries(ids.map((id) => [id, "u"])));

        await verify(index, claimedAt, { callBudget: RUN_CALL_BUDGET, dirty: false });

        // Mutations and queries the run made, plus the index reads and the writes queued (each patched row's sync is one write).
        const observedTotal = observed.calls + index.calls.length + index.queries.length + index.upserts.length + index.syncs.length;

        expect(index.syncs.length).toBeGreaterThan(0);
        expect(index.upserts).toEqual([]);
        expect(observedTotal).toBeLessThanOrEqual(RUN_CALL_BUDGET);

        // A row the walk wrote long ago but that needs no patch is written by an explicit upsert, once.
        const plain = await run(async (ctx) => await seedMemory(ctx));
        const otherIndex = fakeIndex({});

        await run(async (ctx) => {
            otherIndex.holder.ctx = ctx;
            currentIndex = otherIndex;

            return await requeueMemoryVectors(Object.create(ctx, { vectors: { value: otherIndex.vectors } }), OWNER, [plain]);
        });
        expect(otherIndex.upserts.map((upsert) => upsert.id)).toEqual([plain]);
    });
});

describe("what a repair writes to the index", () => {
    it("is the stored embedding of the vector, not any other", async () => {
        // A distinctive embedding: no two positions alike, so a repair that sent another (an empty one, the probe's) would differ.
        const distinct = Array.from({ length: 1024 }, (_, index) => (index % 17) / 17 + index / 100_000);
        const { claimedAt, vectorId } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx, {}, OWNER, { vector: distinct });

            return { claimedAt: await claimWalkDone(ctx), vectorId: seeded };
        });
        const index = fakeIndex({});

        expect(await verify(index, claimedAt)).toMatchObject({ repaired: 1 });
        expect(index.upserts).toHaveLength(1);
        expect(index.upserts[0]?.id).toBe(vectorId);
        expect(index.upserts[0]?.values).toEqual(distinct);
        expect(JSON.parse(String(index.upserts[0]?.input))).toEqual(distinct);
    });
});

describe("which vectors a repair may write", () => {
    it("skips a vector no memory points to any more", async () => {
        const written = await run(async (ctx) => {
            const linked = await seedMemory(ctx);
            const unlinked = await seedMemory(ctx);
            const memory = await ctx.db
                .query("memories")
                .withIndex("embeddingId", (q: any) => q.eq("embeddingId", unlinked))
                .first();

            await ctx.db.patch("memories", memory._id, { embeddingId: null });

            const index = fakeIndex({});

            const result = await requeueMemoryVectors(Object.create(ctx, { vectors: { value: index.vectors } }), OWNER, [linked, unlinked]);

            return { linked, queued: index.upserts.map((upsert) => upsert.id), result };
        });

        expect(written.result).toEqual([written.linked]);
        expect(written.queued).toEqual([written.linked]);
    });

    it("writes nothing for an account being erased, though its vectors are linked", async () => {
        const index = fakeIndex({});
        const written = await run(async (ctx) => {
            const first = await seedMemory(ctx);
            const second = await seedMemory(ctx);

            await ctx.db.insert("gdprRequests", { requestedAt: 1, requestType: "deletion", status: "pending", userEmail: "a@example.com", userId: OWNER });

            return await requeueMemoryVectors(Object.create(ctx, { vectors: { value: index.vectors } }), OWNER, [first, second]);
        });

        expect(written).toEqual([]);
        expect(index.upserts).toEqual([]);
    });
});

describe("the empty-filter diagnostic's window", () => {
    it("counts a vector in the second merged window (past one window's worth of ids)", async () => {
        const count = await run(async (ctx) => {
            const real = await seedMemory(ctx);
            const ids = [...Array.from({ length: 150 }, (_, index) => `no-such-vector-${String(index)}`), real];

            return await ctx.runQuery(countOlderMemoryVectors, { embeddingIds: ids, olderThanMs: -60_000 });
        });

        expect(count).toBe(1);
    });
});

describe("the periodic re-check", () => {
    const sweep = async () => await run(async (ctx) => await ctx.runMutation(sweepMemoryVectorScope, {}));

    /** A verified shard: the walk done, the marker recorded `ageMs` ago. */
    const verifiedShard = async (ageMs: number): Promise<string[]> =>
        await run(async (ctx) => {
            const ids = [await seedMemory(ctx), await seedMemory(ctx)];
            const at = Date.now() - ageMs;

            await ctx.db.insert("idempotencyClaims", {
                claimedAt: at - 1000,
                expiresAt: Date.now() + 86_400_000,
                key: OWNER,
                result: `done:${String(at - 1000)}`,
                scope: SCOPE_CLAIM,
                userId: OWNER,
            });
            await ctx.db.insert("idempotencyClaims", {
                claimedAt: at,
                expiresAt: Date.now() + 86_400_000,
                key: OWNER,
                result: `verified:${String(at)}`,
                scope: VERIFIED_CLAIM,
                userId: OWNER,
            });

            return ids;
        });

    const recheckClaim = async () =>
        await run(async (ctx) => {
            const row = await ctx.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", RECHECK_CLAIM).eq("key", OWNER))
                .first();

            return row as { claimedAt: number; result: string } | null;
        });

    it("repairs a vector lost after the verification in a later scheduled run, and the filter stays on throughout", async () => {
        const ids = await verifiedShard(RECHECK_INTERVAL_MS + 1000);
        const index = fakeIndex({ [ids[0]!]: "u" });

        // The sweep arms the re-check; the filter does not move.
        await sweep();
        expect(await filterOn()).toBe(true);

        const armed = await recheckClaim();

        expect(armed).not.toBeNull();

        const first = await verify(index, armed!.claimedAt, { dirty: false, recheck: true });

        expect(first).toMatchObject({ repaired: 1 });
        expect(index.upserts.map((upsert) => upsert.id)).toEqual([ids[1]]);
        expect(await filterOn()).toBe(true);

        // The pass that repaired is followed by a clean one, which ends the re-check.
        await verify(index, armed!.claimedAt, { dirty: false, recheck: true });
        expect(index.upserts).toHaveLength(1);
        expect((await recheckClaim())!.result).toMatch(VERIFIED_TIME);
        expect(await filterOn()).toBe(true);
    });

    it("leaves a shard alone until its last clean pass is a week old, and checks one shard per sweep", async () => {
        await verifiedShard(RECHECK_INTERVAL_MS - 60_000);
        await sweep();

        expect(await recheckClaim()).toBeNull();

        await run(async (ctx) => {
            const row = await ctx.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                .first();

            await ctx.db.patch("idempotencyClaims", row._id, { result: `verified:${String(Date.now() - RECHECK_INTERVAL_MS - 1000)}` });
        });
        await sweep();

        const first = await recheckClaim();

        expect(first).not.toBeNull();

        // Running: a second sweep arms nothing more.
        await sweep();
        expect(JSON.parse((await recheckClaim())!.result)).toMatchObject({ attempts: 1 });
    });

    it("tries a re-check afresh a week after its runs all died, so an index outage never stops it for good", async () => {
        await verifiedShard(3 * RECHECK_INTERVAL_MS);
        await run(async (ctx) => {
            await ctx.db.insert("idempotencyClaims", {
                claimedAt: Date.now() - 2 * RECHECK_INTERVAL_MS,
                expiresAt: Date.now() + 86_400_000,
                key: OWNER,
                result: JSON.stringify({ attempts: VERIFY_MAX_ATTEMPTS, dirty: false, leaseUntil: Date.now() - RECHECK_INTERVAL_MS - 1000 }),
                scope: RECHECK_CLAIM,
                userId: OWNER,
            });
        });
        await sweep();

        expect(JSON.parse((await recheckClaim())!.result)).toMatchObject({ attempts: 1 });
    });

    it("a clean re-check records its time, and the shard is not read again for a week", async () => {
        const ids = await verifiedShard(RECHECK_INTERVAL_MS + 1000);

        await sweep();

        const armed = await recheckClaim();

        await verify(fakeIndex(Object.fromEntries(ids.map((id) => [id, "u"]))), armed!.claimedAt, { dirty: false, recheck: true });
        await sweep();

        expect((await recheckClaim())!.result).toMatch(VERIFIED_TIME);
    });
});

describe("arming the verification", () => {
    const sweep = async () => await run(async (ctx) => await ctx.runMutation(sweepMemoryVectorScope, {}));
    const verifyState = async () =>
        await run(async (ctx) => {
            const row = await ctx.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                .first();

            return row?.result as string | undefined;
        });

    it("is started by a sweep of a finished walk, once per lease, and stops after VERIFY_MAX_ATTEMPTS runs", async () => {
        await run(async (ctx) => {
            await ctx.db.insert("idempotencyClaims", {
                claimedAt: Date.now() - 5000,
                expiresAt: Date.now() + 86_400_000,
                key: OWNER,
                result: `done:${String(Date.now() - 5000)}`,
                scope: SCOPE_CLAIM,
                userId: OWNER,
            });
        });

        await sweep();
        expect(JSON.parse(String(await verifyState()))).toMatchObject({ attempts: 1 });
        await sweep();
        expect(JSON.parse(String(await verifyState()))).toMatchObject({ attempts: 1 });

        // The lease lapsed, every time: another run each, up to the limit.
        for (let attempt = 0; attempt < VERIFY_MAX_ATTEMPTS + 2; attempt += 1) {
            await run(async (ctx) => {
                const row = await ctx.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", VERIFIED_CLAIM).eq("key", OWNER))
                    .first();

                await ctx.db.patch("idempotencyClaims", row._id, { result: JSON.stringify({ ...JSON.parse(row.result), leaseUntil: 0 }) });
            });
            await sweep();
        }

        expect(JSON.parse(String(await verifyState()))).toMatchObject({ attempts: VERIFY_MAX_ATTEMPTS });
    });
});
