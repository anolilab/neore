/**
 * The backfill of rows that outlived their parent on a user's shard: it counts until its switch is on, reads a parent from the primary and again
 * before a cascade, never takes an unreadable parent for an absent one, leaves a row younger than a day, reads its switch at every page, writes its
 * marker only after a pass that found nothing and skipped nothing, and goes through the census a few shards at a time.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import schema from "../schema";
import { claimRow } from "./claim-once";
import { dispatchOrphanBackfill, ORPHAN_KIND_NAMES, reportShardPass, SHARDS_PER_RUN, sweepOrphansOfShard } from "./orphan-backfill";
import { runInShard } from "./shard-context";

const { error, info, warn } = vi.hoisted(() => {
    return { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
});

vi.mock("./logger", async (importOriginal) => {
    const original = await importOriginal<typeof import("./logger")>();

    return {
        ...original,
        logger: {
            ...original.logger,
            scope: () => {
                return { debug: () => undefined, error, info, warn };
            },
        },
    };
});

type Handler = { handler: (context: object, args: object) => Promise<null> };

const { handler: passHandler } = sweepOrphansOfShard as unknown as Handler;
const { handler: dispatchHandler } = dispatchOrphanBackfill as unknown as Handler;
const { handler: reportHandler } = reportShardPass as unknown as Handler;

const DAY_MS = 24 * 3_600_000;
const SHARD = "user-1";
const REPORT = "lib_orphan_backfill:reportShardPass";

type Context = Record<string, any> & { db: Record<string, any> };

let harness: ReturnType<typeof lunoraTest>;
let now: number;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    now = Date.now() + 30 * DAY_MS;
    jobsQueueMessages.length = 0;
    info.mockClear();
    warn.mockClear();
    error.mockClear();
    vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "");
});

afterEach(() => {
    harness.close();
    vi.unstubAllEnvs();
});

const run = async <T>(callback: (ctx: Context) => Promise<T>): Promise<T> => await harness.run(callback as never);

interface Scheduled {
    args: Record<string, any>;
    shard?: string;
}

/** A context whose scheduler records what it is asked, as the queue would deliver it later. */
const withScheduler = (ctx: Context, scheduled: Scheduled[], at: number = now): Context => {
    return {
        ...ctx,
        now: at,
        scheduler: {
            runAfter: async (_delay: number, _target: unknown, args: Record<string, any>, options?: { shardKey?: string }) => {
                scheduled.push({ args, ...(options?.shardKey !== undefined && { shard: options.shardKey }) });
            },
        },
    };
};

/** Every page of one shard's pass, each as the shard's scheduler would deliver it. Returns the report the pass sent to the root, if any. */
const passOnShard = async (
    stage: "count" | "delete",
    options: { at?: number; beforeCall?: (index: number) => Promise<void>; wrap?: (ctx: Context) => Context } = {},
): Promise<Record<string, any> | undefined> => {
    let queue: Record<string, any>[] = [{ censusRow: "census-1", round: 0, shard: SHARD, stage }];

    for (let guard = 0; queue.length > 0 && guard < 500; guard += 1) {
        const [first, ...rest] = queue;
        const scheduled: Scheduled[] = [];

        await options.beforeCall?.(guard);

        await runInShard(SHARD, async () => {
            await run(async (ctx) => {
                const base = withScheduler(ctx, scheduled, options.at);

                await passHandler(options.wrap ? options.wrap(base) : base, first as object);
            });
        });

        queue = [...rest, ...scheduled.map((entry) => entry.args)];
    }

    return reports().at(-1);
};

const reports = (): Record<string, any>[] =>
    jobsQueueMessages.filter((message) => message.body.functionPath === REPORT).map((message) => message.body.args as Record<string, any>);

const seedLink = async (threadId: string, extra: Record<string, unknown> = {}): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("knowledgeCollectionLinks", { addedAt: 1, collectionId: "collection-1", threadId, userId: SHARD, ...extra });
    });
};

const seedThread = async (): Promise<string> => await run(async (ctx) => (await ctx.db.insert("threads", { status: "active", userId: SHARD })) as string);

const links = async (): Promise<number> =>
    await run(async (ctx) => {
        const { page } = await ctx.db.knowledgeCollectionLinks.findMany({ where: {} });

        return page.length;
    });

const marker = async (stage: string) => await run(async (ctx) => await claimRow(ctx as never, "orphan-backfill-marker", stage));

describe("a pass over one shard", () => {
    it("only counts while its switch is off, per kind, and says what it found", async () => {
        const live = await seedThread();

        await seedLink(live);
        await seedLink("thread-gone");
        await seedLink("thread-gone-too");

        const sent = await passOnShard("count");

        expect(await links()).toBe(3);
        expect(sent).toMatchObject({ done: true, stage: "count" });
        expect(sent?.["counts"]["knowledgeCollectionLinks"]).toMatchObject({ examined: 3, orphans: 2, skipped: 0 });
        expect(Object.keys(sent?.["counts"]["knowledgeCollectionLinks"]).toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
            "examined",
            "newest",
            "oldest",
            "orphans",
            "skipped",
        ]);
        // A counting pass writes no marker: the next round walks every kind again, so the counts of one day can be set against the next.
        expect(await marker("count")).toBeNull();
    });

    it("deletes with the switch on: what hangs on an absent parent goes, what hangs on a present one stays, and the marker comes after a pass that found nothing", async () => {
        vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");

        const live = await seedThread();

        await seedLink(live);
        await seedLink("thread-gone");

        const sent = await passOnShard("delete");

        expect(await links()).toBe(1);
        expect(sent).toMatchObject({ done: true, passes: 2, stage: "delete" });
        expect(sent?.["counts"]["knowledgeCollectionLinks"]).toMatchObject({ orphans: 1 });
        const deleted = await marker("delete");

        expect(deleted?.result).toBe("done");
    });

    it("leaves a row younger than a day, whatever its parent looks like", async () => {
        vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");
        await seedLink("thread-gone");

        const sent = await passOnShard("delete", { at: Date.now() });

        expect(await links()).toBe(1);
        expect(sent?.["counts"]["knowledgeCollectionLinks"]).toMatchObject({ orphans: 0 });
    });

    describe("a parent that cannot be read", () => {
        const unreadable =
            (reads: "all" | "second") =>
            (ctx: Context): Context => {
                let calls = 0;
                const db = Object.create(ctx.db, {
                    get: {
                        value: async (table: string, id: string) => {
                            calls += 1;

                            if (table === "threads" && (reads === "all" || calls === 2)) {
                                throw new Error("the shard timed out");
                            }

                            return await ctx.db.get(table, id);
                        },
                    },
                });

                return { ...ctx, db };
            };

        it("is not an absent one: the rows stay, are counted as skipped, and no marker is written", async () => {
            vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");
            await seedLink("thread-gone");

            const sent = await passOnShard("delete", { wrap: unreadable("all") });

            expect(await links()).toBe(1);
            expect(sent).toMatchObject({ done: false });
            expect(sent?.["counts"]["knowledgeCollectionLinks"]).toMatchObject({ orphans: 0, skipped: 1 });
            expect(await marker("delete")).toBeNull();
            expect(error).toHaveBeenCalled();
        });

        it("is read again before a cascade, and a second read that fails counts as skipped too", async () => {
            vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");
            await seedLink("thread-gone");

            const sent = await passOnShard("delete", { wrap: unreadable("second") });

            expect(await links()).toBe(1);
            expect(sent?.["counts"]["knowledgeCollectionLinks"]).toMatchObject({ orphans: 1, skipped: 1 });
            expect(sent).toMatchObject({ done: false });
            expect(await marker("delete")).toBeNull();
        });

        it("keeps the rows of a parent that appears between the page and the cascade", async () => {
            vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");
            await seedLink("thread-gone");

            const appearing = (ctx: Context): Context => {
                let calls = 0;
                const db = Object.create(ctx.db, {
                    get: {
                        value: async (table: string, id: string) => {
                            calls += 1;

                            // The page says it is absent; by the second look the parent is there.
                            return table === "threads" && calls >= 2 ? { _id: id, status: "active" } : await ctx.db.get(table, id);
                        },
                    },
                });

                return { ...ctx, db };
            };

            await passOnShard("delete", { wrap: appearing });

            expect(await links()).toBe(1);
        });
    });

    it("reads its switch at every page: a deleting pass stops, and says so, once the switch is off", async () => {
        vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");
        await seedLink("thread-gone");

        const first: Scheduled[] = [];

        await runInShard(SHARD, async () => {
            await run(async (ctx) => await passHandler(withScheduler(ctx, first), { censusRow: "census-1", round: 0, shard: SHARD, stage: "delete" }));
        });

        vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "");

        await runInShard(SHARD, async () => {
            await run(async (ctx) => await passHandler(withScheduler(ctx, []), first[0]?.args as object));
        });

        expect(await links()).toBe(1);
        expect(reports().at(-1)).toMatchObject({ done: false, stopped: true });
    });

    it("leaves a shard with an erasure or a merge in flight whole, and does not mark it done", async () => {
        vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");
        await seedLink("thread-gone");
        await run(async (ctx) => {
            await ctx.db.insert("accountMoves", { createdAt: now - 60_000, kind: "merging", userId: SHARD });
        });

        const sent = await passOnShard("delete");

        expect(await links()).toBe(1);
        expect(sent).toMatchObject({ done: false });
        expect(sent?.["counts"]["shardBusy"]).toMatchObject({ skipped: 1 });
        expect(await marker("delete")).toBeNull();
    });

    describe("which markers keep a shard busy", () => {
        const markerOf = async (kind: "erasing" | "importing" | "merging", ageMs: number): Promise<void> => {
            await run(async (ctx) => {
                await ctx.db.insert("accountMoves", { createdAt: Date.now() - ageMs, kind, userId: SHARD });
            });
        };

        it.each([
            ["a merge given up long ago", "merging", 3 * 3_600_000, false],
            ["an import given up long ago", "importing", 3 * 3_600_000, false],
            ["a merge in progress", "merging", 60_000, true],
            ["an import in progress", "importing", 60_000, true],
            ["an erasure, whatever its age", "erasing", 30 * 24 * 3_600_000, true],
        ] as const)("%s", async (_name, kind, ageMs, busy) => {
            await seedLink("thread-gone");
            await markerOf(kind, ageMs);

            const sent = await passOnShard("count", { at: Date.now() });

            expect(sent?.["counts"]["shardBusy"] !== undefined).toBe(busy);
        });
    });

    describe("a marker of an erasure or a merge written while a deleting pass runs", () => {
        const mark = async (): Promise<void> => {
            await run(async (ctx) => {
                await ctx.db.insert("accountMoves", { createdAt: now - 60_000, kind: "importing", userId: SHARD });
            });
        };

        it("stops the pass before its next cascade, between two pages", async () => {
            vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");

            for (let index = 0; index < 60; index += 1) {
                await seedLink(`thread-gone-${String(index)}`);
            }

            // Call 0 starts the pass, 1 is the first page of the first kind that has rows, and so on: the marker comes before the fourth call.
            const sent = await passOnShard("delete", { beforeCall: async (index) => (index === 4 ? await mark() : undefined) });

            expect(sent).toMatchObject({ done: false });
            expect(sent?.["counts"]["shardBusy"]).toMatchObject({ skipped: 1 });
            expect(await links()).toBeGreaterThan(0);
            expect(await marker("delete")).toBeNull();
        });

        it("stops a second pass before its first cascade", async () => {
            vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");
            await seedLink("thread-gone");
            await seedLink("thread-gone-too");

            // Pass 1 is the start, a page of each kind and the end (kinds + 2 calls); pass 2 starts after that.
            const sent = await passOnShard("delete", { beforeCall: async (index) => (index === ORPHAN_KIND_NAMES.length + 2 ? await mark() : undefined) });

            expect(sent).toMatchObject({ done: false });
            expect(sent?.["counts"]["shardBusy"]).toMatchObject({ skipped: 1 });
            expect(await marker("delete")).toBeNull();
        });
    });

    it("walks every kind in every counting round, and only the periodic kinds once a deleting shard has its marker", async () => {
        await seedLink("thread-gone");

        const firstCount = await passOnShard("count");
        const secondCount = await passOnShard("count");

        expect(Object.keys(secondCount?.["counts"] ?? {})).toStrictEqual(Object.keys(firstCount?.["counts"] ?? {}));
        expect(Object.keys(secondCount?.["counts"] ?? {})).toContain("knowledgeCollectionLinks");

        vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");
        await passOnShard("delete");
        jobsQueueMessages.length = 0;
        await run(async (ctx) => {
            await ctx.db.insert("workflowVersions", { projectId: "project-gone", userId: SHARD });
        });

        const sent = await passOnShard("delete");

        expect(Object.keys(sent?.["counts"] ?? {})).toStrictEqual(["workflowVersions"]);
        expect(sent?.["counts"]["workflowVersions"]).toMatchObject({ orphans: 1 });
    });
});

describe("the walk over the census", () => {
    const seedCensus = async (count: number): Promise<void> => {
        await run(async (ctx) => {
            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert("shardActivity", { lastActiveAt: 1000 + index, shardKey: `user-${String(index)}` });
            }
        });
    };

    const dispatchOnce = async (at: number = now): Promise<Scheduled[]> => {
        const scheduled: Scheduled[] = [];

        await run(async (ctx) => await dispatchHandler(withScheduler(ctx, scheduled, at), {}));

        return scheduled;
    };

    const reportFor = async (shard: string, round: number, stage: "count" | "delete" = "count"): Promise<void> => {
        await run(async (ctx) => {
            await reportHandler(ctx, {
                censusRow: shard,
                counts: { knowledgeCollectionLinks: { examined: 1, orphans: 0, skipped: 0 } },
                done: true,
                passes: 1,
                round,
                shard,
                stage,
            });
        });
    };

    it("sends a shard once although its activity moves it while the round runs, and the round closes with every shard reported", async () => {
        await seedCensus(25);

        const sent = [...(await dispatchOnce())];

        // A person of the first shard does something: `noteShardActivity` moves its row to the end of the order of `lastActiveAt`.
        await run(async (ctx) => {
            const { page } = await ctx.db.shardActivity.findMany({ where: { shardKey: "user-0" } });

            await ctx.db.patch("shardActivity", page[0]._id, { lastActiveAt: Date.now() + 1000 });
        });

        for (let index = 0; index < 4; index += 1) {
            sent.push(...(await dispatchOnce()));
        }

        const keys = sent.map((entry) => entry.shard ?? "");

        expect(keys).toHaveLength(25);
        expect(new Set(keys).size).toBe(25);

        for (const key of keys) {
            await reportFor(key, 0);
        }

        await dispatchOnce();

        expect(info).toHaveBeenCalledWith(
            "An orphan backfill round finished",
            expect.objectContaining({ notDone: 0, reported: 25, shards: 25, stage: "count" }),
        );
    });

    it("sends a shard that is twice in the census twice, and counts each pass: reported still reaches dispatched", async () => {
        await run(async (ctx) => {
            await ctx.db.insert("shardActivity", { lastActiveAt: 1, shardKey: "user-0" });
            await ctx.db.insert("shardActivity", { lastActiveAt: 2, shardKey: "user-0" });
        });

        const sent = await dispatchOnce();

        expect(sent.map((entry) => entry.shard)).toStrictEqual(["user-0", "user-0"]);

        for (const entry of sent) {
            await reportHandler(await run(async (ctx) => ctx), {
                censusRow: entry.args["censusRow"],
                counts: { knowledgeCollectionLinks: { examined: 1, orphans: 0, skipped: 0 } },
                done: true,
                passes: 1,
                round: 0,
                shard: "user-0",
                stage: "count",
            });
        }

        await dispatchOnce();

        expect(info).toHaveBeenCalledWith("An orphan backfill round finished", expect.objectContaining({ notDone: 0, reported: 2, shards: 2 }));
    });

    it("reports a census row that is not a user's shard, so the round still counts it", async () => {
        const scheduled: Scheduled[] = [];

        // Outside any shard, as a `__root__` row would be.
        await run(async (ctx) => await passHandler(withScheduler(ctx, scheduled), { censusRow: "census-root", round: 0, shard: "__root__", stage: "count" }));

        expect(reports().at(-1)).toMatchObject({ censusRow: "census-root", done: false, shard: "__root__" });
        expect(reports().at(-1)?.["counts"]["notAUserShard"]).toMatchObject({ skipped: 1 });
    });

    it("starts a counting round a day after the last for the first three rounds, and a week after that", async () => {
        await seedCensus(1);

        const hour = 3_600_000;
        let at = now;

        // Round 0 starts now; each of the first three closes and the next starts a day and an hour later.
        expect(await dispatchOnce(at)).toHaveLength(1);

        for (let round = 0; round < 3; round += 1) {
            await reportFor("user-0", round);
            await dispatchOnce(at);

            expect(await dispatchOnce(at + 12 * hour)).toHaveLength(0);

            at += 25 * hour;

            expect(await dispatchOnce(at)).toHaveLength(1);
        }

        // Round 3 is the fourth: a week.
        await reportFor("user-0", 3);
        await dispatchOnce(at);

        expect(await dispatchOnce(at + 25 * hour)).toHaveLength(0);
        expect(await dispatchOnce(at + 8 * DAY_MS)).toHaveLength(1);
    });

    it("paces a counting round by its number alone: a shard that was busy in the fourth does not bring the next round a day on", async () => {
        await seedCensus(1);

        const hour = 3_600_000;
        let at = now;

        for (let round = 0; round < 3; round += 1) {
            await dispatchOnce(at);
            await reportFor("user-0", round);
            await dispatchOnce(at);
            at += 25 * hour;
        }

        await dispatchOnce(at);
        await run(async (ctx) => {
            await reportHandler(ctx, {
                censusRow: "user-0",
                counts: { shardBusy: { examined: 0, orphans: 0, skipped: 1 } },
                done: false,
                passes: 1,
                round: 3,
                shard: "user-0",
                stage: "count",
            });
        });
        await dispatchOnce(at);

        expect(await dispatchOnce(at + 25 * hour)).toHaveLength(0);
    });

    it("sends a bounded number of shards a run, the dormant ones too, each once", async () => {
        await seedCensus(25);

        const first = await dispatchOnce();
        const second = await dispatchOnce();
        const third = await dispatchOnce();
        const fourth = await dispatchOnce();

        expect([first.length, second.length, third.length, fourth.length]).toStrictEqual([SHARDS_PER_RUN, SHARDS_PER_RUN, 5, 0]);
        expect(new Set([...first, ...second, ...third].map((entry) => entry.shard)).size).toBe(25);
        expect(first[0]?.args).toMatchObject({ round: 0, stage: "count" });
    });

    it("logs the totals of a round once every shard has reported, and waits a day before the next counting round", async () => {
        await seedCensus(2);
        await dispatchOnce();

        for (const shard of ["user-0", "user-1"]) {
            await run(async (ctx) => {
                await reportHandler(ctx, {
                    censusRow: shard,
                    counts: { knowledgeCollectionLinks: { examined: 5, newest: now - 20 * DAY_MS, oldest: now - 40 * DAY_MS, orphans: 2, skipped: 0 } },
                    done: true,
                    passes: 1,
                    round: 0,
                    shard,
                    stage: "count",
                });
            });
        }

        // Delivered twice, counted once.
        await run(async (ctx) => {
            await reportHandler(ctx, {
                censusRow: "user-0",
                counts: { knowledgeCollectionLinks: { examined: 5, orphans: 2, skipped: 0 } },
                done: true,
                passes: 1,
                round: 0,
                shard: "user-0",
                stage: "count",
            });
        });

        await dispatchOnce();

        expect(info).toHaveBeenCalledWith(
            "An orphan sweep counted a table",
            expect.objectContaining({ examined: 10, orphans: 4, table: "knowledgeCollectionLinks" }),
        );
        expect(info).toHaveBeenCalledWith("An orphan backfill round finished", expect.objectContaining({ notDone: 0, reported: 2, shards: 2, stage: "count" }));
        expect(await dispatchOnce(now + 12 * 3_600_000)).toHaveLength(0);
        expect(await dispatchOnce(now + 25 * 3_600_000)).toHaveLength(2);
    });

    it("keeps a stage of its own: with the switch on, a deleting round starts although the counting one is done", async () => {
        await seedCensus(1);
        await dispatchOnce();

        vi.stubEnv("ORPHAN_ROWS_SWEEP_DELETE", "true");

        const scheduled = await dispatchOnce();

        expect(scheduled[0]?.args).toMatchObject({ round: 0, stage: "delete" });
    });
});
