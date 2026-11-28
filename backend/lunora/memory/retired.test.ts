/**
 * Retired memories in Memory settings: the list shows only the caller's own retired rows, newest retirement first, a page
 * at a time, with the replacing row's text; "Bring back" makes one current again and schedules its re-embed.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../_generated/dataModel";
import { memoryLogger } from "../lib/logger";
import schema from "../schema";
import { getThreadMemoriesForCompression } from "./compress";
import { deleteMemory, deleteMemoryRows, saveMemoryBatch, supersedeMemory } from "./functions";
import { applyReflectionOps, loadReflectionInputs } from "./reflection";
import { planReflection, type ReflectionMemory, RESTORED_PROTECTION_MS, splitExpired } from "./reflection-logic";
import { bringBackMemory, BROUGHT_BACK_CONFIDENCE, currentSuccessor, listRetiredMemories, successorCache } from "./retired";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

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
/** When a test that pins the clock brings a memory back. */
const BROUGHT_BACK_AT = Date.UTC(2026, 10, 28, 12);
const OTHER = "other-user";

let harness: ReturnType<typeof lunoraTest>;

type Ctx = Parameters<Parameters<ReturnType<typeof lunoraTest>["run"]>[0]>[0];
type RetiredPage = {
    continueCursor: string | null;
    isDone: boolean;
    page: { _id: string; canBringBack: boolean; memory: string; replacesCurrent: boolean; retiredReason?: string; successor?: string }[];
};
type Reason = "brought_back_over" | "compressed" | "contradicted" | "decayed" | "duplicate" | "expired" | "merged" | "revised";

const run = <T>(body: (ctx: Ctx) => Promise<T>): Promise<T> => harness.run(body);
const as = (userId: string) => harness.withIdentity({ userId } as never);
const rowOf = async (id: Id<"memories">) => await run(async (ctx) => await ctx.db.get("memories", id));
const reembedJobs = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("regenerateMemoryEmbedding") === true);

const active = async (memory: string, userId = OWNER, pinned?: boolean): Promise<Id<"memories">> =>
    await run(async (ctx) => await ctx.db.insert("memories", { memory, pinned, type: "preference", updatedAt: 1, userId }));

/** Whether a nightly reflection planned over the scope as it is read now would change `id`, as a merge's survivor too. */
const reflectionTouches = async (id: Id<"memories">, now: number): Promise<boolean> => {
    const { memories } = (await run(async (ctx) => await ctx.runQuery(loadReflectionInputs as never, { now, userId: OWNER } as never))) as {
        memories: ReflectionMemory[];
    };
    const { expire, live } = splitExpired(memories, "2026-11-28");
    const plan = planReflection(live, now);

    return [
        ...expire,
        ...plan.retire,
        ...plan.decay.map((entry) => entry.memoryId),
        ...plan.merges.flatMap((merge) => [merge.survivorId, ...merge.absorbedIds]),
        ...plan.promotions.flatMap((promotion) => promotion.sourceIds),
        ...plan.contradictions.flatMap((pair) => [pair.olderId, pair.newerId]),
    ].includes(id);
};

/** A row retired at `retiredAt`, by `by` (itself when omitted). */
const retired = async (
    memory: string,
    retiredAt: number,
    options: { by?: Id<"memories">; confidence?: number; reason?: Reason; userId?: string; validUntil?: string } = {},
): Promise<Id<"memories">> =>
    await run(async (ctx) => {
        const id = await ctx.db.insert("memories", {
            confidence: options.confidence,
            memory,
            retiredAt,
            retiredReason: options.reason,
            type: "preference",
            updatedAt: retiredAt,
            userId: options.userId ?? OWNER,
            validUntil: options.validUntil,
        });

        await ctx.db.patch("memories", id, { supersededBy: options.by ?? id });

        return id;
    });

const list = async (userId = OWNER, cursor: string | null = null, numberItems = 25): Promise<RetiredPage> =>
    (await as(userId).query(listRetiredMemories as never, { paginationOpts: { cursor, numItems: numberItems } } as never)) as RetiredPage;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    vi.spyOn(memoryLogger, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("listRetiredMemories", () => {
    it("lists only the caller's retired rows, newest retirement first, past the first page", async () => {
        for (let index = 0; index < 30; index += 1) {
            await retired(`old fact ${String(index)}`, 1000 + index, { reason: "decayed" });
            await active(`current fact ${String(index)}`);
        }

        await retired("someone else's fact", 5000, { reason: "decayed", userId: OTHER });

        const first = await list(OWNER, null, 20);

        expect(first.page.map((row) => row.memory)).toStrictEqual(Array.from({ length: 20 }, (_, index) => `old fact ${String(29 - index)}`));
        expect(first.isDone).toBe(false);

        const second = await list(OWNER, first.continueCursor, 20);

        expect(second.page.map((row) => row.memory)).toStrictEqual(Array.from({ length: 10 }, (_, index) => `old fact ${String(9 - index)}`));
        expect(second.isDone).toBe(true);
        const { page: theirs } = await list(OTHER);

        expect(theirs.map((row) => row.memory)).toStrictEqual(["someone else's fact"]);
    });

    it("gives the reason and the replacing row's text, and no reason for a row retired before reasons were kept", async () => {
        const next = await active("likes green tea");

        await retired("likes tea", 2000, { by: next, reason: "revised" });
        // Retired before reasons were kept, into a row that replaced it.
        await retired("has a cold", 1000, { by: await active("had a cold last week") });

        const { page } = await list();
        const [revised, legacy] = page;

        expect(revised).toMatchObject({ memory: "likes tea", retiredReason: "revised", successor: "likes green tea" });
        expect(legacy?.memory).toBe("has a cold");
        expect(legacy?.retiredReason).toBeUndefined();
        expect(legacy?.successor).toBe("had a cold last week");
    });

    it("reads past rows it keeps back, so the first page shows the listable rows behind 60 hidden ones", async () => {
        for (let index = 0; index < 60; index += 1) {
            await retired(`faded long ago ${String(index)}`, 5000 + index);
        }

        for (let index = 0; index < 3; index += 1) {
            await retired(`faded ${String(index)}`, 1000 + index, { reason: "decayed" });
        }

        const first = await list(OWNER, null, 25);

        expect(first.page.map((row) => row.memory)).toStrictEqual(["faded 2", "faded 1", "faded 0"]);
        expect(first.isDone).toBe(true);
    });

    it("fills a page to the size asked and no further, and the next page starts where it ended", async () => {
        // Newest first: 24 listable rows, one hidden, then 10 more listable ones.
        for (let index = 0; index < 24; index += 1) {
            await retired(`newer ${String(index)}`, 9000 - index, { reason: "decayed" });
        }

        await retired("kept back", 8000);

        for (let index = 0; index < 10; index += 1) {
            await retired(`older ${String(index)}`, 7000 - index, { reason: "decayed" });
        }

        const first = await list(OWNER, null, 25);
        const second = await list(OWNER, first.continueCursor, 25);
        const shown = [...first.page, ...second.page].map((row) => row.memory);

        expect(first.page).toHaveLength(25);
        expect(first.page.at(-1)?.memory).toBe("older 0");
        expect(second.page.map((row) => row.memory)).toStrictEqual(Array.from({ length: 9 }, (_, index) => `older ${String(index + 1)}`));
        expect(new Set(shown).size).toBe(34);
    });

    it("gives a retirement the list never shows no retired time, so it never enters the list's index", async () => {
        const id = await active("likes tea");

        await run(async (ctx) => {
            await supersedeMemory(ctx as never, id, id, BROUGHT_BACK_AT, "compressed");
        });

        const row = await rowOf(id);

        expect(row).toMatchObject({ retiredReason: "compressed", supersededBy: id });
        expect(row?.retiredAt).toBeUndefined();
    });

    it("never lists a row retired by itself with no reason, and refuses to bring it back", async () => {
        // It may be a compression's source whose summary was deleted: nothing ties it to that summary.
        const legacy = await retired("has a cold", 1000);

        const { page } = await list();

        expect(page).toHaveLength(0);
        await expect(as(OWNER).mutation(bringBackMemory as never, { memoryId: legacy } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
});

describe("a deleted compression summary", () => {
    /** Compresses two active rows into one summary and returns the summary and its sources. */
    const compressed = async (): Promise<{ sources: Id<"memories">[]; summary: Id<"memories"> }> => {
        const sources = [await active("likes tea"), await active("likes coffee")];
        const [summary] = (await run(
            async (ctx) =>
                await ctx.runMutation(
                    saveMemoryBatch as never,
                    { compressedFrom: sources, memories: [{ memory: "likes hot drinks", type: "preference", userId: OWNER }] } as never,
                ),
        )) as Id<"memories">[];

        return { sources, summary: summary as Id<"memories"> };
    };

    it("neither lists nor brings back an older version whose deleted memory's chain is still being erased", async () => {
        const current = await active("lives in Lisbon");
        const older: Id<"memories">[] = [];

        // More older versions than one delete write removes (100): the rest wait for the follow-up job.
        for (let index = 0; index < 105; index += 1) {
            older.push(await retired(`lived in town ${String(index)}`, 1000 + index, { by: current, reason: "revised" }));
        }

        await as(OWNER).mutation(deleteMemory as never, { memoryId: current } as never);

        const read = await Promise.all(older.map(async (id) => await rowOf(id)));
        const left = read.filter((row) => row !== null);

        expect(left.length).toBeGreaterThan(0);

        const { page } = await list();

        expect(page).toHaveLength(0);
        await expect(as(OWNER).mutation(bringBackMemory as never, { memoryId: left[0]?._id } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const stillLinked = await rowOf(left[0]?._id as Id<"memories">);

        expect(stillLinked?.supersededBy).toBe(current);
    });

    it("takes its sources with it when deleted in settings: none is listed, and none can be brought back", async () => {
        const { sources, summary } = await compressed();

        await as(OWNER).mutation(deleteMemory as never, { memoryId: summary } as never);

        const { page } = await list();

        expect(page).toHaveLength(0);

        for (const source of sources) {
            await expect(as(OWNER).mutation(bringBackMemory as never, { memoryId: source } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        }
    });

    it("takes its sources with it when forgotten (the forget tool's delete)", async () => {
        const { sources, summary } = await compressed();

        await run(async (ctx) => {
            const row = await ctx.db.get("memories", summary);

            await deleteMemoryRows(ctx as never, [row] as never, OWNER);
        });

        const rows = await Promise.all(sources.map(async (source) => await rowOf(source)));

        const { page } = await list();

        expect(rows).toStrictEqual([null, null]);
        expect(page).toHaveLength(0);
    });
});

describe("bringBackMemory", () => {
    it("swaps a revised memory back: the newer version is retired in the same write, and reflection leaves the pair alone", async () => {
        const next = await active("prefers spaces for indentation in code");
        const old = await retired("prefers tabs for indentation in code", 2000, { by: next, confidence: 20, reason: "revised" });

        const offered = await list();

        expect(offered.page[0]).toMatchObject({ replacesCurrent: true, successor: "prefers spaces for indentation in code" });

        vi.useFakeTimers({ now: BROUGHT_BACK_AT, toFake: ["Date"] });
        await as(OWNER).mutation(bringBackMemory as never, { memoryId: old } as never);

        const row = await rowOf(old);
        const successor = await rowOf(next);

        expect(row?.supersededBy).toBeUndefined();
        expect(row?.retiredAt).toBeUndefined();
        expect(row?.retiredReason).toBeUndefined();
        expect(row?.restoredAt).toBe(BROUGHT_BACK_AT);
        expect(row?.confidence).toBe(BROUGHT_BACK_CONFIDENCE);
        expect(row?.lastConfirmedAt).toBe(BROUGHT_BACK_AT);
        expect(row?.updatedAt).toBe(BROUGHT_BACK_AT);
        expect(successor).toMatchObject({ retiredAt: BROUGHT_BACK_AT, retiredReason: "brought_back_over", supersededBy: old });
        expect(reembedJobs().map((job) => job.args)).toStrictEqual([{ memoryId: old, userId: OWNER }]);

        const { page } = await list();

        // The newer version can be brought back in turn, swapping the two again.
        expect(page).toMatchObject([
            { _id: next, replacesCurrent: true, retiredReason: "brought_back_over", successor: "prefers tabs for indentation in code" },
        ]);
        expect(await reflectionTouches(old, BROUGHT_BACK_AT)).toBe(false);
    });

    it("keeps a pinned newer version active, and does not offer to replace it", async () => {
        vi.useFakeTimers({ now: BROUGHT_BACK_AT, toFake: ["Date"] });

        const next = await active("prefers spaces for indentation in code", OWNER, true);
        const old = await retired("prefers tabs for indentation in code", 2000, { by: next, reason: "contradicted" });

        const offered = await list();

        expect(offered.page[0]?.replacesCurrent).toBe(false);

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: old } as never);

        const successor = await rowOf(next);

        expect(successor?.supersededBy).toBeUndefined();
        expect(await reflectionTouches(old, BROUGHT_BACK_AT)).toBe(false);
    });

    it("protects a compressed memory it brings back: the merged row stays, and reflection leaves the restored one alone for 30 days", async () => {
        const merged = await active("likes hot drinks, tea and coffee");
        const old = await retired("likes hot drinks, tea and coffee every day", 2000, { by: merged, reason: "compressed" });

        const offered = await list();

        expect(offered.page[0]?.replacesCurrent).toBe(false);

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: old } as never);

        const kept = await rowOf(merged);
        const restored = await rowOf(old);
        const restoredAt = typeof restored?.restoredAt === "number" ? restored.restoredAt : 0;

        expect(kept?.supersededBy).toBeUndefined();
        // A near-duplicate of the merged row: without the protection the next reflection would merge one into the other.
        expect(await reflectionTouches(old, restoredAt + RESTORED_PROTECTION_MS - 1)).toBe(false);
        expect(await reflectionTouches(old, restoredAt + RESTORED_PROTECTION_MS)).toBe(true);
    });

    it("keeps a restored memory out of the next compression of its chat, and a compression planned before it came back saves nothing", async () => {
        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { userId: OWNER } as never));
        const old = await retired("likes tea", 2000, { by: await active("likes hot drinks"), reason: "compressed" });

        await run(async (ctx) => {
            await ctx.db.patch("memories", old, { source: "auto", threadId });
        });
        await as(OWNER).mutation(bringBackMemory as never, { memoryId: old } as never);

        const rows = (await run(async (ctx) => await ctx.runQuery(getThreadMemoriesForCompression as never, { threadId, userId: OWNER } as never))) as {
            _id: string;
            pinned?: boolean;
        }[];

        expect(rows).toStrictEqual([]);

        // A compression that read the row before it came back saves nothing (the rows it leaves are checked in "saves
        // nothing of a compression when a source was brought back while it was written").
        const saved = await run(
            async (ctx) =>
                await ctx.runMutation(
                    saveMemoryBatch as never,
                    { compressedFrom: [old], memories: [{ memory: "likes hot drinks", type: "preference", userId: OWNER }] } as never,
                ),
        );

        expect(saved).toStrictEqual([null]);
    });

    it("leaves a brought-back row alone when a reflection planned before the bring-back applies", async () => {
        const old = await retired("runs on Mondays", 2000, { confidence: 30, reason: "decayed" });
        const other = await active("runs on Mondays and Fridays");

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: old } as never);

        const before = await rowOf(old);

        // Ops planned while the row still read as it did: a decay, a merge into another row, and a retirement.
        await run(
            async (ctx) =>
                await ctx.runMutation(
                    applyReflectionOps as never,
                    {
                        ops: [
                            { confidence: 10, kind: "patch", memoryId: old },
                            { byMemoryId: other, kind: "supersede", memoryId: old, merge: true },
                            { byMemoryId: old, kind: "supersede", memoryId: old },
                            { confidence: 90, kind: "patch", lastConfirmedAt: 1, memory: "runs twice a week", memoryId: old, readText: "runs on Mondays" },
                        ],
                        userId: OWNER,
                    } as never,
                ),
        );

        const after = await rowOf(old);

        expect(after).toStrictEqual(before);
    });

    it("keeps a merged memory and the row it was merged into as they are at the next reflection", async () => {
        vi.useFakeTimers({ now: BROUGHT_BACK_AT, toFake: ["Date"] });

        const survivor = await active("lives in Porto");
        const old = await retired("lives in porto city", 2000, { by: survivor, reason: "merged" });

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: old } as never);

        const kept = await rowOf(survivor);

        expect(kept?.supersededBy).toBeUndefined();
        expect(await reflectionTouches(old, BROUGHT_BACK_AT)).toBe(false);
        expect(await reflectionTouches(survivor, BROUGHT_BACK_AT)).toBe(false);
    });

    it("swaps back and forth: exactly one version is current after each bring-back", async () => {
        const first = await active("prefers tabs");
        const second = await active("prefers spaces");

        await run(async (ctx) => {
            await ctx.db.patch("memories", first, { retiredAt: 1000, retiredReason: "revised", supersededBy: second });
        });

        const current = async (): Promise<string[]> => {
            const rows = await Promise.all([first, second].map(async (id) => await rowOf(id)));

            return rows.filter((row) => row?.supersededBy === undefined).map((row) => String(row?.memory));
        };

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: first } as never);

        expect(await current()).toStrictEqual(["prefers tabs"]);

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: second } as never);

        expect(await current()).toStrictEqual(["prefers spaces"]);

        const back = await rowOf(first);

        expect(back).toMatchObject({ retiredReason: "brought_back_over", supersededBy: second });
    });

    it("follows the chain to the current version for its text, and swaps only across one link: A to B to C", async () => {
        const c = await active("lives in Lisbon");
        const b = await retired("lives in Porto", 2000, { by: c, reason: "revised" });
        const a = await retired("lives in Braga", 1000, { by: b, reason: "revised" });

        const { page } = await list();
        const [forB, forA] = page;

        expect(forA).toMatchObject({ _id: a, replacesCurrent: false, successor: "lives in Lisbon" });
        expect(forB).toMatchObject({ _id: b, replacesCurrent: true, successor: "lives in Lisbon" });

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: a } as never);

        const [rowA, rowB, rowC] = await Promise.all([rowOf(a), rowOf(b), rowOf(c)]);

        expect(rowA?.supersededBy).toBeUndefined();
        expect(rowB?.supersededBy).toBe(c);
        expect(rowC?.supersededBy).toBeUndefined();
    });

    it("keeps both versions when a fact was added mid-chain in place: A to B (an import adds to B) to C", async () => {
        const c = await active("lives in Lisbon and has a dog");
        const b = await retired("lives in Lisbon and has a dog", 2000, { by: c, reason: "revised" });
        const a = await retired("lives in Porto", 1000, { by: b, reason: "revised" });

        // The import's addition to B left no mark: B's update time was overwritten when B itself was retired.
        const { page } = await list();

        expect(page.find((row) => row._id === a)?.replacesCurrent).toBe(false);

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: a } as never);

        const [rowA, rowC] = await Promise.all([rowOf(a), rowOf(c)]);

        expect(rowA?.supersededBy).toBeUndefined();
        expect(rowC).toMatchObject({ memory: "lives in Lisbon and has a dog" });
        expect(rowC?.supersededBy).toBeUndefined();
    });

    it("drops a past end date, so the next reflection does not expire it again", async () => {
        const old = await retired("in Lisbon this week", 2000, { reason: "expired", validUntil: "2020-01-01" });

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: old } as never);

        const broughtBack = await rowOf(old);

        expect(broughtBack?.validUntil).toBeUndefined();

        await run(
            async (ctx) =>
                await ctx.runMutation(
                    applyReflectionOps as never,
                    { ops: [{ byMemoryId: old, expiredOn: "2026-11-28", kind: "supersede", memoryId: old }], userId: OWNER } as never,
                ),
        );

        const afterReflection = await rowOf(old);

        expect(afterReflection?.supersededBy).toBeUndefined();
    });

    it("protects instead of swapping when a merge sits on the way: A revised to B, B merged into M, leaves M active", async () => {
        const m = await active("lives in Lisbon, near the river");
        const b = await retired("lives in Lisbon", 2000, { by: m, reason: "merged" });
        const a = await retired("lives in Porto", 1000, { by: b, reason: "revised" });

        const { page } = await list();

        expect(page.find((row) => row._id === a)).toMatchObject({ replacesCurrent: false, successor: "lives in Lisbon, near the river" });

        vi.useFakeTimers({ now: BROUGHT_BACK_AT, toFake: ["Date"] });
        await as(OWNER).mutation(bringBackMemory as never, { memoryId: a } as never);

        const [rowM, rowA] = await Promise.all([rowOf(m), rowOf(a)]);

        expect(rowM?.supersededBy).toBeUndefined();
        expect(rowA?.supersededBy).toBeUndefined();
        expect(rowA?.restoredAt).toBe(BROUGHT_BACK_AT);
    });

    it("lists a secret-only memory without its text and refuses to bring it back", async () => {
        const secret = await retired("sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOp", 2000, { reason: "decayed" });

        const { page } = await list();

        expect(page).toMatchObject([{ _id: secret, canBringBack: false, memory: "", replacesCurrent: false }]);
        await expect(as(OWNER).mutation(bringBackMemory as never, { memoryId: secret } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("reads a shared chain once per page, and stops following links past the page's budget", async () => {
        const current = { _id: "c", memory: "now", userId: OWNER };
        const rows = new Map<string, Record<string, unknown>>([
            ["b", { _id: "b", memory: "then", retiredReason: "revised", supersededBy: "c", userId: OWNER }],
            ["c", current],
        ]);
        let reads = 0;
        const ctx = {
            db: {
                get: async (_table: string, id: string) => {
                    reads += 1;

                    return rows.get(id) ?? null;
                },
                // Nothing else was retired into the current version.
                query: () => {
                    return {
                        withIndex: () => {
                            return { first: async () => null };
                        },
                    };
                },
            },
        };
        const older = (id: string) => {
            return { _id: id, memory: id, retiredReason: "revised", supersededBy: "b", userId: OWNER };
        };
        const cache = successorCache(5);

        for (const id of ["a1", "a2", "a3"]) {
            const path = await currentSuccessor(ctx as never, older(id) as never, OWNER, cache);

            expect(path.current).toBe(current);
        }

        // b and c are read once, for the first row; the others reuse what it found.
        expect(reads).toBe(2);

        const spent = successorCache(1);

        const cut = await currentSuccessor(ctx as never, older("a4") as never, OWNER, spent);

        expect(cut.current).toBeNull();
    });

    it("keeps the current version when a row of no recorded reason was retired into it", async () => {
        const c = await active("lives in Lisbon and has a dog");
        const a = await retired("lives in Porto", 1000, { by: c, reason: "revised" });

        // Retired into C before reasons were kept: it may have been merged in.
        await retired("has a dog", 900, { by: c });

        const { page } = await list();

        expect(page.find((row) => row._id === a)?.replacesCurrent).toBe(false);
    });

    it("keeps the current version when it absorbed another row: A revised to C, D merged into C", async () => {
        const c = await active("lives in Lisbon and works as a nurse");
        const a = await retired("lives in Porto", 1000, { by: c, reason: "revised" });
        const d = await retired("works as a nurse", 2000, { by: c, reason: "merged" });

        const { page } = await list();

        expect(page.find((row) => row._id === a)?.replacesCurrent).toBe(false);

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: a } as never);

        const [rowA, rowC, rowD] = await Promise.all([rowOf(a), rowOf(c), rowOf(d)]);

        expect(rowA?.supersededBy).toBeUndefined();
        expect(rowC?.supersededBy).toBeUndefined();
        expect(rowC?.memory).toBe("lives in Lisbon and works as a nurse");
        expect(rowD?.supersededBy).toBe(c);
    });

    it("counts cached links against the chain limit for the current version's text: A0 to A21", async () => {
        // A21 is current; A0 is 21 links from it, A1 exactly 20. Newest first, so the list reads A20 down to A0 and A0
        // reaches A21 through the walks cached for the rows above it.
        const ids: Id<"memories">[] = [await active("lives in city 21")];

        for (let index = 20; index >= 0; index -= 1) {
            ids.unshift(await retired(`lives in city ${String(index)}`, 1000 + index, { by: ids[0], reason: "revised" }));
        }

        const [a0, a1] = ids;
        const { page } = await list(OWNER, null, 50);

        expect(page.find((row) => row._id === a0)).toBeUndefined();
        expect(page.find((row) => row._id === a1)).toMatchObject({ replacesCurrent: false, successor: "lives in city 21" });
        // Only the row one link from the current version swaps.
        expect(page.find((row) => row._id === ids[20])?.replacesCurrent).toBe(true);

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: a1 } as never);

        const current = await rowOf(ids[21] as Id<"memories">);

        expect(current?.supersededBy).toBeUndefined();
    });

    it("keeps a 20-link row's current version when the list walks the 21-link row first", async () => {
        // A0 is the newest retirement this time, so the list walks A0 (past the limit) before A1 (exactly 20 links).
        const ids: Id<"memories">[] = [await active("lives in town 21")];

        for (let index = 20; index >= 0; index -= 1) {
            ids.unshift(await retired(`lives in town ${String(index)}`, 2000 - index, { by: ids[0], reason: "revised" }));
        }

        const [a0, a1] = ids;
        const { page } = await list(OWNER, null, 50);

        // A0's walk passes the 20-link limit, so where its chain ends is unknown: it is kept back.
        expect(page.find((row) => row._id === a0)).toBeUndefined();
        expect(page.find((row) => row._id === a1)?.successor).toBe("lives in town 21");
    });

    it("keeps the current version when a fact was merged into a version mid-chain: A to B (D merged in) to C", async () => {
        const c = await active("lives in Lisbon and works as a nurse");
        const b = await retired("lives in Coimbra and works as a nurse", 2000, { by: c, reason: "revised" });
        const a = await retired("lives in Porto", 1000, { by: b, reason: "revised" });
        const d = await retired("works as a nurse", 1500, { by: b, reason: "merged" });

        const { page } = await list();

        expect(page.find((row) => row._id === a)?.replacesCurrent).toBe(false);
        expect(page.find((row) => row._id === b)?.replacesCurrent).toBe(true);

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: a } as never);

        const [rowA, rowC, rowD] = await Promise.all([rowOf(a), rowOf(c), rowOf(d)]);

        expect(rowA?.supersededBy).toBeUndefined();
        expect(rowC?.supersededBy).toBeUndefined();
        expect(rowC?.memory).toBe("lives in Lisbon and works as a nurse");
        expect(rowD?.supersededBy).toBe(b);
    });

    it("keeps the current version when it was rewritten in place after the revision: A revised to C, C updated", async () => {
        const c = await active("lives in Lisbon");
        const a = await retired("lives in Porto", 1000, { by: c, reason: "revised" });

        // An extraction UPDATE (or an import merge, a reflection patch, an edit) rewrites C after A's link was written.
        await run(async (ctx) => {
            await ctx.db.patch("memories", c, { memory: "lives in Lisbon and has a dog", updatedAt: 5000 });
        });

        const { page } = await list();

        expect(page[0]).toMatchObject({ _id: a, replacesCurrent: false });

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: a } as never);

        const [rowA, rowC] = await Promise.all([rowOf(a), rowOf(c)]);

        expect(rowA?.supersededBy).toBeUndefined();
        expect(rowC).toMatchObject({ memory: "lives in Lisbon and has a dog" });
        expect(rowC?.supersededBy).toBeUndefined();
    });

    it("charges the absorption reads to the page's budget, and marks a row past it as maybe replacing", async () => {
        let queries = 0;
        let reads = 0;
        const rows = new Map<string, Record<string, unknown>>();

        // Ten chains, each a retired row one link from its own current version.
        for (let chain = 0; chain < 10; chain += 1) {
            rows.set(`c${String(chain)}`, { _id: `c${String(chain)}`, memory: "now", updatedAt: 1, userId: OWNER });
        }

        const ctx = {
            db: {
                get: async (_table: string, id: string) => {
                    reads += 1;

                    return rows.get(id) ?? null;
                },
                query: () => {
                    return {
                        withIndex: () => {
                            return {
                                first: async () => {
                                    queries += 1;

                                    return null;
                                },
                            };
                        },
                    };
                },
            },
        };
        const cache = successorCache(18);
        const paths = [];

        for (let chain = 0; chain < 10; chain += 1) {
            const row = { _id: `a${String(chain)}`, memory: "then", retiredAt: 10, retiredReason: "revised", supersededBy: `c${String(chain)}`, userId: OWNER };

            paths.push(await currentSuccessor(ctx as never, row as never, OWNER, cache));
        }

        // Each chain costs one link and one read per absorbing reason (five, none found): three chains fit in 18, and the
        // next is cut, not guessed.
        expect(reads + queries).toBeLessThanOrEqual(18);
        expect(paths.slice(0, 3).every((path) => path.current !== null && path.cut === undefined)).toBe(true);
        expect(paths.slice(3).every((path) => path.cut === true)).toBe(true);
    });

    it("shows no secret the current version still holds", async () => {
        const next = await active("sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOp");
        const old = await retired("likes tea", 2000, { by: next, reason: "revised" });

        const { page } = await list();
        const [row] = page;

        expect(row?._id).toBe(old);
        expect(row?.successor).toBeUndefined();
    });

    it("ends a page where its link budget runs out, and the next page, with a fresh budget, lists the row it stopped at", async () => {
        // 40 rows, each five links from its own current version, spend the page's 200 before the one-link row after them.
        for (let chain = 0; chain < 40; chain += 1) {
            let by = await active(`fact ${String(chain)} now`);

            for (let link = 0; link < 4; link += 1) {
                by = await retired(`fact ${String(chain)} link ${String(link)}`, 100 + chain * 4 + link, { by, reason: "revised" });
            }

            await retired(`fact ${String(chain)} first`, 10_000 - chain, { by, reason: "revised" });
        }

        const current = await active("last fact now");
        const row = await retired("last fact first", 5000, { by: current, reason: "revised" });
        const first = await list(OWNER, null, 50);

        // The budget ran out before the page was full: it ends early, with more to come.
        expect(first.page.length).toBeLessThan(50);
        expect(first.isDone).toBe(false);

        const seen: string[] = first.page.map((entry) => entry._id);
        let cursor = first.continueCursor;
        let done = first.isDone;

        for (let page = 0; page < 20 && !done; page += 1) {
            const next = await list(OWNER, cursor, 50);

            // Every page moves on.
            expect(next.continueCursor).not.toBe(cursor);
            seen.push(...next.page.map((entry) => entry._id));
            cursor = next.continueCursor;
            done = next.isDone;
        }

        // Paged to the end, every retired row is listed exactly once, the one-link row among them, with its swap.
        expect(done).toBe(true);
        expect(seen).toHaveLength(201);
        expect(new Set(seen).size).toBe(201);
        expect(seen).toContain(row);

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: row } as never);

        expect(await rowOf(current)).toMatchObject({ retiredReason: "brought_back_over", supersededBy: row });
    });

    it("saves nothing of a compression when a source was brought back while it was written", async () => {
        const old = await retired("likes tea", 2000, { by: await active("likes hot drinks"), reason: "compressed" });
        const other = await active("likes coffee");

        await as(OWNER).mutation(bringBackMemory as never, { memoryId: old } as never);

        const saved = (await run(
            async (ctx) =>
                await ctx.runMutation(
                    saveMemoryBatch as never,
                    { compressedFrom: [old, other], memories: [{ memory: "likes hot drinks", type: "preference", userId: OWNER }] } as never,
                ),
        )) as (string | null)[];

        const [restored, untouched] = await Promise.all([rowOf(old), rowOf(other)]);

        expect(saved).toStrictEqual([null]);
        expect(restored?.supersededBy).toBeUndefined();
        expect(untouched?.supersededBy).toBeUndefined();
    });

    it("refuses another user's row, a deleted id and an active row", async () => {
        const theirs = await retired("their fact", 2000, { userId: OTHER });
        const gone = await retired("deleted fact", 2000);
        const current = await active("current fact");

        await run(async (ctx) => {
            await ctx.db.delete("memories", gone);
        });

        // Row-level security hides another user's row, so it reads as not there at all.
        await expect(as(OWNER).mutation(bringBackMemory as never, { memoryId: theirs } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(OWNER).mutation(bringBackMemory as never, { memoryId: gone } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(OWNER).mutation(bringBackMemory as never, { memoryId: current } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
        const untouched = await rowOf(theirs);

        expect(untouched?.supersededBy).toBe(theirs);
        expect(reembedJobs()).toHaveLength(0);
    });
});
