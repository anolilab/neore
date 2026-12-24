/**
 * Erasing retired memories: a compression source retired by pointing at itself (before sources pointed at their summary)
 * outlives the deletion of its summary, and only this erase reaches it, with its vector and its digest entries.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import type { Id } from "../_generated/dataModel";
import { memoryLogger } from "../lib/logger";
import schema from "../schema";
import { clearAllMemoriesOf, deleteMemory, eraseRetiredMemories, getMemoryStats } from "./functions";

const { registry, sessionFrom } = vi.hoisted(() => {
    return {
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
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

const OWNER = "owner-user";
const OTHER = "other-user";
const STATS = { contradictionsResolved: 0, decayed: 0, merged: 0, newMemories: 0, promoted: 0, retired: 0 };

let harness: ReturnType<typeof lunoraTest>;

type Ctx = Parameters<Parameters<ReturnType<typeof lunoraTest>["run"]>[0]>[0];

const run = <T>(body: (ctx: Ctx) => Promise<T>): Promise<T> => harness.run(body);
const asOwner = () => harness.withIdentity({ userId: OWNER } as never);
const rowOf = async (id: Id<"memories">) => await run(async (ctx) => await ctx.db.get("memories", id));
const vectorExists = async (id: Id<"embeddings_768">): Promise<boolean> => (await run(async (ctx) => await ctx.db.get("embeddings_768", id))) !== null;
const digestOf = async (id: Id<"memoryDigests">) => await run(async (ctx) => await ctx.db.get("memoryDigests", id));

const insertVector = async (userId = OWNER): Promise<Id<"embeddings_768">> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("embeddings_768", { model: "m", table: "memories", userId, vector: Array.from({ length: 768 }, (_, index) => index / 768) }),
    );

/** A compression run as it was saved before sources pointed at their summary: each source points at itself. */
const seedOldCompression = async () => {
    const sourceVector = await insertVector();

    return await run(async (ctx) => {
        // One kept the vector it had (retired before retirements dropped vectors), one has no reason (before reasons were kept).
        const withReason = await ctx.db.insert("memories", { embeddingId: sourceVector, memory: "Likes green tea", type: "preference", userId: OWNER });
        const noReason = await ctx.db.insert("memories", { memory: "Drinks tea at night", type: "preference", userId: OWNER });

        await ctx.db.patch("memories", withReason, { retiredReason: "compressed", supersededBy: withReason });
        await ctx.db.patch("memories", noReason, { supersededBy: noReason });

        const summary = await ctx.db.insert("memories", {
            memory: "Drinks green tea, often at night",
            source: "compressed",
            type: "preference",
            userId: OWNER,
        });

        return { noReason, sourceVector, summary, withReason };
    });
};

/** `count` rows retired by themselves (decayed), and one current memory after them in the walk's order. */
const seedFaded = async (count: number): Promise<void> => {
    await run(async (ctx) => {
        for (let index = 0; index < count; index += 1) {
            const id = await ctx.db.insert("memories", { memory: `faded ${String(index)}`, retiredReason: "decayed", type: "activity", userId: OWNER });

            await ctx.db.patch("memories", id, { supersededBy: id });
        }

        await ctx.db.insert("memories", { memory: "Still true", type: "identity", userId: OWNER });
    });
};

beforeAll(async () => {
    const functions = await import("./functions");

    registry.set("memory_functions:stepMemoryCleanup", functions.stepMemoryCleanup);
    registry.set("memory_functions:noteMemoryCleanupFailure", functions.noteMemoryCleanupFailure);
    registry.set("memory_functions:clearMemoriesBatch", functions.clearMemoriesBatch);
    registry.set("memory_functions:countMemoriesToClear", functions.countMemoriesToClear);
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
    vi.spyOn(memoryLogger, "warn").mockImplementation(() => undefined);
    vi.spyOn(memoryLogger, "error").mockImplementation(() => undefined);
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

describe("eraseRetiredMemories", () => {
    it("erases the sources of a deleted old summary, with their vector and digest entries, and keeps current memories", async () => {
        const { noReason, sourceVector, summary, withReason } = await seedOldCompression();
        const currentVector = await insertVector();
        const { current, revised } = await run(async (ctx) => {
            const currentId = await ctx.db.insert("memories", { embeddingId: currentVector, memory: "Works in Berlin", type: "context", userId: OWNER });
            const revisedId = await ctx.db.insert("memories", {
                memory: "Works in Hamburg",
                retiredAt: 1000,
                retiredReason: "revised",
                supersededBy: currentId,
                type: "context",
                userId: OWNER,
            });

            return { current: currentId, revised: revisedId };
        });
        const otherRetired = await run(async (ctx) => {
            const id = await ctx.db.insert("memories", { memory: "Another person's fact", type: "preference", userId: OTHER });

            await ctx.db.patch("memories", id, { retiredReason: "compressed", supersededBy: id });

            return id;
        });
        const [sharedDigest, sourceDigest] = await run(
            async (ctx) =>
                await Promise.all([
                    ctx.db.insert("memoryDigests", {
                        createdAt: 1000,
                        learned: [
                            { memory: "Likes green tea", memoryId: withReason, type: "preference" },
                            { memory: "Works in Berlin", memoryId: current, type: "context" },
                        ],
                        localDay: "2026-09-24",
                        sourceIds: [withReason, current],
                        stats: STATS,
                        summary: "Tea and work",
                        userId: OWNER,
                    }),
                    ctx.db.insert("memoryDigests", {
                        createdAt: 1001,
                        learned: [{ memory: "Drinks tea at night", memoryId: noReason, type: "preference" }],
                        localDay: "2026-09-25",
                        sourceIds: [noReason],
                        stats: STATS,
                        summary: "Tea at night",
                        userId: OWNER,
                    }),
                ]),
        );

        // Deleting the summary leaves its sources stored: nothing points from them to it.
        await asOwner().mutation(deleteMemory as never, { memoryId: summary } as never);

        expect(await rowOf(summary)).toBeNull();
        expect(await rowOf(withReason)).not.toBeNull();
        expect(await rowOf(noReason)).not.toBeNull();

        // The stats count them as retired, so settings offers the erase.
        const before = (await asOwner().query(getMemoryStats as never, {} as never)) as { retired: number; total: number };

        expect(before).toMatchObject({ retired: 3, total: 1 });

        const result = await asOwner().action(eraseRetiredMemories as never, {} as never);

        expect(result).toStrictEqual({ deleted: 3, done: true, left: 0 });
        expect(await rowOf(withReason)).toBeNull();
        expect(await rowOf(noReason)).toBeNull();
        expect(await rowOf(revised)).toBeNull();
        expect(await vectorExists(sourceVector)).toBe(false);

        // The digest entries go by the rule every delete uses: an entry of an erased row goes, and so does its summary.
        expect(await digestOf(sharedDigest)).toMatchObject({ learned: [{ memoryId: current }], summary: "" });
        expect(await digestOf(sourceDigest)).toBeNull();

        // Current memories, their vectors and another person's rows stay.
        expect(await rowOf(current)).toMatchObject({ memory: "Works in Berlin" });
        expect(await vectorExists(currentVector)).toBe(true);
        expect(await rowOf(otherRetired)).not.toBeNull();

        const after = (await asOwner().query(getMemoryStats as never, {} as never)) as { retired: number; total: number };

        expect(after).toMatchObject({ retired: 0, total: 1 });
    });

    it("walks a history longer than one write in one pass, and reports what it erased", async () => {
        await seedFaded(450);

        let writes = 0;
        const result = await harness.action(
            async (ctx) =>
                await clearAllMemoriesOf(
                    {
                        runMutation: async (reference: never, args: never) => {
                            writes += 1;

                            return await ctx.runMutation(reference, args);
                        },
                        runQuery: ctx.runQuery,
                    } as never,
                    OWNER,
                    { retiredOnly: true },
                ),
        );

        expect(result).toStrictEqual({ deleted: 450, done: true, left: 0 });
        // 200 rows a write: three writes reach the end, with no second pass to confirm it.
        expect(writes).toBe(3);

        const rows = await run(async (ctx) => await ctx.db.query("memories").collect());

        expect(rows.map((row) => row.memory)).toStrictEqual(["Still true"]);
    });

    it("hands back where it stopped, and a call from there erases the rest", async () => {
        await seedFaded(450);

        let writes = 0;
        const stopped = await harness.action(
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
                    { retiredOnly: true },
                ),
        );

        expect(stopped).toMatchObject({ deleted: 200, done: false, left: 250 });
        expect(typeof stopped.cursor).toBe("string");

        const rest = await asOwner().action(eraseRetiredMemories as never, { cursor: stopped.cursor } as never);

        expect(rest).toStrictEqual({ deleted: 250, done: true, left: 0 });
        expect(await run(async (ctx) => await ctx.db.query("memories").collect())).toHaveLength(1);
    });

    it("counts retired rows by their index, past 2,000 current ones, and says how many an early stop left", async () => {
        await run(async (ctx) => {
            for (let index = 0; index < 2100; index += 1) {
                await ctx.db.insert("memories", { memory: `current ${String(index)}`, type: "activity", userId: OWNER });
            }

            // After every current row in the walk's order (`by_userId_type`).
            for (let index = 0; index < 5; index += 1) {
                const id = await ctx.db.insert("memories", { memory: `older ${String(index)}`, type: "preference", userId: OWNER });

                await ctx.db.patch("memories", id, { retiredReason: "compressed", supersededBy: id });
            }
        });

        const stats = (await asOwner().query(getMemoryStats as never, {} as never)) as { capped: boolean; retired: number; retiredCapped: boolean };

        // The current rows' cap is not the retired count's: 5 is all of them.
        expect(stats).toMatchObject({ capped: true, retired: 5, retiredCapped: false });

        let writes = 0;
        const stopped = await harness.action(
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
                    { retiredOnly: true },
                ),
        );

        expect(stopped).toMatchObject({ deleted: 0, done: false, left: 5 });
    });

    it("starts again from the first row for a row retired behind the walk", async () => {
        const late = await run(async (ctx) => await ctx.db.insert("memories", { memory: "Retired during the erase", type: "activity", userId: OWNER }));

        await run(async (ctx) => {
            for (let index = 0; index < 300; index += 1) {
                const id = await ctx.db.insert("memories", { memory: `faded ${String(index)}`, retiredReason: "decayed", type: "context", userId: OWNER });

                await ctx.db.patch("memories", id, { supersededBy: id });
            }
        });

        let writes = 0;
        const result = await harness.action(
            async (ctx) =>
                await clearAllMemoriesOf(
                    {
                        runMutation: async (reference: never, args: never) => {
                            const batch = await ctx.runMutation(reference, args);

                            writes += 1;

                            // Reflection retires the first row after the walk passed it.
                            if (writes === 1) {
                                await run(async (inner) => {
                                    await inner.db.patch("memories", late, { retiredReason: "decayed", supersededBy: late });
                                });
                            }

                            return batch;
                        },
                        runQuery: ctx.runQuery,
                    } as never,
                    OWNER,
                    { retiredOnly: true },
                ),
        );

        expect(result).toStrictEqual({ deleted: 301, done: true, left: 0 });
        expect(await rowOf(late)).toBeNull();
    });

    it("is not done when the count of what is left fails after a pass that erased nothing", async () => {
        await run(async (ctx) => {
            await ctx.db.insert("memories", { memory: "Still true", type: "identity", userId: OWNER });
        });

        const result = await harness.action(
            async (ctx) =>
                await clearAllMemoriesOf(
                    {
                        runMutation: ctx.runMutation,
                        runQuery: async () => {
                            throw new Error("count refused");
                        },
                    } as never,
                    OWNER,
                    { retiredOnly: true },
                ),
        );

        expect(result).toStrictEqual({ cursor: null, deleted: 0, done: false, left: null });
    });
});
