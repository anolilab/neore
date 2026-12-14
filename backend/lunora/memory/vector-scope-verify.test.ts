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
import { memoryVectorEntriesPage, requeueMemoryVectors, RUN_CALL_BUDGET } from "./vector-scope-verify";
import {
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
import { GET_BY_IDS_CHUNK, VERIFY_PAGE, verifyMemoryVectorScopeRun } from "./vector-scope-verify";

const { registry } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>() };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const OWNER = "owner-verify";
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
            .input({ ids: v.array(v.string()) })
            .output(v.array(v.string()))
            .mutation(async ({ args, ctx }) => {
                await currentIndex?.beforeRequeue?.(ctx);

                return await requeueMemoryVectors(Object.create(ctx, { vectors: { value: currentIndex?.vectors } }), currentUserShard() as string, args.ids);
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
const seedMemory = async (ctx: any, fields: Record<string, unknown> = {}, userId = OWNER): Promise<string> => {
    const vectorId = await ctx.db.insert("embeddings_1024", {
        memory_scope: "u",
        model: "bge-m3",
        model_table_userId: `bge-m3|memories|${userId}`,
        table: "memories",
        userId,
        vector: VECTOR,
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
    id: string;
    metadata?: Record<string, unknown>;
}

/** Vectorize with the ids it holds and the key each has; `upsertNow` stores, `getByIds` answers what it holds. */
const fakeIndex = (
    held: Record<string, string | undefined>,
    options: { beforeRequeue?: (ctx: any) => Promise<void>; dropUpserts?: boolean; failGet?: boolean; userKeys?: Record<string, string> } = {},
) => {
    const userKeys = options.userKeys ?? {};
    const holder: { ctx?: any } = {};
    const deletes: string[] = [];
    const upserts: Upsert[] = [];
    const calls: string[][] = [];

    return {
        beforeRequeue: options.beforeRequeue,
        calls,
        deletes,
        holder,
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
                                      held[id] === undefined ? {} : { memory_scope: held[id], model_table_userId: userKeys[id] ?? `bge-m3|memories|${OWNER}` },
                                  values: [],
                              },
                          ]
                        : [],
                );
            },
            upsert: async (_index: string, input: Upsert) => {
                upserts.push(input);

                // A write the mutation queued and the index never applied (a failed after-commit write is not reported).
                if (options.dropUpserts === true) {
                    return;
                }

                held[input.id] = input.metadata?.memory_scope as string | undefined;
                userKeys[input.id] = input.metadata?.model_table_userId as string;
            },
        },
    };
};

const verify = async (
    index: ReturnType<typeof fakeIndex>,
    claimedAt: number,
    start?: { backfill?: boolean; cursor?: string; dirty: boolean; recheck?: boolean; token?: string },
) =>
    await run(async (ctx) => {
        vi.spyOn(ctx.log, "event").mockImplementation(() => undefined);
        index.holder.ctx = ctx;
        currentIndex = index;

        // The job's token is the claim's current one, as the scheduler hands it over; a test of a stale job names its own.
        const row = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q: any) => q.eq("scope", start?.recheck === true ? RECHECK_CLAIM : VERIFIED_CLAIM).eq("key", OWNER))
            .first();
        const token = start?.token ?? (JSON.parse(row?.result?.startsWith("{") === true ? row.result : "{}") as { token?: string }).token;

        return await verifyMemoryVectorScopeRun(Object.create(ctx, { vectors: { value: index.vectors } }), OWNER, claimedAt, {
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
        expect(await gate()).toEqual({ enabled: true, scopeFilter: true });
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
        expect(Math.max(...index.calls.map((call) => call.length))).toBeLessThanOrEqual(GET_BY_IDS_CHUNK);
        expect(index.calls.flat()).toHaveLength(total);
        expect(await filterOn()).toBe(false);
        expect(await verify(index, claimedAt)).toEqual({ read: total, repaired: 0, verified: true });
        expect(await filterOn()).toBe(true);
    });

    it("reads a shard larger than one run's call budget over several runs, and marks it only after the last page", async () => {
        const total = VERIFY_PAGE * 20;
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n < total; n += 1) {
                seeded.push(await seedMemory(ctx));
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        // The last vector is lost: it is on the last page, beyond what one run's budget reaches.
        const index = fakeIndex(Object.fromEntries(ids.slice(0, -1).map((id) => [id, "u"])));
        const firstRun = await verify(index, claimedAt);

        expect(firstRun.read).toBeLessThan(total);
        expect(firstRun.verified).toBe(false);
        expect(index.upserts).toHaveLength(0);

        // The run saved its place; the next starts there, as the scheduler hands it over.
        const saved = JSON.parse(String(await claimResult(VERIFIED_CLAIM))) as { cursor?: string; dirty: boolean };

        expect(saved.cursor).toBeDefined();

        let start: { cursor?: string; dirty: boolean } | undefined = saved;
        let runs = 0;

        while (start !== undefined && runs < 10) {
            await verify(index, claimedAt, start);
            runs += 1;

            const state = JSON.parse(String(await claimResult(VERIFIED_CLAIM))) as { cursor?: string; dirty: boolean };

            start = state.cursor === undefined ? undefined : state;
        }

        expect(index.upserts.map((upsert) => upsert.id)).toEqual([ids.at(-1)]);
        // The pass that repaired is not trusted; the new pass finds nothing and marks.
        expect(await filterOn()).toBe(false);

        const state = JSON.parse(String(await claimResult(VERIFIED_CLAIM))) as { cursor?: string; dirty: boolean };
        let again: { cursor?: string; dirty: boolean } | undefined = state;

        for (let guard = 0; again !== undefined && guard < 10; guard += 1) {
            await verify(index, claimedAt, again);

            const next = await claimResult(VERIFIED_CLAIM);

            again = next?.startsWith("verified:") === true ? undefined : (JSON.parse(String(next)) as { cursor?: string; dirty: boolean });
        }

        expect(await filterOn()).toBe(true);
    });

    it("writes nothing for a memory deleted between the read and the repair: the repair is queued only from the row it re-reads", async () => {
        const { claimedAt, memoryId, vectorId } = await run(async (ctx) => {
            const seeded = await seedMemory(ctx);
            const memory = await ctx.db.query("memories").first();

            return { claimedAt: await claimWalkDone(ctx), memoryId: memory._id, vectorId: seeded };
        });
        // The memory (and its vector row) is deleted after the scan read it and before the repair writes.
        const index = fakeIndex(
            {},
            {
                beforeRequeue: async (ctx) => {
                    await ctx.db.delete("memories", memoryId);
                    await ctx.db.delete("embeddings_1024", vectorId);
                },
            },
        );

        await verify(index, claimedAt);

        expect(index.upserts).toEqual([]);
        expect(index.deletes).toEqual([]);
    });

    it("a run stops at its call budget and the next run continues: more than one page and more than one budget of lost vectors", async () => {
        const total = VERIFY_PAGE * 4;
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n < total; n += 1) {
                seeded.push(await seedMemory(ctx));
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        const index = fakeIndex({});
        const first = await verify(index, claimedAt);

        // The first run queued at most what the budget allows (two to start, then a read, a `getByIds` and a mutation per page,
        // and one call per queued write), and did not reach every vector.
        expect(index.upserts.length + 2 + 3).toBeLessThanOrEqual(RUN_CALL_BUDGET);
        expect(index.upserts.length).toBeLessThan(total);
        expect(first.verified).toBe(false);

        const saved = JSON.parse(String(await claimResult(VERIFIED_CLAIM))) as { cursor?: string };

        // It saved a place to go on from, and a later run goes on and repairs the rest.
        expect(saved.cursor).toBeDefined();
        await verify(index, claimedAt, { cursor: saved.cursor, dirty: true });
        await verify(index, claimedAt, JSON.parse(String(await claimResult(VERIFIED_CLAIM))));
        expect(index.upserts.length).toBeGreaterThan(first.repaired);
        expect(new Set(index.upserts.map((upsert) => upsert.id)).size).toBeGreaterThan(first.repaired);
        expect(ids).toHaveLength(total);
    });

    it("a page that spends the run's budget partway is read again by the next run: no vector after the stopping point is skipped", async () => {
        const total = VERIFY_PAGE * 4;
        const { claimedAt, ids } = await run(async (ctx) => {
            const seeded: string[] = [];

            for (let n = 0; n < total; n += 1) {
                seeded.push(await seedMemory(ctx));
            }

            return { claimedAt: await claimWalkDone(ctx), ids: seeded };
        });
        // Every vector is lost: the repairs of a page cost more calls than a run has left after the first pages.
        const index = fakeIndex({});
        let start: { cursor?: string; dirty: boolean } | undefined;
        let stoppedMidPass = 0;

        for (let runs = 0; runs < 30; runs += 1) {
            await verify(index, claimedAt, start);

            const state = await claimResult(VERIFIED_CLAIM);

            if (state?.startsWith("verified:") === true) {
                break;
            }

            // The next job, as the scheduler hands it over: at the saved place, or a new pass from the start.
            const saved = JSON.parse(String(state)) as { cursor?: string; dirty: boolean };

            if (saved.cursor !== undefined) {
                stoppedMidPass += 1;
            }

            start = { dirty: false, ...(saved.cursor !== undefined && { cursor: saved.cursor }) };

            if (saved.cursor === undefined) {
                start = undefined;
            }
        }

        // The premise: runs did stop at a saved place before the pass ended, so the next one resumed there.
        expect(stoppedMidPass).toBeGreaterThan(0);
        expect(new Set(index.upserts.map((upsert) => upsert.id))).toEqual(new Set(ids));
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

describe("a superseded job", () => {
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

    it("writes the owner's key as the vector's user metadata, not the stored column of a merged guest", async () => {
        const { claimedAt } = await run(async (ctx) => {
            const id = await seedMemory(ctx);

            await ctx.db.patch("embeddings_1024", id, { model_table_userId: "bge-m3|memories|guest-old" });

            return { claimedAt: await claimWalkDone(ctx) };
        });
        const index = fakeIndex({});

        await verify(index, claimedAt);

        expect(index.upserts[0]?.metadata).toMatchObject({ model_table_userId: `bge-m3|memories|${OWNER}` });
    });
});

describe("which vectors a repair may write", () => {
    it("skips a vector no memory points to any more", async () => {
        const written = await run(async (ctx) => {
            const linked = await seedMemory(ctx);
            const unlinked = await seedMemory(ctx);
            const memory = await ctx.db.query("memories").order("desc").first();

            await ctx.db.patch("memories", memory._id, { embeddingId: null });

            const index = fakeIndex({});

            return await requeueMemoryVectors(Object.create(ctx, { vectors: { value: index.vectors } }), OWNER, [linked, unlinked]);
        });

        expect(written).toHaveLength(1);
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
