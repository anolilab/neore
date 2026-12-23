/**
 * A retired memory (superseded, merged, decayed, expired) keeps its row as history but loses its vector, and deleting a
 * memory takes its older versions and its digest entries with it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import { deleteVectorRow } from "../agent/table-writes";
import type { Id } from "../_generated/dataModel";
import { memoryLogger } from "../lib/logger";
import schema from "../schema";
import { BATCH } from "../gdpr/batch";
import { deleteUserMemoryReflectionData } from "./gdpr";
import {
    clearAllMemoriesOf,
    clearAllUserMemories,
    deleteMemory,
    getMemoryStats,
    linkMemoryEmbeddings,
    noteMemoryCleanupFailure,
    retryMemoryVectorDelete,
    runMemoryCleanup,
    saveMemory,
    saveMemoryBatch,
    stepMemoryCleanup,
    supersedeMemory,
    sweepMemoryCleanups,
} from "./functions";
import { applyReflectionOps, saveMemoryDigest } from "./reflection";
import { bringBackMemory, listRetiredMemories } from "./retired";
import { RETIRED_VECTORS_PAGE, stepRetiredMemoryVectors, sweepRetiredMemoryVectors } from "./retired-vectors";
import { cronsLogger } from "../lib/logger";
import { runInShard } from "../lib/shard-context";
import { runShardHousekeeping } from "../lib/shard-housekeeping";

const { registry, sessionFrom } = vi.hoisted(() => {
    return {
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

// Only the two procedures the cleanup job calls are registered; the jobs it schedules keep their plain references.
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
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

vi.mock("../agent/table-writes", async (importOriginal) => {
    const original = await importOriginal<typeof import("../agent/table-writes")>();

    return { ...original, deleteVectorRow: vi.fn(original.deleteVectorRow) };
});

const OWNER = "owner-user";
const OTHER = "other-user";

let harness: ReturnType<typeof lunoraTest>;

type Ctx = Parameters<Parameters<ReturnType<typeof lunoraTest>["run"]>[0]>[0];

const run = <T>(body: (ctx: Ctx) => Promise<T>): Promise<T> => harness.run(body);
const asOwner = () => harness.withIdentity({ userId: OWNER } as never);
const retryJobs = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("retryMemoryVectorDelete") === true);
const continuationJobs = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("runMemoryCleanup") === true);

/** A memory with a vector of its own. */
const seed = async (memory: string, userId = OWNER): Promise<{ embeddingId: Id<"embeddings_768">; memoryId: Id<"memories"> }> =>
    await run(async (ctx) => {
        const embeddingId = await ctx.db.insert("embeddings_768", {
            model: "m",
            table: "memories",
            userId,
            vector: Array.from({ length: 768 }, (_, index) => index / 768),
        });
        const memoryId = await ctx.db.insert("memories", { embeddingId, memory, type: "preference", userId });

        return { embeddingId, memoryId };
    });

const supersededByOf = async (id: Id<"memories">) => {
    const row = await run(async (ctx) => await ctx.db.get("memories", id));

    return row?.supersededBy;
};
const embeddingOf = async (id: Id<"memories">) => {
    const row = await run(async (ctx) => await ctx.db.get("memories", id));

    return row?.embeddingId;
};
const rowOf = async (id: Id<"memories">) => await run(async (ctx) => await ctx.db.get("memories", id));
const vectorExists = async (id: Id<"embeddings_768">): Promise<boolean> => (await run(async (ctx) => await ctx.db.get("embeddings_768", id))) !== null;

/** Saves `memory` as the new version of `older` (the belief-revision path). */
const supersede = async (older: Id<"memories">, memory: string): Promise<Id<"memories">> =>
    (await run(
        async (ctx) => await ctx.runMutation(saveMemory as never, { memory, supersedes: older, type: "preference", userId: OWNER } as never),
    )) as Id<"memories">;

beforeAll(async () => {
    const functions = await import("./functions");

    registry.set("memory_functions:stepMemoryCleanup", functions.stepMemoryCleanup);
    registry.set("memory_functions:noteMemoryCleanupFailure", functions.noteMemoryCleanupFailure);
    registry.set("memory_functions:clearMemoriesBatch", functions.clearMemoriesBatch);
    registry.set("memory_functions:countMemoriesToClear", functions.countMemoriesToClear);
    registry.set("memory_retired_vectors:sweepRetiredMemoryVectors", sweepRetiredMemoryVectors);
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
    vi.spyOn(memoryLogger, "warn").mockImplementation(() => undefined);
    vi.spyOn(memoryLogger, "error").mockImplementation(() => undefined);
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("a retired row loses its vector", () => {
    it("drops the old row's vector when a newer statement supersedes it, and keeps the row", async () => {
        const supersededAt = Date.UTC(2026, 10, 28, 12);
        const old = await seed("likes tea");

        vi.useFakeTimers({ now: supersededAt, toFake: ["Date"] });

        const next = await supersede(old.memoryId, "likes green tea");

        const row = await rowOf(old.memoryId);

        expect(row).not.toBeNull();
        expect(row?.supersededBy).toBe(next);
        expect(row).toMatchObject({ retiredReason: "revised" });
        expect(row?.retiredAt).toBe(supersededAt);
        expect(row?.embeddingId).toBeUndefined();
        expect(await vectorExists(old.embeddingId)).toBe(false);
    });

    it("drops the vectors of the originals a compression retires", async () => {
        const a = await seed("likes tea");
        const b = await seed("likes coffee");

        const [saved] = (await run(
            async (ctx) =>
                await ctx.runMutation(
                    saveMemoryBatch as never,
                    { compressedFrom: [a.memoryId, b.memoryId], memories: [{ memory: "likes hot drinks", type: "preference", userId: OWNER }] } as never,
                ),
        )) as Id<"memories">[];

        expect(saved).toBeDefined();
        // Each original points at the summary it went into, so deleting the summary erases it with it.
        expect(await supersededByOf(a.memoryId)).toBe(saved);
        expect(await rowOf(a.memoryId)).toMatchObject({ retiredReason: "compressed" });
        expect(await vectorExists(a.embeddingId)).toBe(false);
        expect(await vectorExists(b.embeddingId)).toBe(false);
    });

    it("drops the vector of a row reflection expires, and of one it merges away or promotes, and says why each went", async () => {
        const expired = await seed("in Lisbon until 2026-09-20");
        const kept = await seed("lives in Porto");
        const absorbed = await seed("lives in porto city");
        const sourceA = await seed("runs on Mondays");
        const sourceB = await seed("runs on Fridays");
        const lapsed = await seed("in Rome until 2020-01-01");
        const merged = await seed("lives in Porto, Portugal");
        const restated = await seed("lives in Porto these days");

        await run(async (ctx) => {
            await ctx.db.patch("memories", lapsed.memoryId, { validUntil: "2020-01-01" });
        });

        await run(
            async (ctx) =>
                await ctx.runMutation(
                    applyReflectionOps as never,
                    {
                        ops: [
                            { byMemoryId: expired.memoryId, kind: "supersede", memoryId: expired.memoryId },
                            { byMemoryId: kept.memoryId, kind: "supersede", memoryId: absorbed.memoryId },
                            { byMemoryId: lapsed.memoryId, expiredOn: "2026-11-28", kind: "supersede", memoryId: lapsed.memoryId },
                            { byMemoryId: kept.memoryId, kind: "supersede", memoryId: merged.memoryId, merge: true },
                            { byMemoryId: kept.memoryId, duplicate: true, kind: "supersede", memoryId: restated.memoryId },
                            {
                                confidence: 80,
                                importance: 50,
                                kind: "promote",
                                memory: "runs regularly",
                                sourceIds: [sourceA.memoryId, sourceB.memoryId],
                                type: "activity",
                            },
                        ],
                        userId: OWNER,
                    } as never,
                ),
        );

        for (const retired of [expired, absorbed, sourceA, sourceB]) {
            expect(await supersededByOf(retired.memoryId)).toBeDefined();
            expect(await vectorExists(retired.embeddingId)).toBe(false);
        }

        const rows = await Promise.all([expired, absorbed, lapsed, merged, restated, sourceA].map(async ({ memoryId }) => await rowOf(memoryId)));

        expect(rows.map((row) => row?.retiredReason)).toStrictEqual(["decayed", "contradicted", "expired", "merged", "duplicate", "merged"]);

        expect(await vectorExists(kept.embeddingId)).toBe(true);
    });

    it("keeps the row retired when the vector delete fails, and retries the delete", async () => {
        const old = await seed("likes tea");

        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("vector index unavailable"));

        const next = await supersede(old.memoryId, "likes green tea");

        expect(await supersededByOf(old.memoryId)).toBe(next);
        expect(await vectorExists(old.embeddingId)).toBe(true);
        expect(retryJobs()).toHaveLength(1);
        expect(retryJobs()[0]?.args).toMatchObject({ embeddingId: old.embeddingId, memoryId: old.memoryId, userId: OWNER });
    });

    it("gives no vector to a row that was retired while its re-embed ran", async () => {
        const old = await seed("likes tea");

        await supersede(old.memoryId, "likes green tea");

        const late = await run(
            async (ctx) =>
                await ctx.db.insert("embeddings_768", {
                    model: "m",
                    table: "memories",
                    userId: OWNER,
                    vector: Array.from({ length: 768 }, (_, index) => index / 768),
                }),
        );

        await run(
            async (ctx) =>
                await ctx.runMutation(
                    linkMemoryEmbeddings as never,
                    { links: [{ embeddingId: late, memoryId: old.memoryId, text: "likes tea" }], userId: OWNER } as never,
                ),
        );

        expect(await embeddingOf(old.memoryId)).toBeUndefined();
        expect(await vectorExists(late)).toBe(false);
    });
});

describe("deleting a memory", () => {
    it("removes the older versions it superseded, with their vectors", async () => {
        const first = await seed("likes tea");
        const second = await supersede(first.memoryId, "likes green tea");
        const third = await supersede(second, "likes jasmine tea");
        const unrelated = await seed("owns a bike");
        const otherUser = await seed("likes tea", OTHER);

        await asOwner().mutation(deleteMemory as never, { memoryId: third } as never);

        expect(await rowOf(first.memoryId)).toBeNull();
        expect(await rowOf(second)).toBeNull();
        expect(await rowOf(third)).toBeNull();
        expect(await vectorExists(first.embeddingId)).toBe(false);
        expect(await rowOf(unrelated.memoryId)).not.toBeNull();
        expect(await vectorExists(unrelated.embeddingId)).toBe(true);
        expect(await rowOf(otherUser.memoryId)).not.toBeNull();
    });

    it("follows a merge by reflection, where the older rows were never linked forward", async () => {
        const survivor = await seed("lives in Porto");
        const absorbed = await seed("lives in porto city");

        await run(
            async (ctx) =>
                await ctx.runMutation(
                    applyReflectionOps as never,
                    { ops: [{ byMemoryId: survivor.memoryId, kind: "supersede", memoryId: absorbed.memoryId, merge: true }], userId: OWNER } as never,
                ),
        );
        await asOwner().mutation(deleteMemory as never, { memoryId: survivor.memoryId } as never);

        expect(await rowOf(absorbed.memoryId)).toBeNull();
    });

    it("leaves a row that retired itself alone and still deletes the one asked for", async () => {
        const row = await seed("in Lisbon until 2026-09-20");

        await run(
            async (ctx) =>
                await ctx.runMutation(
                    applyReflectionOps as never,
                    { ops: [{ byMemoryId: row.memoryId, kind: "supersede", memoryId: row.memoryId }], userId: OWNER } as never,
                ),
        );
        await asOwner().mutation(deleteMemory as never, { memoryId: row.memoryId } as never);

        expect(await rowOf(row.memoryId)).toBeNull();
    });

    it("removes the memory and its older versions from the digests, keeping a digest that has other entries", async () => {
        const first = await seed("likes tea");
        const second = await supersede(first.memoryId, "likes green tea");
        const other = await seed("owns a bike");
        const digest = (learned: { memory: string; memoryId: string; type: string }[], localDay: string) =>
            run(
                async (ctx) =>
                    await ctx.db.insert("memoryDigests", {
                        createdAt: Date.now(),
                        learned,
                        localDay,
                        stats: { contradictionsResolved: 0, decayed: 0, merged: 0, newMemories: 0, promoted: 0, retired: 0 },
                        summary: "s",
                        userId: OWNER,
                    }),
            );
        const mixed = await digest(
            [
                { memory: "likes green tea", memoryId: second, type: "preference" },
                { memory: "likes tea", memoryId: first.memoryId, type: "preference" },
                { memory: "owns a bike", memoryId: other.memoryId, type: "preference" },
            ],
            "2026-09-24",
        );
        const onlyDeleted = await digest([{ memory: "likes green tea", memoryId: second, type: "preference" }], "2026-09-25");
        const statsOnly = await digest([], "2026-09-26");

        await asOwner().mutation(deleteMemory as never, { memoryId: second } as never);

        const left = await run(async (ctx) => await ctx.db.get("memoryDigests", mixed));

        expect((left?.learned as { memoryId: string }[] | undefined)?.map((entry) => entry.memoryId)).toEqual([other.memoryId]);
        expect(await run(async (ctx) => await ctx.db.get("memoryDigests", onlyDeleted))).toBeNull();
        expect(await run(async (ctx) => await ctx.db.get("memoryDigests", statsOnly))).not.toBeNull();
    });

    it("continues a long chain through its record and job, and the sweep arms another if that job is lost, until every older version is gone", async () => {
        const origin = await seed("version 0");
        let newest = origin.memoryId;
        const first = newest;

        for (let index = 1; index <= 105; index += 1) {
            newest = await supersede(newest, `version ${index}`);
        }

        await asOwner().mutation(deleteMemory as never, { memoryId: newest } as never);

        // A job is armed for the rest of the walk, and the record is all that is left of it: the root is already deleted, so
        // a second delete cannot restart the walk.
        expect(continuationJobs()).toHaveLength(1);
        expect(await cleanups()).toHaveLength(1);
        // The oldest rows are still there until the follow-up runs.
        expect(await rowOf(first)).not.toBeNull();

        // That job is lost: once the record is due, the sweep arms another, and that one completes the cleanup.
        await ageCleanups();
        await sweep();
        expect(continuationJobs()).toHaveLength(2);

        await runCleanup(continuationJobs()[1]?.args);

        expect(await rowOf(first)).toBeNull();
        expect(await memoryCount()).toBe(0);
        expect(await cleanups()).toHaveLength(0);

        // The original job turns up late, finds the record gone and does nothing.
        await runCleanup(continuationJobs()[0]?.args);
        expect(await memoryCount()).toBe(0);
        expect(await cleanups()).toHaveLength(0);
    });

    it("keeps a long chain's leftovers out of the retired list and out of a bring-back until the follow-up erases them", async () => {
        const origin = await seed("version 0");
        let newest = origin.memoryId;

        // 106 versions, each revised into the next: more than one delete write (100) reaches.
        for (let index = 1; index <= 105; index += 1) {
            newest = await supersede(newest, `version ${index}`);
        }

        await asOwner().mutation(deleteMemory as never, { memoryId: newest } as never);

        // The oldest versions are still there, each pointing at a newer one, and the chain ends at a deleted memory.
        expect(await rowOf(origin.memoryId)).not.toBeNull();

        const { page } = (await asOwner().query(listRetiredMemories as never, { paginationOpts: { cursor: null, numItems: 50 } } as never)) as {
            page: unknown[];
        };

        expect(page).toHaveLength(0);
        await expect(asOwner().mutation(bringBackMemory as never, { memoryId: origin.memoryId } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });

        // Refused without a write: the link the follow-up finds it by is still there, so the follow-up erases every version.
        await runCleanup(continuationJobs()[0]?.args);

        expect(await memoryCount()).toBe(0);
    });

    it("keeps the summary of a digest saved after the delete while a long chain goes on", async () => {
        const START = 1_800_000_000_000;

        vi.useFakeTimers({ now: START, toFake: ["Date"] });

        const origin = await seed("version 0");
        let newest = origin.memoryId;

        for (let index = 1; index <= 105; index += 1) {
            newest = await supersede(newest, `version ${index}`);
        }

        await asOwner().mutation(deleteMemory as never, { memoryId: newest } as never);

        // A digest the reflection saves after the delete, before the rest of the chain is erased.
        const fresh = await insertDigest([], "Learned that you like jasmine tea.", START + 1000, []);

        vi.setSystemTime(START + 60_000);
        await runCleanup(continuationJobs()[0]?.args);

        // The chain is done, and the digest, written after the delete began, kept its summary.
        expect(await memoryCount()).toBe(0);
        expect(await cleanups()).toHaveLength(0);

        const digest = await run(async (ctx) => await ctx.db.get("memoryDigests", fresh));

        expect(digest?.summary).toBe("Learned that you like jasmine tea.");
    });

    it("takes a row a later step deletes out of a digest saved mid-chain, and keeps the summary of one that never listed it", async () => {
        const START = 1_800_000_000_000;

        vi.useFakeTimers({ now: START, toFake: ["Date"] });

        const origin = await seed("version 0");
        const versions = [origin.memoryId];

        for (let index = 1; index <= 105; index += 1) {
            versions.push(await supersede(versions.at(-1)!, `version ${index}`));
        }

        const { memoryId: unrelated } = await seed("likes hiking");

        await asOwner().mutation(deleteMemory as never, { memoryId: versions.at(-1) } as never);

        // The first write reached 100 older versions; versions 0 to 4 wait for the next step. Reflection saves a digest from
        // one of them meanwhile, and another that lists only an unrelated memory.
        expect(await rowOf(versions[2]!)).not.toBeNull();

        const quoting = await insertDigest(
            [
                { memory: "version 2", memoryId: versions[2]!, type: "preference" },
                { memory: "likes hiking", memoryId: unrelated, type: "preference" },
            ],
            "Learned version 2.",
            START + 1000,
            [versions[2]!, unrelated],
        );
        const other = await insertDigest([{ memory: "likes hiking", memoryId: unrelated, type: "preference" }], "Learned that you like hiking.", START + 2000, [
            unrelated,
        ]);

        vi.setSystemTime(START + 60_000);
        await runCleanup(continuationJobs()[0]?.args);

        expect(await memoryCount()).toBe(1);

        const quoted = await run(async (ctx) => await ctx.db.get("memoryDigests", quoting));
        const kept = await run(async (ctx) => await ctx.db.get("memoryDigests", other));

        expect(quoted?.learned).toStrictEqual([{ memory: "likes hiking", memoryId: unrelated, type: "preference" }]);
        expect(quoted?.summary).not.toBe("Learned version 2.");
        expect(kept?.summary).toBe("Learned that you like hiking.");
    });

    /**
     * Deletes the newest of 106 versions, so versions 0 to 4 wait for the next step, saves the digests `digests` writes
     * meanwhile, and runs that step. A digest saved after the delete began is pruned only by the follow-up's own pass.
     */
    const deleteWithDigestsMidChain = async (
        digests: (versions: Id<"memories">[], hiking: { memory: string; memoryId: string; type: string }[]) => Promise<Id<"memoryDigests">[]>,
    ) => {
        const START = 1_800_000_000_000;

        vi.useFakeTimers({ now: START, toFake: ["Date"] });

        const origin = await seed("version 0");
        const versions = [origin.memoryId];

        for (let index = 1; index <= 105; index += 1) {
            versions.push(await supersede(versions.at(-1)!, `version ${index}`));
        }

        const { memoryId: unrelated } = await seed("likes hiking");
        const hiking = [{ memory: "likes hiking", memoryId: unrelated, type: "preference" }];

        await asOwner().mutation(deleteMemory as never, { memoryId: versions.at(-1) } as never);

        const ids = await digests(versions, hiking);

        vi.setSystemTime(START + 60_000);
        await runCleanup(continuationJobs()[0]?.args);

        return { hiking, rows: await Promise.all(ids.map(async (id) => await run(async (ctx) => await ctx.db.get("memoryDigests", id)))) };
    };

    it("drops the summary of a digest saved mid-chain that was written from a row a later step deletes, without listing it", async () => {
        const { hiking, rows } = await deleteWithDigestsMidChain(async (versions, entries) => [
            // A merge put version 2 in this summary without listing it.
            await insertDigest(entries, "Merged version 2 into your hiking notes.", 1_800_000_001_000, [versions[2]!, entries[0]!.memoryId]),
        ]);

        expect(rows[0]?.learned).toStrictEqual(hiking);
        expect(rows[0]?.summary).toBe("");
    });

    it("drops the summary of a digest saved mid-chain without its sources, though it lists none of the deleted rows", async () => {
        const { hiking, rows } = await deleteWithDigestsMidChain(async (_versions, entries) => [
            await insertDigest(entries, "Learned that you like hiking.", 1_800_000_001_000),
        ]);

        // No sources to go by: it fails closed.
        expect(rows[0]?.learned).toStrictEqual(hiking);
        expect(rows[0]?.summary).toBe("");
    });
});

describe("clearing all memories", () => {
    /** `count` retired rows (each retired by itself, as a decay leaves it) and three active ones with a vector each. */
    const seedHistory = async (count: number) => {
        const withVectors = [await seed("likes tea"), await seed("lives in Berlin"), await seed("works nights")];

        await run(async (ctx) => {
            for (let index = 0; index < count; index += 1) {
                const id = await ctx.db.insert("memories", {
                    memory: `faded ${String(index)}`,
                    retiredAt: 1000 + index,
                    retiredReason: "decayed",
                    type: "activity",
                    userId: OWNER,
                });

                await ctx.db.patch("memories", id, { supersededBy: id });
            }
        });
        await insertDigest([], "a digest", 1000);

        return withVectors;
    };

    it("removes 1,200 retired memories and the active ones in one call, vectors and digests too", async () => {
        const withVectors = await seedHistory(1200);

        const result = await asOwner().action(clearAllUserMemories as never, {} as never);
        const digests = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        expect(result).toStrictEqual({ deleted: 1203, done: true, left: 0 });
        expect(await memoryCount()).toBe(0);
        expect(digests).toHaveLength(0);
        // Nothing is left behind for later: no record, nothing hidden.
        expect(await cleanupCount()).toBe(0);

        for (const { embeddingId } of withVectors) {
            expect(await vectorExists(embeddingId)).toBe(false);
        }
    });

    it("keeps a memory learned after the clear began", async () => {
        vi.useFakeTimers({ now: Date.UTC(2026, 10, 28, 12), toFake: ["Date"] });

        await seedHistory(600);

        let learned: Id<"memories"> | undefined;
        let writes = 0;

        const result = await harness.action(
            async (ctx) =>
                await clearAllMemoriesOf(
                    {
                        runMutation: async (reference: never, args: never) => {
                            const batch = await ctx.runMutation(reference, args);

                            writes += 1;

                            // Learned between the first write and the next, a second after the clear began.
                            if (writes === 1) {
                                vi.setSystemTime(Date.UTC(2026, 10, 28, 12, 0, 1));
                                const seeded = await seed("learned meanwhile");

                                learned = seeded.memoryId;
                            }

                            return batch;
                        },
                        runQuery: ctx.runQuery,
                    } as never,
                    OWNER,
                ),
        );

        expect(result).toMatchObject({ deleted: 603, done: true });
        expect(await memoryCount()).toBe(1);
        expect(await rowOf(learned as Id<"memories">)).toMatchObject({ memory: "learned meanwhile" });
    });

    it("still deletes a memory whose type changed behind the walk, and says done only once none is left", async () => {
        await seedHistory(1200);

        // An active memory, read in the walk's last type, edited after the first write into the type the walk has passed.
        const [moved] = await run(
            async (ctx) =>
                await ctx.db
                    .query("memories")
                    .withIndex("by_userId_type", (q) => q.eq("userId", OWNER).eq("type", "preference"))
                    .take(1),
        );
        let writes = 0;

        const result = await harness.action(
            async (ctx) =>
                await clearAllMemoriesOf(
                    {
                        runMutation: async (reference: never, args: never) => {
                            const batch = await ctx.runMutation(reference, args);

                            writes += 1;

                            if (writes === 1) {
                                await run(async (inner) => await inner.db.patch("memories", moved?._id as Id<"memories">, { type: "activity" }));
                            }

                            return batch;
                        },
                        runQuery: ctx.runQuery,
                    } as never,
                    OWNER,
                ),
        );

        expect(result).toStrictEqual({ deleted: 1203, done: true, left: 0 });
        expect(await rowOf(moved?._id as Id<"memories">)).toBeNull();
        expect(await memoryCount()).toBe(0);
    });

    it("deletes a digest written while the clear runs: it may still quote a deleted memory", async () => {
        await seedHistory(600);

        let writes = 0;

        const result = await harness.action(
            async (ctx) =>
                await clearAllMemoriesOf(
                    {
                        runMutation: async (reference: never, args: never) => {
                            const batch = await ctx.runMutation(reference, args);

                            writes += 1;

                            if (writes === 1) {
                                await insertDigest([], "written during the clear", Date.now() + 60_000);
                            }

                            return batch;
                        },
                        runQuery: ctx.runQuery,
                    } as never,
                    OWNER,
                ),
        );
        const digests = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        expect(result).toMatchObject({ done: true });
        expect(digests).toHaveLength(0);
    });

    it("counts the digests a stopped clear left, so Clear all stays offered with no memory left, and a second call finishes", async () => {
        await seed("likes tea");

        for (let index = 0; index < 600; index += 1) {
            await insertDigest([], `digest ${String(index)}`, 1000 + index);
        }

        let writes = 0;
        const result = await harness.action(
            async (ctx) =>
                await clearAllMemoriesOf(
                    {
                        runMutation: async (reference: never, args: never) => {
                            writes += 1;

                            if (writes === 2) {
                                throw new Error("write refused");
                            }

                            return await ctx.runMutation(reference, args);
                        },
                        runQuery: ctx.runQuery,
                    } as never,
                    OWNER,
                ),
        );

        // The memory went with the first write; 100 digests are left, and they count.
        expect(result).toStrictEqual({ deleted: 1, done: false, left: 100 });

        const stats = (await asOwner().query(getMemoryStats as never, {} as never)) as { hasDigests: boolean; retired: number; total: number };

        expect(stats).toMatchObject({ hasDigests: true, retired: 0, total: 0 });
        expect(await asOwner().action(clearAllUserMemories as never, {} as never)).toMatchObject({ done: true });

        const digests = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        expect(digests).toHaveLength(0);
    });

    it("leaves what a failed write did not reach listed, with Clear all still offered, and a second call finishes", async () => {
        await seedHistory(1200);

        let writes = 0;
        const result = await harness.action(
            async (ctx) =>
                await clearAllMemoriesOf(
                    {
                        runMutation: async (reference: never, args: never) => {
                            writes += 1;

                            if (writes === 2) {
                                throw new Error("write refused");
                            }

                            return await ctx.runMutation(reference, args);
                        },
                        runQuery: ctx.runQuery,
                    } as never,
                    OWNER,
                ),
        );

        expect(result).toStrictEqual({ deleted: 500, done: false, left: 703 });
        expect(memoryLogger.warn).toHaveBeenCalledWith(expect.stringContaining("clear all"), expect.any(Error));

        // Nothing is hidden meanwhile: the rest is listed, and the stats still offer Clear all for it.
        const stats = (await asOwner().query(getMemoryStats as never, {} as never)) as { capped: boolean; retired: number; total: number };
        const retiredPage = (await asOwner().query(listRetiredMemories as never, { paginationOpts: { cursor: null, numItems: 50 } } as never)) as {
            page: unknown[];
        };

        expect(stats.total + stats.retired).toBe(703);
        expect(stats.capped).toBe(false);
        expect(retiredPage.page.length).toBeGreaterThan(0);

        expect(await asOwner().action(clearAllUserMemories as never, {} as never)).toMatchObject({ deleted: 703, done: true });
        expect(await memoryCount()).toBe(0);
    });

    it("says the count is capped when the stats read stops at 2,000 rows", async () => {
        await seedHistory(2100);

        const stats = (await asOwner().query(getMemoryStats as never, {} as never)) as {
            capped: boolean;
            retired: number;
            retiredCapped: boolean;
            total: number;
        };

        expect(stats.capped).toBe(true);
        expect(stats.retiredCapped).toBe(true);
        expect(stats.total + stats.retired).toBe(2000);
    });
});

const STATS = { contradictionsResolved: 0, decayed: 0, merged: 0, newMemories: 0, promoted: 0, retired: 0 };

/** A stored digest; `sourceIds` absent is one saved before its sources were stored. */
const insertDigest = async (learned: { memory: string; memoryId: string; type: string }[], summary: string, createdAt: number, sourceIds?: string[]) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("memoryDigests", {
                createdAt,
                learned,
                localDay: "2026-09-24",
                stats: STATS,
                summary,
                userId: OWNER,
                ...(sourceIds !== undefined && { sourceIds }),
            }),
    );

const cleanups = async () => await run(async (ctx) => await ctx.db.query("memoryCleanups").collect());
const cleanupCount = async () => {
    const rows = await cleanups();

    return rows.length;
};

/** Makes every pending cleanup due, as a lost job leaves it. */
const ageCleanups = async () =>
    await run(async (ctx) => {
        const rows = await ctx.db.query("memoryCleanups").collect();

        for (const row of rows) {
            await ctx.db.patch("memoryCleanups", row._id as Id<"memoryCleanups">, { dueAt: 0 });
        }
    });

/** The job's own run: an internal action is reached through `ctx.runAction`. */
const runCleanup = async (args: unknown) => await harness.action(async (ctx: any) => await ctx.runAction(runMemoryCleanup, args));
const cleanupJobs = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("runMemoryCleanup") === true);
const memoryCount = async () => {
    const rows = await run(async (ctx) => await ctx.db.query("memories").collect());

    return rows.length;
};
const cleanupOf = async (id: Id<"memoryCleanups">) => await run(async (ctx) => await ctx.db.get("memoryCleanups", id));
const frontierOf = async (id: Id<"memoryCleanups">) => {
    const row = await cleanupOf(id);

    return row?.frontier;
};
const GAVE_UP = /Gave up .*attempts/;
const GIVE_UP_LOG = /Giving up|Gave up/;

/** A walk with `count` older versions behind a root that is already deleted, as a long delete leaves it. */
const seedChain = async (count: number): Promise<{ cleanupId: Id<"memoryCleanups">; older: Id<"memories">[] }> =>
    await run(async (ctx) => {
        const root = await ctx.db.insert("memories", { memory: "root", type: "preference", userId: OWNER });
        const older: Id<"memories">[] = [];

        for (let index = 0; index < count; index += 1) {
            older.push(await ctx.db.insert("memories", { memory: `older ${index}`, supersededBy: root, type: "preference", userId: OWNER }));
        }

        await ctx.db.delete("memories", root);

        return { cleanupId: await ctx.db.insert("memoryCleanups", { dueAt: 0, frontier: [root], kind: "chain", userId: OWNER }), older };
    });

const sweep = async () => await run(async (ctx) => await ctx.runMutation(sweepMemoryCleanups as never, {} as never));

describe("a digest summary after a delete", () => {
    it("keeps the summary of a digest whose sources do not include the deleted memory", async () => {
        const gone = await seed("likes tea");
        const other = await seed("owns a bike");
        const bike = [{ memory: "owns a bike", memoryId: other.memoryId, type: "preference" }];
        const unrelated = await insertDigest(bike, "You own a bike.", 1, [other.memoryId]);
        const quoting = await insertDigest(bike, "Merged your tea notes.", 2, [other.memoryId, gone.memoryId]);

        await asOwner().mutation(deleteMemory as never, { memoryId: gone.memoryId } as never);

        const [unrelatedRow, quotingRow] = await Promise.all([
            run(async (ctx) => await ctx.db.get("memoryDigests", unrelated)),
            run(async (ctx) => await ctx.db.get("memoryDigests", quoting)),
        ]);

        expect(unrelatedRow?.summary).toBe("You own a bike.");
        // Listed nowhere, but written from it.
        expect(quotingRow?.summary).toBe("");
        expect(quotingRow?.learned).toStrictEqual(bike);
    });

    it("drops the summary of every digest saved without its sources, whatever it lists and whenever it was written", async () => {
        const unrelated = await insertDigest([], "Learned that you drink coffee.", 1);
        const first = await seed("likes tea");
        const second = await supersede(first.memoryId, "likes green tea");
        const other = await seed("owns a bike");
        // Lists the memory, though written before the row's creation time (a guest merge re-creates rows).
        const early = await insertDigest(
            [
                { memory: "likes green tea", memoryId: second, type: "preference" },
                { memory: "owns a bike", memoryId: other.memoryId, type: "preference" },
            ],
            "You now like green tea and own a bike.",
            1,
        );
        // Names no entry of the deleted memory: a merge or a promotion can still put its wording in the summary.
        const unlisted = await insertDigest(
            [{ memory: "owns a bike", memoryId: other.memoryId, type: "preference" }],
            "Merged your tea notes.",
            Date.now() - 1000,
        );

        await asOwner().mutation(deleteMemory as never, { memoryId: second } as never);

        const digestOf = async (id: Id<"memoryDigests">) => await run(async (ctx) => await ctx.db.get("memoryDigests", id));
        const [earlyRow, unlistedRow, unrelatedRow] = await Promise.all([digestOf(early), digestOf(unlisted), digestOf(unrelated)]);

        expect(earlyRow?.summary).toBe("");
        expect(unlistedRow?.summary).toBe("");
        expect(unrelatedRow?.summary).toBe("");
        // The entry that stayed is still listed.
        expect((earlyRow?.learned as { memoryId: string }[]).map((entry) => entry.memoryId)).toEqual([other.memoryId]);
    });
});

describe("a user with more digests than one write cleans", () => {
    it("takes the memory out of every digest, the rest through a cleanup record", async () => {
        const gone = await seed("likes tea");
        const other = await seed("owns a bike");

        // A guest merge can bring in a whole history: far past one page, with the memory in a late digest.
        const late = await run(async (ctx) => {
            let lateId: Id<"memoryDigests"> | undefined;

            for (let index = 0; index < 130; index += 1) {
                const learned = [{ memory: "owns a bike", memoryId: other.memoryId, type: "preference" }];

                if (index === 125) {
                    learned.push({ memory: "likes tea", memoryId: gone.memoryId, type: "preference" });
                }

                const id = await ctx.db.insert("memoryDigests", {
                    createdAt: 1000 + index,
                    learned,
                    localDay: "2026-09-24",
                    stats: STATS,
                    summary: "You like tea and own a bike.",
                    userId: OWNER,
                });

                if (index === 125) {
                    lateId = id;
                }
            }

            return lateId as Id<"memoryDigests">;
        });

        await asOwner().mutation(deleteMemory as never, { memoryId: gone.memoryId } as never);

        // The first write took one page; the rest waits in a record, with a job armed for it.
        expect(await cleanups()).toMatchObject([{ kind: "digests", userId: OWNER }]);
        expect(cleanupJobs()).toHaveLength(1);
        const lateDigest = await run(async (ctx) => await ctx.db.get("memoryDigests", late));

        expect(lateDigest?.learned).toHaveLength(2);

        await runCleanup(cleanupJobs()[0]?.args);

        const digests = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        expect(digests).toHaveLength(130);
        expect(digests.every((digest) => digest.summary === "")).toBe(true);
        expect(digests.some((digest) => (digest.learned as { memoryId: string }[]).some((entry) => entry.memoryId === gone.memoryId))).toBe(false);
        expect(await cleanups()).toHaveLength(0);
    });
});

describe("digests that share a createdAt", () => {
    it("are all cleaned, however many, and the cleanup ends", async () => {
        const gone = await seed("likes tea");

        await run(async (ctx) => {
            for (let index = 0; index < 250; index += 1) {
                await ctx.db.insert("memoryDigests", {
                    createdAt: 7000,
                    learned: [
                        { memory: "likes tea", memoryId: gone.memoryId, type: "preference" },
                        { memory: `other ${index}`, memoryId: `other-${index}`, type: "preference" },
                    ],
                    localDay: "2026-09-24",
                    stats: STATS,
                    summary: "You like tea.",
                    userId: OWNER,
                });
            }
        });

        await asOwner().mutation(deleteMemory as never, { memoryId: gone.memoryId } as never);

        // 100 per write: the cleanup goes on until it has read them all, and then it is gone.
        for (let round = 0; round < 5 && (await cleanupCount()) > 0; round += 1) {
            await runCleanup(cleanupJobs().at(-1)?.args);
        }

        const digests = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        expect(await cleanups()).toHaveLength(0);
        expect(digests).toHaveLength(250);
        expect(digests.every((digest) => digest.summary === "")).toBe(true);
        expect(digests.some((digest) => (digest.learned as { memoryId: string }[]).some((entry) => entry.memoryId === gone.memoryId))).toBe(false);
    });
});

describe("saving a digest while a memory is deleted", () => {
    it("keeps only entries whose memory still exists and is active, and drops the summary when it lost one", async () => {
        const kept = await seed("owns a bike");
        const gone = await seed("likes tea");
        const retired = await seed("likes coffee");
        const next = await seed("likes espresso");

        await run(async (ctx) => await supersedeMemory(ctx as never, retired.memoryId, next.memoryId, Date.now(), "revised"));
        await asOwner().mutation(deleteMemory as never, { memoryId: gone.memoryId } as never);

        await run(
            async (ctx) =>
                await ctx.runMutation(
                    saveMemoryDigest as never,
                    {
                        learned: [
                            { memory: "owns a bike", memoryId: kept.memoryId, type: "preference" },
                            { memory: "likes tea", memoryId: gone.memoryId, type: "preference" },
                            { memory: "likes coffee", memoryId: retired.memoryId, type: "preference" },
                        ],
                        localDay: "2026-09-24",
                        stats: STATS,
                        summary: "You like tea and coffee and own a bike.",
                        userId: OWNER,
                    } as never,
                ),
        );

        const [digest] = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        expect((digest?.learned as { memoryId: string }[]).map((entry) => entry.memoryId)).toEqual([kept.memoryId]);
        expect(digest?.summary).toBe("");
        expect(JSON.stringify(digest)).not.toContain("likes tea");
    });

    it("drops the summary when a source the prompt was built from is gone, though no listed entry is", async () => {
        const kept = await seed("owns a bike");
        const absorbed = await seed("lives in porto city");

        await asOwner().mutation(deleteMemory as never, { memoryId: absorbed.memoryId } as never);
        await run(
            async (ctx) =>
                await ctx.runMutation(
                    saveMemoryDigest as never,
                    {
                        learned: [{ memory: "owns a bike", memoryId: kept.memoryId, type: "preference" }],
                        localDay: "2026-09-24",
                        sourceIds: [kept.memoryId, absorbed.memoryId],
                        stats: STATS,
                        summary: "Merged your Porto notes.",
                        userId: OWNER,
                    } as never,
                ),
        );

        const [digest] = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        expect(digest?.summary).toBe("");
        expect((digest?.learned as { memoryId: string }[]).map((entry) => entry.memoryId)).toEqual([kept.memoryId]);
    });

    it("keeps the summary when every entry is still active", async () => {
        const kept = await seed("owns a bike");

        await run(
            async (ctx) =>
                await ctx.runMutation(
                    saveMemoryDigest as never,
                    {
                        learned: [{ memory: "owns a bike", memoryId: kept.memoryId, type: "preference" }],
                        localDay: "2026-09-24",
                        sourceIds: [kept.memoryId],
                        stats: STATS,
                        summary: "You own a bike.",
                        userId: OWNER,
                    } as never,
                ),
        );

        const [digest] = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        expect(digest?.summary).toBe("You own a bike.");
    });

    it("stores the sources the summary was written from, and none past the check's cap", async () => {
        const kept = await seed("owns a bike");
        const save = async (sourceIds: string[], localDay: string) =>
            await run(
                async (ctx) =>
                    await ctx.runMutation(
                        saveMemoryDigest as never,
                        {
                            learned: [{ memory: "owns a bike", memoryId: kept.memoryId, type: "preference" }],
                            localDay,
                            sourceIds,
                            stats: STATS,
                            summary: "You own a bike.",
                            userId: OWNER,
                        } as never,
                    ),
            );

        await save([kept.memoryId], "2026-09-24");
        // Past the cap the save checks only a part: a stored list would miss the rest, so none is stored.
        await save([kept.memoryId, ...Array.from({ length: 200 }, (_, index) => `source-${String(index)}`)], "2026-09-25");

        const digests = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());
        const byDay = new Map(digests.map((digest) => [digest.localDay, digest]));

        expect(byDay.get("2026-09-24")?.sourceIds).toStrictEqual([kept.memoryId]);
        expect(byDay.get("2026-09-25")).toBeDefined();
        expect(byDay.get("2026-09-25")?.sourceIds).toBeUndefined();
    });
});

describe("a vector delete that cannot be retried", () => {
    it("keeps a durable record and its own job when the retry cannot be scheduled, and the job deletes the vector", async () => {
        const old = await seed("likes tea");
        const next = await seed("likes green tea");

        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("vector index unavailable"));

        await run(async (ctx) => {
            const lost = Object.create(ctx, {
                scheduler: {
                    value: {
                        runAfter: async () => {
                            throw new Error("scheduler unavailable");
                        },
                    },
                },
            });

            await supersedeMemory(lost, old.memoryId, next.memoryId, Date.now(), "revised");
        });

        expect(await supersededByOf(old.memoryId)).toBe(next.memoryId);
        expect(await vectorExists(old.embeddingId)).toBe(true);

        const pending = await cleanups();

        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({ embeddingId: old.embeddingId, kind: "vector", userId: OWNER });

        // Not due yet: the sweep leaves it. Due and without a job (the scheduler was down): the sweep arms one.
        await sweep();
        expect(cleanupJobs()).toHaveLength(0);

        await ageCleanups();
        await sweep();
        expect(cleanupJobs()).toHaveLength(1);

        await runCleanup(cleanupJobs()[0]?.args);

        expect(await vectorExists(old.embeddingId)).toBe(false);
        expect(await cleanups()).toHaveLength(0);
    });

    it("keeps the record after the last scheduled attempt gives up", async () => {
        const old = await seed("likes tea");

        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("still down"));
        await run(
            async (ctx) => await ctx.runMutation(retryMemoryVectorDelete, { attempt: 5, embeddingId: old.embeddingId, memoryId: old.memoryId, userId: OWNER }),
        );

        expect(await vectorExists(old.embeddingId)).toBe(true);
        expect(await cleanups()).toHaveLength(1);
    });
});

describe("an older version walk past a row that points at itself", () => {
    it("erases every older version, not all but the one the self-pointing row's slot hid", async () => {
        const root = await run(async (ctx) => {
            const id = await ctx.db.insert("memories", { memory: "retired by itself", type: "preference", userId: OWNER });

            await ctx.db.patch("memories", id, { supersededBy: id });

            for (let index = 0; index < 101; index += 1) {
                await ctx.db.insert("memories", { memory: `older ${index}`, supersededBy: id, type: "preference", userId: OWNER });
            }

            return id;
        });
        const cleanupId = await run(async (ctx) => await ctx.db.insert("memoryCleanups", { dueAt: 0, frontier: [root], kind: "chain", userId: OWNER }));

        for (let round = 0; round < 3 && (await cleanupOf(cleanupId)) !== null; round += 1) {
            await run(async (ctx) => await ctx.runMutation(stepMemoryCleanup, { cleanupId }));
        }

        // Only the self-pointing row is left: it is no one's older version.
        expect(await memoryCount()).toBe(1);
        expect(await cleanupOf(cleanupId)).toBeNull();
    });
});

describe("a cleanup step that fails", () => {
    it("rolls back whole, so a retry still reaches every older version, and the failure moves the record back", async () => {
        const { cleanupId, older } = await seedChain(3);
        const chainOf = await frontierOf(cleanupId);

        // A vector delete fails and the log call after it throws: a write that deleted a row has to fail as a whole.
        const withVector = await seed("older with a vector");

        await run(async (ctx) => await ctx.db.patch("memories", withVector.memoryId, { supersededBy: (chainOf as Id<"memories">[])[0] }));
        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("vector index unavailable"));
        vi.mocked(memoryLogger.warn).mockImplementationOnce(() => {
            throw new Error("log sink down");
        });

        await runCleanup({ cleanupId });

        // Nothing the failed step did survived: every older row is there, the frontier is as it was.
        expect(await memoryCount()).toBe(older.length + 1);
        expect(await frontierOf(cleanupId)).toEqual(chainOf);
        // The failure is counted and the record is not due for a while.
        const failed = await run(async (ctx) => await ctx.db.get("memoryCleanups", cleanupId));

        expect(failed?.attempts).toBe(1);
        expect(failed?.dueAt).toBeGreaterThan(Date.now());
        expect(cleanupJobs()).toHaveLength(1);

        // The retry walks the same frontier to its end.
        await runCleanup({ cleanupId });

        expect(await memoryCount()).toBe(0);
        expect(await cleanups()).toHaveLength(0);
    });

    it("keeps the pass to one record and one 100-row budget per write", async () => {
        const first = await seedChain(130);
        const second = await seedChain(130);

        await sweep();

        // The sweep only arms: it deletes nothing, and each record has its own job.
        expect(await memoryCount()).toBe(260);
        expect(cleanupJobs()).toHaveLength(2);

        const step: any = await run(async (ctx) => await ctx.runMutation(stepMemoryCleanup, { cleanupId: first.cleanupId }));

        expect(step.again).toBe(true);
        expect(await memoryCount()).toBe(260 - 100);
        // The other record was not touched by that write.
        expect(await frontierOf(second.cleanupId)).toHaveLength(1);
    });

    it("moves a failing record behind the others, backs off from the first failure, and gives up at the last attempt, keeping the row", async () => {
        const NOW = 1_800_000_000_000;

        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });

        const stuck = await seedChain(1);

        for (let index = 0; index < 25; index += 1) {
            await run(
                async (ctx) => await ctx.db.insert("memoryCleanups", { attempts: 1, dueAt: NOW + 3_600_000, frontier: [], kind: "chain", userId: OWNER }),
            );
        }

        const healthy = await seedChain(1);

        const fail = async () => await run(async (ctx) => await ctx.runMutation(noteMemoryCleanupFailure, { cleanupId: stuck.cleanupId }));
        const first: any = await fail();

        // The first failure backs off by 30 minutes, to the millisecond.
        expect(first.retryInMs).toBe(30 * 60 * 1000);
        const backedOff = await cleanupOf(stuck.cleanupId);

        expect(backedOff?.dueAt).toBe(NOW + 30 * 60 * 1000);

        await sweep();

        // 26 records are not due; the two that are, are armed, the failing one behind them.
        expect(cleanupJobs().map((job) => (job.args as { cleanupId: string }).cleanupId)).toEqual([healthy.cleanupId]);

        // Attempts 2 to 11 still retry, the delay doubling up to a day.
        for (let attempt = 2; attempt <= 11; attempt += 1) {
            const outcome: any = await fail();

            expect(outcome.retryInMs).toBe(Math.min(15 * 60 * 1000 * 2 ** attempt, 24 * 60 * 60 * 1000));
        }

        // The 12th is the last: it gives up, keeps the row, and puts it out of reach.
        const last: any = await fail();
        const given = await cleanupOf(stuck.cleanupId);

        expect(last.retryInMs).toBeNull();
        expect(given?.attempts).toBe(12);
        expect(given?.dueAt).toBeGreaterThan(NOW * 1000);
        expect(memoryLogger.error).toHaveBeenCalledWith(expect.stringMatching(GAVE_UP));
        // Count-only: no row text in the log.
        expect(JSON.stringify(vi.mocked(memoryLogger.error).mock.calls)).not.toContain("older 0");
    });

    it("logs no give-up error for a vector step that fails below the cap, and exactly one when the cap is reached", async () => {
        const old = await seed("likes tea");
        const next = await seed("likes green tea");

        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("vector index unavailable"));
        await run(async (ctx) => await supersedeMemory(ctx as never, old.memoryId, next.memoryId, Date.now(), "revised"));

        const [record] = await cleanups();
        const cleanupId = record?._id as Id<"memoryCleanups">;
        const givenUp = () => vi.mocked(memoryLogger.error).mock.calls.filter(([message]) => GIVE_UP_LOG.test(String(message)));

        // A failed step well below the cap: counted, retried later, and no error logged.
        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("still down"));
        await runCleanup({ cleanupId });

        const afterOne = await cleanupOf(cleanupId);

        expect(afterOne?.attempts).toBe(1);
        expect(givenUp()).toHaveLength(0);

        // The step that uses the last attempt logs the one error, from the record's own failure path.
        await run(async (ctx) => await ctx.db.patch("memoryCleanups", cleanupId, { attempts: 11 }));
        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("still down"));
        await runCleanup({ cleanupId });

        expect(givenUp()).toHaveLength(1);
        expect(String(givenUp()[0]?.[0])).toMatch(GAVE_UP);
    });

    it("counts consecutive failures, so a long walk with a failure after every step is finished and never given up", async () => {
        // 3000 ids with no older versions: 15 steps of 200 lookups.
        const cleanupId = await run(async (ctx) => {
            const ids = Array.from({ length: 3000 }, () => crypto.randomUUID() as Id<"memories">);

            return await ctx.db.insert("memoryCleanups", { dueAt: 0, frontier: ids, kind: "chain", userId: OWNER });
        });
        let failures = 0;

        for (let round = 0; round < 40 && (await cleanupOf(cleanupId)) !== null; round += 1) {
            await run(async (ctx) => await ctx.runMutation(stepMemoryCleanup, { cleanupId }));

            if ((await cleanupOf(cleanupId)) === null) {
                break;
            }

            // A failure after the step that made progress: counted as one, not added to the ones before it.
            await run(async (ctx) => await ctx.runMutation(noteMemoryCleanupFailure, { cleanupId }));
            failures += 1;

            const counted = await cleanupOf(cleanupId);

            expect(counted?.attempts).toBe(1);
        }

        // More failures than the cap, none given up, and the walk is done.
        expect(failures).toBeGreaterThan(12);
        expect(await cleanupOf(cleanupId)).toBeNull();
        expect(memoryLogger.error).not.toHaveBeenCalledWith(expect.stringMatching(GAVE_UP));
    });

    it("stands down while the account is being erased", async () => {
        const { cleanupId, older } = await seedChain(3);

        await run(
            async (ctx) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "processing",
                    userEmail: "a@example.com",
                    userId: OWNER,
                }),
        );

        const step: any = await run(async (ctx) => await ctx.runMutation(stepMemoryCleanup, { cleanupId }));

        // Terminal, and nothing walked: the erasure removes the record and what it names.
        expect(step).toMatchObject({ again: false, failed: false });
        expect(await memoryCount()).toBe(older.length);
        expect(await cleanupOf(cleanupId)).not.toBeNull();
    });

    it("does nothing for a record that has used its attempts", async () => {
        const { cleanupId, older } = await seedChain(3);

        await run(async (ctx) => await ctx.db.patch("memoryCleanups", cleanupId, { attempts: 12 }));

        const step: any = await run(async (ctx) => await ctx.runMutation(stepMemoryCleanup, { cleanupId }));

        // Terminal: nothing walked, nothing failed, and the record is as it was, whatever its `dueAt`.
        expect(step).toMatchObject({ again: false, failed: false });
        expect(await memoryCount()).toBe(older.length);
        expect(await frontierOf(cleanupId)).toHaveLength(1);
    });

    it("counts the lookups of a walk apart from the rows it deletes, and keeps the ids it did not reach", async () => {
        // 250 ids with no older versions: each costs a read, and none a delete.
        const cleanupId = await run(async (ctx) => {
            const ids: Id<"memories">[] = [];

            for (let index = 0; index < 250; index += 1) {
                const id = await ctx.db.insert("memories", { memory: `gone ${index}`, type: "preference", userId: OWNER });

                await ctx.db.delete("memories", id);
                ids.push(id);
            }

            return await ctx.db.insert("memoryCleanups", { dueAt: 0, frontier: ids, kind: "chain", userId: OWNER });
        });

        const first: any = await run(async (ctx) => await ctx.runMutation(stepMemoryCleanup, { cleanupId }));

        expect(first.again).toBe(true);
        expect(await frontierOf(cleanupId)).toHaveLength(50);

        const second: any = await run(async (ctx) => await ctx.runMutation(stepMemoryCleanup, { cleanupId }));

        expect(second.again).toBe(false);
        expect(await cleanupOf(cleanupId)).toBeNull();
    });

    it("walks only the digests written before the delete began", async () => {
        const cleanupId = await run(async (ctx) => {
            const digest = (createdAt: number) =>
                ctx.db.insert("memoryDigests", { createdAt, learned: [], localDay: "2026-09-24", stats: STATS, summary: "kept or cleared", userId: OWNER });

            await digest(500);
            await digest(2000);

            return await ctx.db.insert("memoryCleanups", { dueAt: 0, ids: ["gone"], kind: "digests", startedAt: 1000, userId: OWNER });
        });

        await run(async (ctx) => await ctx.runMutation(stepMemoryCleanup, { cleanupId }));

        const digests = await run(async (ctx) => await ctx.db.query("memoryDigests").collect());

        // The one written after the delete began (saveMemoryDigest checked it) keeps its summary.
        expect(digests.map((digest) => [digest.createdAt, digest.summary])).toEqual(
            expect.arrayContaining([
                [500, ""],
                [2000, "kept or cleared"],
            ]),
        );
        expect(await cleanupOf(cleanupId)).toBeNull();
    });

    it("keeps a cleanup job armed for a record, so an account with no activity is still worked", async () => {
        const old = await seed("likes tea");
        const next = await seed("likes green tea");

        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("vector index unavailable"));
        await run(async (ctx) => await supersedeMemory(ctx as never, old.memoryId, next.memoryId, Date.now(), "revised"));

        const [record] = await cleanups();

        expect(cleanupJobs()).toHaveLength(1);
        expect(cleanupJobs()[0]?.args).toMatchObject({ cleanupId: record?._id });
        // The shard is woken for it through the census as well, which reaches a shard past the housekeeping horizon.
        const census = await run(async (ctx: any) => await ctx.db.shardActivity.findFirst({ where: { shardKey: OWNER } }));

        expect(census?.nextDueAt).toBe(record?.dueAt);
    });
});

describe("a digest save reading a memory", () => {
    it("lets a database error abort the save instead of reading it as a deleted memory", async () => {
        const kept = await seed("owns a bike");

        await expect(
            run(async (ctx) => {
                const failing = new Proxy(ctx.db, {
                    get: (target, key) =>
                        key === "get"
                            ? async () => {
                                  throw new Error("transaction limit exceeded");
                              }
                            : Reflect.get(target, key),
                });

                await (saveMemoryDigest as any).handler(Object.create(ctx, { db: { value: failing } }), {
                    learned: [{ memory: "owns a bike", memoryId: kept.memoryId, type: "preference" }],
                    localDay: "2026-09-24",
                    stats: STATS,
                    summary: "You own a bike.",
                    userId: OWNER,
                });
            }),
        ).rejects.toThrow("transaction limit exceeded");
        expect(await run(async (ctx) => await ctx.db.query("memoryDigests").collect())).toHaveLength(0);
    });
});

describe("erasing an account", () => {
    it("removes the pending cleanups with the vector they still point at", async () => {
        const old = await seed("likes tea");
        const next = await seed("likes green tea");

        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("vector index unavailable"));
        await run(async (ctx) => await supersedeMemory(ctx as never, old.memoryId, next.memoryId, Date.now(), "revised"));
        expect(await cleanups()).toHaveLength(1);

        const result: any = await run(async (ctx) => await ctx.runMutation(deleteUserMemoryReflectionData, { userId: OWNER }));

        expect(result.hasMore).toBe(false);
        expect(await cleanups()).toHaveLength(0);
        expect(await vectorExists(old.embeddingId)).toBe(false);
    });

    it("keeps the record of a vector the erasure could not delete, and its job still retries it", async () => {
        const old = await seed("likes tea");
        const next = await seed("likes green tea");

        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("vector index unavailable"));
        await run(async (ctx) => await supersedeMemory(ctx as never, old.memoryId, next.memoryId, Date.now(), "revised"));
        await run(
            async (ctx) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "processing",
                    userEmail: "a@example.com",
                    userId: OWNER,
                }),
        );

        // The erasure's own vector delete fails too.
        vi.mocked(deleteVectorRow).mockRejectedValueOnce(new Error("vector index unavailable"));

        const result: any = await run(async (ctx) => await ctx.runMutation(deleteUserMemoryReflectionData, { userId: OWNER }));

        expect(result.hasMore).toBe(false);
        expect(await vectorExists(old.embeddingId)).toBe(true);
        expect(await cleanups()).toHaveLength(1);

        // Its job is not stood down by the erasure, and deletes the vector once the index answers.
        await runCleanup(cleanupJobs().at(-1)?.args);

        expect(await vectorExists(old.embeddingId)).toBe(false);
        expect(await cleanups()).toHaveLength(0);
    });

    it("walks every cleanup record when more than a batch cannot be erased, and ends", async () => {
        const total = BATCH + 30;
        const embeddings = await run(async (ctx) => {
            const ids: Id<"embeddings_768">[] = [];

            for (let index = 0; index < total; index += 1) {
                const embeddingId = await ctx.db.insert("embeddings_768", {
                    model: "m",
                    table: "memories",
                    userId: OWNER,
                    vector: Array.from({ length: 768 }, (_, position) => position / 768),
                });

                await ctx.db.insert("memoryCleanups", { dueAt: 0, embeddingId, kind: "vector", memoryId: `memory-${index}`, userId: OWNER });
                ids.push(embeddingId);
            }

            return ids;
        });

        // The index is down for every vector delete of the erasure.
        vi.mocked(deleteVectorRow).mockClear();
        vi.mocked(deleteVectorRow).mockRejectedValue(new Error("vector index unavailable"));

        let cursor: string | null | undefined;
        let rounds = 0;

        for (; rounds < 10; rounds += 1) {
            const result: any = await run(async (ctx) => await ctx.runMutation(deleteUserMemoryReflectionData, { cleanupCursor: cursor, userId: OWNER }));

            ({ cleanupCursor: cursor } = result);

            if (!result.hasMore) {
                break;
            }
        }

        const tried = new Set(vi.mocked(deleteVectorRow).mock.calls.map(([, id]) => id));

        vi.mocked(deleteVectorRow).mockReset();

        // Two calls (a batch and the rest); each record's vector was tried, the last included, and every record is kept.
        expect(rounds).toBe(1);
        expect(embeddings.every((id) => tried.has(id))).toBe(true);
        expect(await cleanups()).toHaveLength(total);
    });
});

describe("vectors of rows retired before retirement dropped them", () => {
    const inShard = async <T>(body: (ctx: Ctx) => Promise<T>): Promise<T> => await runInShard(OWNER, async () => await harness.run(body));
    const stepJobs = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("stepRetiredMemoryVectors") === true);
    let stepsRun = 0;

    /** The shard housekeeping run, then every backfill step it chains, as the scheduler would run them. */
    const houseKeep = async () => {
        await runInShard(OWNER, async () => await harness.action(async (ctx: any) => await ctx.runAction(runShardHousekeeping, {})));

        while (stepJobs().length > stepsRun) {
            const job = stepJobs()[stepsRun]!;

            stepsRun += 1;
            await inShard(async (ctx) => await ctx.runMutation(stepRetiredMemoryVectors as never, job.args as never));
        }
    };

    /** `count` retired rows that still hold a vector, as rows retired before the fix left them, and one active row. */
    const seedOldRetired = async (count: number) =>
        await run(async (ctx) => {
            const vector = Array.from({ length: 768 }, (_, index) => index / 768);
            const current = await ctx.db.insert("memories", {
                embeddingId: await ctx.db.insert("embeddings_768", { model: "m", table: "memories", userId: OWNER, vector }),
                memory: "current",
                type: "preference",
                userId: OWNER,
            });
            const retired: { embeddingId: Id<"embeddings_768">; memoryId: Id<"memories"> }[] = [];

            for (let index = 0; index < count; index += 1) {
                const embeddingId = await ctx.db.insert("embeddings_768", { model: "m", table: "memories", userId: OWNER, vector });

                retired.push({
                    embeddingId,
                    memoryId: await ctx.db.insert("memories", {
                        embeddingId,
                        memory: `old ${index}`,
                        supersededBy: current,
                        type: "preference",
                        userId: OWNER,
                    }),
                });
            }

            return { current, retired };
        });

    beforeEach(() => {
        stepsRun = 0;
        vi.spyOn(cronsLogger, "error").mockImplementation(() => undefined);
    });

    it("drops every retired row's vector over several pages, keeps the rows and the active row's vector, then costs nothing", async () => {
        const { current, retired } = await seedOldRetired(RETIRED_VECTORS_PAGE + 50);

        await houseKeep();

        const after = await run(async (ctx) => {
            const rows = await Promise.all(retired.map(async ({ memoryId }) => await ctx.db.get("memories", memoryId)));
            const vectors = await Promise.all(retired.map(async ({ embeddingId }) => await ctx.db.get("embeddings_768", embeddingId)));

            return { kept: rows.filter((row) => row !== null && row.embeddingId === undefined).length, vectors: vectors.filter(Boolean).length };
        });

        expect(after).toStrictEqual({ kept: retired.length, vectors: 0 });
        expect(await embeddingOf(current)).toBeDefined();
        expect(stepsRun).toBe(2);

        // A later housekeeping run of a finished shard schedules nothing.
        await houseKeep();

        expect(stepJobs()).toHaveLength(2);
    });

    it("writes nothing for a step delivered again, and resumes a dead chain from its place", async () => {
        const { retired } = await seedOldRetired(RETIRED_VECTORS_PAGE + 1);

        await inShard(async (ctx) => await ctx.runMutation(sweepRetiredMemoryVectors as never, {} as never));

        const first = stepJobs()[0]!;

        const events: [string, unknown][] = [];

        await inShard(async (ctx: any) => {
            vi.spyOn(ctx.log, "event").mockImplementation((...call: unknown[]) => {
                events.push([call[0] as string, call[1]]);
            });

            return await ctx.runMutation(stepRetiredMemoryVectors as never, first.args as never);
        });

        // The progress of the backfill can be read from its log: a full page of retired rows, none of them left behind.
        expect(events).toContainEqual(["memory.retired_vectors_swept", { done: false, read: RETIRED_VECTORS_PAGE, swept: RETIRED_VECTORS_PAGE - 1 }]);

        // The first page is repeated: it is no longer the saved place, so it neither writes nor schedules.
        await inShard(async (ctx) => await ctx.runMutation(stepRetiredMemoryVectors as never, first.args as never));

        expect(stepJobs()).toHaveLength(2);

        // The second step's job is lost: once its lease lapses, the next sweep starts it again from the saved place.
        vi.useFakeTimers({ now: Date.now() + 2 * 60 * 60 * 1000, toFake: ["Date"] });
        await inShard(async (ctx) => await ctx.runMutation(sweepRetiredMemoryVectors as never, {} as never));

        expect(stepJobs()[2]?.args).toStrictEqual(stepJobs()[1]?.args);

        await inShard(async (ctx) => await ctx.runMutation(stepRetiredMemoryVectors as never, stepJobs()[2]!.args as never));

        expect(await vectorExists(retired.at(-1)!.embeddingId)).toBe(false);
    });

    it("stands down for an account being erased", async () => {
        const { retired } = await seedOldRetired(3);

        await run(
            async (ctx) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "processing",
                    userEmail: "a@example.com",
                    userId: OWNER,
                }),
        );
        await houseKeep();

        expect(stepJobs()).toHaveLength(0);
        expect(await vectorExists(retired[0]!.embeddingId)).toBe(true);
    });
});
