/// <reference types="node" />

/**
 * `UsageAggregator` against a real SQLite database with the gateway's migrated schema.
 * The mock D1 never evaluates a predicate, so it cannot tell a wrong `WHERE`, `GROUP BY`
 * or join from a right one — and the SQL is this module's whole contract.
 *
 * `usage_log.created_at` is stored the way production writes it: SQLite's
 * `datetime('now')`, i.e. `YYYY-MM-DD HH:MM:SS` in UTC. The clock is fixed to NOW.
 */
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { d1FromSqlite, migratedDatabase } from "../__tests__/helpers/sqlite-d1.js";
import type { AppEnv } from "../env.js";
import { sumByDay, UsageAggregator } from "./aggregator.js";

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);

/** `YYYY-MM-DD` of the UTC day `daysAgo` days before NOW. */
const dayOf = (daysAgo: number): string => new Date(NOW - daysAgo * 86_400_000).toISOString().slice(0, 10);

/** A `created_at` value in production's format. */
const at = (daysAgo: number, time = "12:00:00"): string => `${dayOf(daysAgo)} ${time}`;

interface LogRow {
    completion?: number;
    cost?: number;
    createdAt: string;
    error?: string;
    latency?: number;
    model?: string;
    orgId?: string;
    prompt?: number;
    user?: string;
}

const t = { nextId: 0 } as { aggregator: UsageAggregator; db: DatabaseSync; nextId: number };

const log = (...rows: LogRow[]): void => {
    const insert = t.db.prepare(
        `INSERT INTO usage_log (id, request_id, user_id, org_id, model_id, provider, model_api_id, prompt_tokens, completion_tokens, cost_microdollars, latency_ms, error_code, created_at)
         VALUES (?, ?, ?, ?, ?, 'provider', 'model-api', ?, ?, ?, ?, ?, ?)`,
    );

    for (const row of rows) {
        t.nextId += 1;
        insert.run(
            `id-${t.nextId}`,
            `req-${t.nextId}`,
            row.user ?? "user-1",
            row.orgId ?? null,
            row.model ?? "model-a",
            row.prompt ?? 0,
            row.completion ?? 0,
            row.cost ?? 0,
            row.latency ?? 0,
            row.error ?? null,
            row.createdAt,
        );
    }
};

const daily = () =>
    t.db
        .prepare(
            `SELECT user_id, org_id, model_id, date, request_count, prompt_tokens, completion_tokens, total_cost_microdollars, avg_latency_ms, error_count
             FROM usage_daily ORDER BY user_id, org_id, model_id, date`,
        )
        .all();

const remainingLogs = (): number => (t.db.prepare("SELECT COUNT(*) AS n FROM usage_log").get() as { n: number }).n;

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    t.db = migratedDatabase();
    t.aggregator = new UsageAggregator({ USAGE_DB: d1FromSqlite(t.db) } as AppEnv);
    t.nextId = 0;
});

afterEach(() => {
    vi.useRealTimers();
});

describe("UsageAggregator.getUserUsage", () => {
    it("sums requests, tokens and cost per model, and in total", async () => {
        log(
            { completion: 50, cost: 1000, createdAt: at(1), model: "model-a", prompt: 100 },
            { completion: 25, cost: 500, createdAt: at(2), model: "model-a", prompt: 10 },
            { completion: 7, cost: 90, createdAt: at(3), model: "model-b", prompt: 3 },
        );

        expect(await t.aggregator.getUserUsage("user-1")).toEqual({
            byModel: {
                "model-a": { cost: 1500, requests: 2, tokens: 185 },
                "model-b": { cost: 90, requests: 1, tokens: 10 },
            },
            period: "30d",
            totalCompletionTokens: 82,
            totalCostMicrodollars: 1590,
            totalPromptTokens: 113,
            totalRequests: 3,
        });
    });

    it("counts a failed call as a request, with the tokens and cost it logged", async () => {
        log({ completion: 0, cost: 0, createdAt: at(1), error: "provider_error", prompt: 40 });

        expect(await t.aggregator.getUserUsage("user-1")).toMatchObject({
            byModel: { "model-a": { cost: 0, requests: 1, tokens: 40 } },
            totalRequests: 1,
        });
    });

    it("leaves other users' usage out", async () => {
        log({ cost: 100, createdAt: at(1), prompt: 1 }, { cost: 9999, createdAt: at(1), prompt: 999, user: "user-2" });

        expect(await t.aggregator.getUserUsage("user-1")).toMatchObject({ totalCostMicrodollars: 100, totalPromptTokens: 1, totalRequests: 1 });
    });

    it.each([
        { days: 7, expected: 1, period: "7d" },
        { days: 30, expected: 2, period: "30d" },
        { days: 90, expected: 3, period: "90d" },
    ])("reads only the last $days days and labels the period $period", async ({ days, expected, period }) => {
        log({ createdAt: at(3) }, { createdAt: at(20) }, { createdAt: at(60) }, { createdAt: at(120) });

        const usage = await t.aggregator.getUserUsage("user-1", days);

        // Rows at 3, 20 and 60 days against 7/30/90: one, two, three inside (120 is always out).
        expect(usage.totalRequests).toBe(expected);
        expect(usage.period).toBe(period);
    });

    it("reports an empty summary for a user with no usage", async () => {
        log({ createdAt: at(120) });

        expect(await t.aggregator.getUserUsage("user-1")).toEqual({
            byModel: {},
            period: "30d",
            totalCompletionTokens: 0,
            totalCostMicrodollars: 0,
            totalPromptTokens: 0,
            totalRequests: 0,
        });
    });

    // `created_at` is `YYYY-MM-DD HH:MM:SS`, so the window start must be in that format too: as an
    // ISO string (`T`) it would sort after every row on the cutoff's own date.
    it("includes a row logged later on the cutoff day, inside the window", async () => {
        // NOW is 12:00 on the 19th; a 30-day window starts 12:00 on the 19th of the previous month.
        log({ createdAt: at(30, "18:00:00") });

        const summary = await t.aggregator.getUserUsage("user-1", 30);

        expect(summary.totalRequests).toBe(1);
    });
});

describe("UsageAggregator.getUserUsageInRanges", () => {
    const berlin = (day: number) => {
        return { from: Date.UTC(2026, 9, day - 1, 22), name: `2026-10-${String(day)}`, to: Date.UTC(2026, 9, day, 22) };
    };

    it("files a call under the range it falls in, from its first second to its last", async () => {
        log(
            { cost: 1, createdAt: "2026-10-17 21:59:59" },
            { cost: 2, createdAt: "2026-10-17 22:00:00" },
            { cost: 4, createdAt: "2026-10-18 21:59:59", prompt: 10 },
            { cost: 8, createdAt: "2026-10-18 22:00:00", model: "model-b" },
            { cost: 16, createdAt: "2026-10-18 23:00:00", user: "user-2" },
        );

        expect(await t.aggregator.getUserUsageInRanges("user-1", [berlin(18), berlin(19)])).toEqual([
            { completionTokens: 0, costMicrodollars: 6, date: "2026-10-18", modelId: "model-a", promptTokens: 10, requestCount: 2 },
            { completionTokens: 0, costMicrodollars: 8, date: "2026-10-19", modelId: "model-b", promptTokens: 0, requestCount: 1 },
        ]);
    });

    it("answers 91 ranges in one read", async () => {
        log({ cost: 5, createdAt: at(1) });

        const ranges = Array.from({ length: 91 }, (_, index) => {
            return { from: NOW - (index + 1) * 86_400_000, name: `r${String(index)}`, to: NOW - index * 86_400_000 };
        });

        expect(await t.aggregator.getUserUsageInRanges("user-1", ranges)).toMatchObject([{ costMicrodollars: 5, date: "r0" }]);
    });
});

describe("UsageAggregator.materializeDailyAggregates", () => {
    it("rolls one day's calls up per user, org and model", async () => {
        const day = dayOf(1);

        log(
            { completion: 20, cost: 300, createdAt: `${day} 01:00:00`, latency: 100, prompt: 10 },
            { completion: 40, cost: 500, createdAt: `${day} 23:59:59`, error: "timeout", latency: 300, prompt: 30 },
            { createdAt: `${day} 10:00:00`, latency: 50, model: "model-b" },
        );

        await t.aggregator.materializeDailyAggregates(day);

        expect(daily()).toEqual([
            expect.objectContaining({
                avg_latency_ms: 200,
                completion_tokens: 60,
                date: day,
                error_count: 1,
                model_id: "model-a",
                org_id: "",
                prompt_tokens: 40,
                request_count: 2,
                total_cost_microdollars: 800,
                user_id: "user-1",
            }),
            expect.objectContaining({ date: day, error_count: 0, model_id: "model-b", request_count: 1 }),
        ]);
    });

    it("rolls up only the requested day", async () => {
        log({ createdAt: `${dayOf(2)} 23:59:59` }, { createdAt: `${dayOf(1)} 12:00:00` }, { createdAt: `${dayOf(0)} 00:00:00` });

        await t.aggregator.materializeDailyAggregates(dayOf(1));

        expect(daily()).toEqual([expect.objectContaining({ date: dayOf(1), request_count: 1 })]);
    });

    it("defaults to today, in UTC", async () => {
        log({ createdAt: `${dayOf(0)} 08:00:00` }, { createdAt: `${dayOf(1)} 08:00:00` });

        await t.aggregator.materializeDailyAggregates();

        expect(daily()).toEqual([expect.objectContaining({ date: dayOf(0), request_count: 1 })]);
    });

    it("keeps each organisation, and a user with no organisation, in its own row", async () => {
        const createdAt = `${dayOf(1)} 09:00:00`;

        log({ createdAt, orgId: "org-1" }, { createdAt, orgId: "org-2" }, { createdAt }, { createdAt, user: "user-2" });

        await t.aggregator.materializeDailyAggregates(dayOf(1));

        expect(daily().map((row) => [row["user_id"], row["org_id"], row["request_count"]])).toEqual([
            ["user-1", "", 1],
            ["user-1", "org-1", 1],
            ["user-1", "org-2", 1],
            ["user-2", "", 1],
        ]);
    });

    it("writes nothing for a day without calls", async () => {
        log({ createdAt: at(5) });

        await t.aggregator.materializeDailyAggregates(dayOf(1));

        expect(daily()).toEqual([]);
    });

    it("can be re-run for a day: the row is replaced with the new totals, not doubled", async () => {
        const day = dayOf(1);

        log({ cost: 100, createdAt: `${day} 09:00:00` });
        await t.aggregator.materializeDailyAggregates(day);
        await t.aggregator.materializeDailyAggregates(day);

        expect(daily()).toEqual([expect.objectContaining({ request_count: 1, total_cost_microdollars: 100 })]);

        log({ cost: 50, createdAt: `${day} 10:00:00` });
        await t.aggregator.materializeDailyAggregates(day);

        expect(daily()).toEqual([expect.objectContaining({ request_count: 2, total_cost_microdollars: 150 })]);
    });
});

describe("UsageAggregator.cleanupOldUsageLogs", () => {
    /** Log a call on `daysAgo`, and materialize that day unless told not to. */
    const aged = async (daysAgo: number, options: { aggregate?: boolean; count?: number; user?: string } = {}) => {
        const rows = Array.from({ length: options.count ?? 1 }, (_, index) => {
            return { createdAt: at(daysAgo, `10:00:${String(index).padStart(2, "0")}`), user: options.user ?? "user-1" };
        });

        log(...rows);

        if (options.aggregate !== false) {
            await t.aggregator.materializeDailyAggregates(dayOf(daysAgo));
        }
    };

    it("deletes aggregated rows older than the retention window and keeps the rest", async () => {
        await aged(120, { count: 3 });
        await aged(100);
        await aged(10, { count: 2 });

        expect(await t.aggregator.cleanupOldUsageLogs()).toBe(4);
        expect(remainingLogs()).toBe(2);
    });

    it("keeps the aggregates it deletes the raw rows behind", async () => {
        await aged(120, { count: 3 });

        await t.aggregator.cleanupOldUsageLogs();

        expect(daily()).toEqual([expect.objectContaining({ date: dayOf(120), request_count: 3 })]);
    });

    it("never deletes a row that has not been aggregated", async () => {
        await aged(120, { aggregate: false, count: 2 });

        expect(await t.aggregator.cleanupOldUsageLogs()).toBe(0);
        expect(remainingLogs()).toBe(2);
    });

    it("only deletes a row once its own user, model and day are aggregated", async () => {
        const day = dayOf(120);

        log({ createdAt: `${day} 10:00:00` }, { createdAt: `${day} 10:00:01`, model: "model-b" }, { createdAt: `${day} 10:00:02`, user: "user-2" });
        t.db.prepare("INSERT INTO usage_daily (user_id, org_id, model_id, date) VALUES ('user-1', '', 'model-a', ?)").run(day);

        expect(await t.aggregator.cleanupOldUsageLogs()).toBe(1);
        expect(remainingLogs()).toBe(2);
    });

    it("covers a whole day: a row at 23:59:59 goes, the first row of the next day stays until that day is aggregated", async () => {
        const day = dayOf(120);

        log({ createdAt: `${day} 23:59:59` }, { createdAt: `${dayOf(119)} 00:00:00` });
        await t.aggregator.materializeDailyAggregates(day);

        expect(await t.aggregator.cleanupOldUsageLogs()).toBe(1);
        expect(t.db.prepare("SELECT created_at FROM usage_log").all()).toEqual([{ created_at: `${dayOf(119)} 00:00:00` }]);
    });

    it("honours the retention argument and keeps the cutoff day itself", async () => {
        await aged(8);
        await aged(7);
        await aged(6);

        expect(await t.aggregator.cleanupOldUsageLogs(7)).toBe(1);
        expect(t.db.prepare("SELECT created_at FROM usage_log ORDER BY created_at").all()).toEqual([
            { created_at: at(7, "10:00:00") },
            { created_at: at(6, "10:00:00") },
        ]);
    });

    it.each([
        { batchSize: 2, rows: 5 },
        { batchSize: 2, rows: 4 },
        { batchSize: 5, rows: 5 },
        { batchSize: 1, rows: 3 },
        { batchSize: 10, rows: 3 },
    ])("deletes $rows rows in batches of $batchSize and reports the total", async ({ batchSize, rows }) => {
        await aged(120, { count: rows });

        expect(await t.aggregator.cleanupOldUsageLogs(90, batchSize)).toBe(rows);
        expect(remainingLogs()).toBe(0);
    });

    it("returns 0 and stops on an empty table", async () => {
        expect(await t.aggregator.cleanupOldUsageLogs()).toBe(0);
    });

    it("is idempotent", async () => {
        await aged(120, { count: 2 });

        expect(await t.aggregator.cleanupOldUsageLogs()).toBe(2);
        expect(await t.aggregator.cleanupOldUsageLogs()).toBe(0);
    });
});

// What the daily numbers can be built from. These pin the facts the per-day answer relies on.
describe("usage_daily and usage_log together", () => {
    it("the daily cron (00:05 UTC) sums the days that ended, whole, and leaves the one that has just begun", async () => {
        vi.setSystemTime(Date.UTC(2026, 9, 19, 0, 5, 0));

        log(
            { cost: 40, createdAt: "2026-10-16 12:00:00" },
            { cost: 9, createdAt: "2026-10-18 00:02:00" },
            { cost: 700, createdAt: "2026-10-18 23:30:00" },
            { cost: 5, createdAt: "2026-10-19 00:01:00" },
        );

        // As `index.ts` calls it, two nights in a row: a day summed again is replaced, not added.
        await t.aggregator.materializeFinishedDays();
        await t.aggregator.materializeFinishedDays();

        expect(daily().toSorted((first, second) => String(first["date"]).localeCompare(String(second["date"])))).toEqual([
            expect.objectContaining({ date: "2026-10-16", request_count: 1, total_cost_microdollars: 40 }),
            expect.objectContaining({ date: "2026-10-18", request_count: 2, total_cost_microdollars: 709 }),
        ]);
    });

    it("sums a day whole before its calls are deleted, whatever an earlier run wrote for it", async () => {
        const night = (day: number): void => {
            vi.setSystemTime(Date.UTC(2026, 9, day, 0, 5, 0));
        };

        night(19);
        // Day 90: one call in the first minutes, which an earlier job summed alone, and one it never saw.
        log({ cost: 9, createdAt: at(90, "00:02:00") }, { cost: 700, createdAt: at(90, "23:30:00") });

        const day = dayOf(90);

        await t.aggregator.materializeDailyAggregates(day);
        t.db.prepare("UPDATE usage_daily SET request_count = 1, total_cost_microdollars = 9").run();

        for (const date of [19, 20]) {
            night(date);
            await t.aggregator.materializeFinishedDays();
            await t.aggregator.cleanupOldUsageLogs();
        }

        expect(t.db.prepare("SELECT COUNT(*) AS n FROM usage_log").get()).toEqual({ n: 0 });
        expect(daily()).toEqual([expect.objectContaining({ date: day, request_count: 2, total_cost_microdollars: 709 })]);
    });

    it("finds a day's calls by index, not by reading the whole log", () => {
        const plan = t.db
            .prepare(
                "EXPLAIN QUERY PLAN SELECT user_id FROM usage_log WHERE created_at >= ? AND created_at < DATE(?, '+1 day') GROUP BY user_id, org_id, model_id",
            )
            .all("2026-10-18", "2026-10-18")
            .map((step) => String(step["detail"]));

        expect(plan).toContainEqual(expect.stringContaining("SEARCH usage_log USING INDEX idx_usage_log_created_at"));
    });

    it("keeps every raw row of the last 90 days, so a 90-day read sees every day, summed or not", async () => {
        log({ cost: 1, createdAt: at(89) }, { cost: 2, createdAt: at(45) }, { cost: 4, createdAt: at(1) });

        for (const daysAgo of [89, 45, 1]) {
            await t.aggregator.materializeDailyAggregates(dayOf(daysAgo));
        }

        await t.aggregator.cleanupOldUsageLogs();

        expect(await t.aggregator.getUserUsage("user-1", 90)).toMatchObject({ totalCostMicrodollars: 7, totalRequests: 3 });
    });

    it("misses a day only once its raw rows are past the 90 days", async () => {
        log({ cost: 1, createdAt: at(120) }, { cost: 4, createdAt: at(1) });
        await t.aggregator.materializeDailyAggregates(dayOf(120));
        await t.aggregator.cleanupOldUsageLogs();

        // The summed day is still in `usage_daily`, but no window `getUserUsage` can be asked for reaches it.
        expect(daily()).toEqual([expect.objectContaining({ date: dayOf(120), request_count: 1 })]);
        expect(await t.aggregator.getUserUsage("user-1", 90)).toMatchObject({ totalRequests: 1 });
    });

    it("returns no per-day breakdown", async () => {
        log({ cost: 1, createdAt: at(1) });

        expect(await t.aggregator.getUserUsage("user-1")).not.toHaveProperty("dailyBreakdown");
    });
});

describe("UsageAggregator.getUserDailyUsage", () => {
    it("gives requests, tokens and cost per day and model, oldest first", async () => {
        log(
            { completion: 5, cost: 10, createdAt: at(2, "23:59:59"), model: "model-b", prompt: 1 },
            { completion: 50, cost: 100, createdAt: at(1, "01:00:00"), model: "model-a", prompt: 500 },
            { completion: 25, cost: 200, createdAt: at(1, "20:00:00"), model: "model-a", prompt: 10 },
            { completion: 7, cost: 1, createdAt: at(1, "20:00:01"), model: "model-b", prompt: 3 },
        );

        expect(await t.aggregator.getUserDailyUsage("user-1")).toEqual([
            { completionTokens: 5, costMicrodollars: 10, date: dayOf(2), modelId: "model-b", promptTokens: 1, requestCount: 1 },
            { completionTokens: 75, costMicrodollars: 300, date: dayOf(1), modelId: "model-a", promptTokens: 510, requestCount: 2 },
            { completionTokens: 7, costMicrodollars: 1, date: dayOf(1), modelId: "model-b", promptTokens: 3, requestCount: 1 },
        ]);
    });

    it("adds up to the totals of getUserUsage for the same window, whatever usage_daily holds", async () => {
        log(
            { completion: 5, cost: 10, createdAt: at(89, "00:00:00"), model: "model-b", prompt: 1 },
            { completion: 50, cost: 100, createdAt: at(40), error: "timeout", prompt: 500 },
            { completion: 25, cost: 200, createdAt: at(40, "20:00:00"), orgId: "org-1", prompt: 10 },
            { completion: 7, cost: 1, createdAt: at(0, "11:00:00"), model: "model-c", prompt: 3 },
            { cost: 999, createdAt: at(10), user: "user-2" },
        );
        // A stale, partial roll-up of one day must change nothing.
        await t.aggregator.materializeDailyAggregates(dayOf(40));
        t.db.prepare("UPDATE usage_daily SET request_count = 1, total_cost_microdollars = 1").run();

        expect(await t.aggregator.getUserUsage("user-1", 90)).toMatchObject({
            byModel: { "model-a": { cost: 300, requests: 2, tokens: 585 } },
            totalCostMicrodollars: 311,
            totalRequests: 4,
        });

        for (const days of [7, 30, 90]) {
            const rows = await t.aggregator.getUserDailyUsage("user-1", days);
            const summary = await t.aggregator.getUserUsage("user-1", days);
            const sum = (pick: (row: (typeof rows)[number]) => number): number => rows.reduce((total, row) => total + pick(row), 0);

            expect(sum((row) => row.requestCount)).toBe(summary.totalRequests);
            expect(sum((row) => row.costMicrodollars)).toBe(summary.totalCostMicrodollars);
            expect(sum((row) => row.promptTokens)).toBe(summary.totalPromptTokens);
            expect(sum((row) => row.completionTokens)).toBe(summary.totalCompletionTokens);

            for (const [modelId, model] of Object.entries(summary.byModel)) {
                expect(rows.filter((row) => row.modelId === modelId).reduce((total, row) => total + row.costMicrodollars, 0)).toBe(model.cost);
            }
        }
    });

    it("reads the same window as getUserUsage", async () => {
        log({ createdAt: at(3) }, { createdAt: at(20) }, { createdAt: at(60) }, { createdAt: at(120) });

        expect(await t.aggregator.getUserDailyUsage("user-1", 7)).toHaveLength(1);
        expect(await t.aggregator.getUserDailyUsage("user-1", 30)).toHaveLength(2);
        expect(await t.aggregator.getUserDailyUsage("user-1", 90)).toHaveLength(3);
    });

    it("is empty for a person without usage", async () => {
        log({ createdAt: at(1), user: "user-2" });

        expect(await t.aggregator.getUserDailyUsage("user-1")).toEqual([]);
    });

    it("sums into per-day rows that match", async () => {
        log({ cost: 1, createdAt: at(2), prompt: 1 }, { cost: 2, createdAt: at(1), model: "model-b", prompt: 2 }, { cost: 4, createdAt: at(1), prompt: 4 });

        expect(sumByDay(await t.aggregator.getUserDailyUsage("user-1"))).toEqual([
            { completionTokens: 0, costMicrodollars: 1, date: dayOf(2), promptTokens: 1, requestCount: 1 },
            { completionTokens: 0, costMicrodollars: 6, date: dayOf(1), promptTokens: 6, requestCount: 2 },
        ]);
    });
});
