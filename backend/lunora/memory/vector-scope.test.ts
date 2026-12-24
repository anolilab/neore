/**
 * The `memory_scope` key on memory vectors: the per-shard backfill that pages through a user's memories, keys each one's
 * vector, resumes from its saved place and stands down for an account being erased.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { purgeExpiredClaims } from "../lib/claim-once";
import { runInShard } from "../lib/shard-context";
import schema from "../schema";
import { updateMemory } from "./functions";
import {
    alignVectorScope,
    isMemoryVectorScopeDone,
    memoryVectorScopeDoneAt,
    parseScopePlace,
    resetScopeAsks,
    SCOPE_ASK_INTERVAL_MS,
    SCOPE_CLAIM,
    SCOPE_LEASE_MS,
    SCOPE_PAGE,
    scopeAsksRemembered,
    startMemoryVectorScope,
    stepMemoryVectorScope,
    sweepMemoryVectorScope,
} from "./vector-scope";

const OWNER = "owner-scope";
const DONE_WITH_TIME = /^done:\d+$/;
const OTHER = "someone-else";
const VECTOR = Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0));

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => await runInShard(OWNER, async () => await harness.run(callback));

const insertVector = async (ctx: any, fields: Record<string, unknown> = {}) =>
    await ctx.db.insert("embeddings_1024", { model: "bge-m3", table: "memories", userId: OWNER, vector: VECTOR, ...fields });

/** A memory of the owner, linked to a fresh vector of its own (`vector: false` links none). */
const insertMemory = async (ctx: any, fields: Record<string, unknown> = {}, vector: Record<string, unknown> | false = {}) => {
    const memoryId = await ctx.db.insert("memories", { memory: "Likes tea", type: "preference", userId: OWNER, ...fields });

    if (vector === false) {
        return { memoryId, vectorId: undefined };
    }

    const vectorId = await insertVector(ctx, vector);

    await ctx.db.patch("memories", memoryId, { embeddingId: vectorId });

    return { memoryId, vectorId: vectorId as string };
};

const keyOf = async (ctx: any, id: string): Promise<string | undefined> => {
    const row = await ctx.db.get("embeddings_1024", id);

    return row?.memory_scope;
};

/** The id of the vector a memory made by {@link insertMemory} was linked to. */
const vectorOf = async (ctx: any, fields: Record<string, unknown> = {}): Promise<string> => {
    const { vectorId } = await insertMemory(ctx, fields);

    return vectorId as string;
};

const claim = async () =>
    await run(
        async (ctx) =>
            await ctx.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", SCOPE_CLAIM).eq("key", OWNER))
                .first(),
    );

/** The saved place, or `undefined` result of no claim row. */
const resultOf = async (): Promise<string | undefined> => {
    const row = await claim();

    return row?.result;
};

const stepArgs = (result: string | undefined) => {
    const { chain, cursor } = parseScopePlace(result);

    return { chain: chain!, ...(cursor !== undefined && { cursor }) };
};

/** Runs the steps the sweep and each step would schedule, until the walk records `done:<ms>`; returns how many ran. */
const drive = async (): Promise<number> => {
    let steps = 0;

    for (let row = await claim(); !row?.result?.startsWith("done:"); row = await claim()) {
        await run(async (ctx) => await ctx.runMutation(stepMemoryVectorScope, stepArgs(row.result)));
        steps += 1;
        expect(steps).toBeLessThan(20);
    }

    return steps;
};

const sweep = async () => await run(async (ctx) => await ctx.runMutation(sweepMemoryVectorScope, {}));

describe("alignVectorScope", () => {
    it("keys the vector, leaves a row already right unpatched and corrects a wrong key", async () => {
        const result = await run(async (ctx) => {
            const { memoryId, vectorId } = await insertMemory(ctx);
            const memory = await ctx.db.get("memories", memoryId);
            const first = await alignVectorScope(ctx.db, memory, vectorId!);
            const again = await alignVectorScope(ctx.db, memory, vectorId!);

            await ctx.db.patch("embeddings_1024", vectorId, { memory_scope: "b:old" });

            return { again, corrected: await alignVectorScope(ctx.db, memory, vectorId!), first, key: await keyOf(ctx, vectorId!) };
        });

        expect(result).toStrictEqual({ again: false, corrected: true, first: true, key: "u" });
    });
});

describe("the backfill", () => {
    it("keys every memory's vector by its own scope across more than one page, then marks the shard done", async () => {
        const ids = await run(async (ctx) => {
            const bot = await ctx.db.insert("bots", { name: "Helper", userId: OWNER });
            const project = await ctx.db.insert("projects", { createdAt: 0, title: "Plan", userId: OWNER });
            const own: string[] = [];

            for (let index = 0; index < SCOPE_PAGE + 3; index += 1) {
                own.push(await vectorOf(ctx));
            }

            return {
                bot,
                botVector: await vectorOf(ctx, { botId: bot }),
                own,
                project,
                projectVector: await vectorOf(ctx, { projectId: project }),
            };
        });

        expect(await run(async (ctx) => await isMemoryVectorScopeDone(ctx, OWNER))).toBe(false);

        await sweep();

        expect(await run(async (ctx) => await isMemoryVectorScopeDone(ctx, OWNER))).toBe(false);

        const steps = await drive();
        const keys = await run(async (ctx) => {
            return {
                bot: await keyOf(ctx, ids.botVector),
                own: await Promise.all(ids.own.map(async (id) => await keyOf(ctx, id))),
                project: await keyOf(ctx, ids.projectVector),
            };
        });

        expect(steps).toBe(2);
        expect(keys.own.every((key) => key === "u")).toBe(true);
        expect(keys.bot).toBe(`b:${ids.bot}`);
        expect(keys.project).toBe(`p:${ids.project}`);
        expect(await run(async (ctx) => await isMemoryVectorScopeDone(ctx, OWNER))).toBe(true);

        // The walk records when it finished, and a finished walk is not started again.
        const finished = await resultOf();

        expect(finished).toMatch(DONE_WITH_TIME);
        expect(await run(async (ctx) => await memoryVectorScopeDoneAt(ctx, OWNER))).toBe(Number(finished!.slice("done:".length)));

        await sweep();

        expect(await resultOf()).toBe(finished);
    });

    it("gives no finish time for a plain done, written before the time was kept, though both forms are done; a sweep walks it again", async () => {
        const put = async (result: string) =>
            await run(async (ctx) => {
                const row = await ctx.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", SCOPE_CLAIM).eq("key", OWNER))
                    .first();

                if (row) {
                    await ctx.db.delete("idempotencyClaims", row._id);
                }

                await ctx.db.insert("idempotencyClaims", {
                    claimedAt: 1000,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                    key: OWNER,
                    result,
                    scope: SCOPE_CLAIM,
                    userId: OWNER,
                });
            });
        const read = async () =>
            await run(async (ctx) => {
                return { at: await memoryVectorScopeDoneAt(ctx, OWNER), done: await isMemoryVectorScopeDone(ctx, OWNER) };
            });

        await put("done");

        expect(await read()).toStrictEqual({ at: null, done: true });

        await put("done:5000");

        expect(await read()).toStrictEqual({ at: 5000, done: true });

        // A running walk's place is no finish time.
        await put(JSON.stringify({ chain: 1, leaseUntil: 9 }));

        expect(await read()).toStrictEqual({ at: null, done: false });

        // A plain done is walked again by the next sweep: a new walk runs, whose end will carry its finish time.
        await put("done");
        await sweep();

        const restarted = await read();

        expect(restarted).toStrictEqual({ at: null, done: false });

        // A timed done is not walked again.
        await put("done:5000");
        await sweep();

        expect(await resultOf()).toBe("done:5000");
    });

    it("skips a missing vector row, a memory with no vector and a pair naming both, and keys the rest", async () => {
        const ids = await run(async (ctx) => {
            const bot = await ctx.db.insert("bots", { name: "Helper", userId: OWNER });
            const project = await ctx.db.insert("projects", { createdAt: 0, title: "Plan", userId: OWNER });
            const gone = await insertMemory(ctx);

            await ctx.db.delete("embeddings_1024", gone.vectorId);

            const both = await insertMemory(ctx, { botId: bot, projectId: project });
            const none = await insertMemory(ctx, {}, false);
            const fine = await insertMemory(ctx);

            return { both: both.vectorId!, fine: fine.vectorId!, none: none.memoryId };
        });

        await sweep();
        await drive();

        const keys = await run(async (ctx) => {
            return { both: await keyOf(ctx, ids.both), fine: await keyOf(ctx, ids.fine) };
        });

        expect(keys).toStrictEqual({ both: undefined, fine: "u" });
    });

    it("never touches a vector of another table, another owner or one no memory names", async () => {
        const ids = await run(async (ctx) => {
            // A memory whose link names a thread's vector, and another's owner's vector: neither is the memory's own.
            const wrongTable = await insertMemory(ctx, {}, { table: "threadTitle" });
            const foreign = await insertMemory(ctx, {}, { userId: OTHER });
            const unlinked = await insertVector(ctx, { table: "knowledgeChunks" });
            const orphan = await insertVector(ctx);

            return { foreign: foreign.vectorId!, orphan, unlinked, wrongTable: wrongTable.vectorId! };
        });

        await sweep();
        await drive();

        const keys = await run(async (ctx) => await Promise.all(Object.values(ids).map(async (id) => await keyOf(ctx, id))));

        expect(keys).toStrictEqual([undefined, undefined, undefined, undefined]);
    });

    it("passes over a link naming another dimension's vector or no valid id, and still finishes the walk", async () => {
        const ids = await run(async (ctx) => {
            const narrow = await insertMemory(ctx, {}, false);
            const other = await ctx.db.insert("embeddings_768", {
                model: "m",
                table: "memories",
                userId: OWNER,
                vector: Array.from({ length: 768 }, (_, index) => index / 768),
            });

            await ctx.db.patch("memories", narrow.memoryId, { embeddingId: other });
            await insertMemory(ctx, { embeddingId: "not-an-id" }, false);

            return { fine: await vectorOf(ctx) };
        });

        await sweep();
        await drive();

        expect(await run(async (ctx) => await keyOf(ctx, ids.fine))).toBe("u");
        expect(await run(async (ctx) => await isMemoryVectorScopeDone(ctx, OWNER))).toBe(true);
    });

    it("resumes from its saved place after the lease lapsed and the claim purge ran, and a stale chain stops", async () => {
        await run(async (ctx) => {
            for (let index = 0; index < SCOPE_PAGE + 1; index += 1) {
                await insertMemory(ctx);
            }
        });

        vi.useFakeTimers({ now: new Date("2026-11-30T10:00:00Z"), toFake: ["Date"] });

        try {
            await sweep();
            const firstArgs = stepArgs(await resultOf());

            await run(async (ctx) => await ctx.runMutation(stepMemoryVectorScope, firstArgs));
            const saved = parseScopePlace(await resultOf());

            expect(saved.cursor).toBeDefined();

            // The chain died before its next step; within its lease a sweep leaves it alone.
            await sweep();

            expect(parseScopePlace(await resultOf()).chain).toBe(firstArgs.chain);

            // Past the lease, housekeeping purges expired claims first: the place survives it, and the sweep resumes there.
            vi.setSystemTime(Date.now() + SCOPE_LEASE_MS + 1);
            await run(async (ctx) => await ctx.runMutation(purgeExpiredClaims, {}));
            await sweep();
            const resumed = parseScopePlace(await resultOf());

            expect(resumed.chain).not.toBe(firstArgs.chain);
            expect(resumed.cursor).toBe(saved.cursor);

            // The dead chain's next step, delivered late, does nothing.
            await run(async (ctx) => await ctx.runMutation(stepMemoryVectorScope, { chain: firstArgs.chain, cursor: saved.cursor }));
            expect(parseScopePlace(await resultOf())).toStrictEqual(resumed);
        } finally {
            vi.useRealTimers();
        }

        expect(await drive()).toBe(1);
    });

    it("ignores a redelivered earlier step of the live chain: place kept, no second successor", async () => {
        await run(async (ctx) => {
            for (let index = 0; index < SCOPE_PAGE * 2 + 1; index += 1) {
                await insertMemory(ctx);
            }
        });

        vi.useFakeTimers({ now: new Date("2026-11-30T10:00:00Z"), toFake: ["Date"] });

        try {
            await sweep();
            const firstArgs = stepArgs(await resultOf());

            await run(async (ctx) => await ctx.runMutation(stepMemoryVectorScope, firstArgs));
            const advanced = await claim();

            // A later delivery would save a fresh lease if it ran: the clock moves so a rewrite shows.
            vi.setSystemTime(Date.now() + 1000);
            await run(async (ctx) => await ctx.runMutation(stepMemoryVectorScope, firstArgs));

            expect(await resultOf()).toBe(advanced.result);
        } finally {
            vi.useRealTimers();
        }

        // The walk still finishes from where it was: two more pages.
        expect(await drive()).toBe(2);
    });
});

describe("the backfill and account deletion", () => {
    const requestDeletion = async (status: "completed" | "processing") =>
        await run(
            async (ctx) => await ctx.db.insert("gdprRequests", { requestedAt: 1, requestType: "deletion", status, userEmail: "a@example.com", userId: OWNER }),
        );

    it("a sweep queued before the deletion completed creates no claim row and writes no vector", async () => {
        const { vectorId } = await run(async (ctx) => await insertMemory(ctx));

        await requestDeletion("completed");
        await sweep();

        expect(await claim()).toBeNull();
        expect(await run(async (ctx) => await keyOf(ctx, vectorId!))).toBeUndefined();
    });

    it("a step queued before the deletion began writes no vector and schedules nothing", async () => {
        const { vectorId } = await run(async (ctx) => await insertMemory(ctx));

        await sweep();
        const queued = await claim();

        await requestDeletion("processing");
        await run(async (ctx) => await ctx.runMutation(stepMemoryVectorScope, stepArgs(queued.result)));

        expect(await run(async (ctx) => await keyOf(ctx, vectorId!))).toBeUndefined();
        expect(await resultOf()).toBe(queued.result);
    });
});

describe("startMemoryVectorScope", () => {
    beforeEach(() => {
        resetScopeAsks();
    });

    it("asks once per shard per interval, remembers the ask, and never throws", async () => {
        const runMutation = vi.fn(async () => {
            throw new Error("shard unavailable");
        });
        const ctx = { runMutation } as never;

        vi.useFakeTimers({ now: new Date("2026-11-30T10:00:00Z"), toFake: ["Date"] });

        try {
            await runInShard(OWNER, async () => {
                await startMemoryVectorScope(ctx, OWNER);
                await startMemoryVectorScope(ctx, OWNER);
            });

            expect(runMutation).toHaveBeenCalledTimes(1);
            expect(scopeAsksRemembered()).toBe(1);

            vi.setSystemTime(Date.now() + SCOPE_ASK_INTERVAL_MS);
            await runInShard(OWNER, async () => await startMemoryVectorScope(ctx, OWNER));

            expect(runMutation).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it("keys a memory's vector when the owner changes its type, which may move it behind the walk's cursor", async () => {
        const owner = (await harness.run(
            async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
        )) as string;
        const { memoryId, vectorId } = (await runInShard(
            owner,
            async () =>
                await harness.run(async (ctx: any) => {
                    await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: owner });

                    const vector = await insertVector(ctx, { userId: owner });
                    const memory = await ctx.db.insert("memories", { embeddingId: vector, memory: "Likes tea", type: "preference", userId: owner });

                    return { memoryId: memory, vectorId: vector };
                }),
        )) as { memoryId: string; vectorId: string };

        await runInShard(owner, async () => await harness.withIdentity({ userId: owner } as never).mutation(updateMemory, { memoryId, type: "activity" }));

        await expect(runInShard(owner, async () => await harness.run(async (ctx: any) => await keyOf(ctx, vectorId)))).resolves.toBe("u");
    });
});
