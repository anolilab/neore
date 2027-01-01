/**
 * Daily usage aggregation queries for the usage dashboard.
 */
import type { AppEnv } from "../env.js";
import { sqliteTime } from "../lib/sqlite-time.js";

export interface DailyUsage {
    avgLatencyMs: number;
    completionTokens: number;
    date: string;
    errorCount: number;
    modelId: string;
    orgId: string | null;
    promptTokens: number;
    requestCount: number;
    totalCostMicrodollars: number;
    userId: string;
}

export interface UsageSummary {
    byModel: Record<string, { cost: number; requests: number; tokens: number }>;
    period: string;
    totalCompletionTokens: number;
    totalCostMicrodollars: number;
    totalPromptTokens: number;
    totalRequests: number;
}

/** Days of raw calls kept in `usage_log`, before today. */
const RETENTION_DAYS = 90;

/** Named by the caller, from `from` (included) to `to` (not included), in epoch ms: a day of the person's own time zone, for one. */
export interface UsageRange {
    from: number;
    name: string;
    to: number;
}

/** One person's usage on one day with one model. */
export interface DayModelUsage {
    completionTokens: number;
    costMicrodollars: number;
    /** The UTC day, or the name of the range it was asked for. */
    date: string;
    modelId: string;
    promptTokens: number;
    requestCount: number;
}

/** What `GET /v1/usage` adds to the summary: the same window, per day and per model. */
export interface UsageByDay {
    /** Per day and model, oldest first. */
    byDayModel: DayModelUsage[];
    /** The same figures per day, over all models, oldest first. Days without calls are left out. */
    dailyBreakdown: { completionTokens: number; costMicrodollars: number; date: string; promptTokens: number; requestCount: number }[];
}

/** Sums per-day-and-model rows into per-day rows. */
export const sumByDay = (rows: DayModelUsage[]): UsageByDay["dailyBreakdown"] => {
    const days = new Map<string, UsageByDay["dailyBreakdown"][number]>();

    for (const row of rows) {
        const day = days.get(row.date) ?? { completionTokens: 0, costMicrodollars: 0, date: row.date, promptTokens: 0, requestCount: 0 };

        day.completionTokens += row.completionTokens;
        day.costMicrodollars += row.costMicrodollars;
        day.promptTokens += row.promptTokens;
        day.requestCount += row.requestCount;
        days.set(row.date, day);
    }

    return days
        .values()
        .toArray()
        .toSorted((a, b) => a.date.localeCompare(b.date));
};

/** Sums per-day-and-model rows into the summary of the whole window, so one read answers both. */
export const summarise = (rows: DayModelUsage[], days: number): UsageSummary => {
    const summary: UsageSummary = {
        byModel: {},
        period: `${days}d`,
        totalCompletionTokens: 0,
        totalCostMicrodollars: 0,
        totalPromptTokens: 0,
        totalRequests: 0,
    };

    for (const row of rows) {
        const model = summary.byModel[row.modelId] ?? { cost: 0, requests: 0, tokens: 0 };

        model.cost += row.costMicrodollars;
        model.requests += row.requestCount;
        model.tokens += row.promptTokens + row.completionTokens;
        summary.byModel[row.modelId] = model;
        summary.totalCompletionTokens += row.completionTokens;
        summary.totalCostMicrodollars += row.costMicrodollars;
        summary.totalPromptTokens += row.promptTokens;
        summary.totalRequests += row.requestCount;
    }

    return summary;
};

const dayModelUsageOf = (row: Record<string, unknown>): DayModelUsage => {
    return {
        completionTokens: row["total_completion"] as number,
        costMicrodollars: row["total_cost"] as number,
        date: row["day"] as string,
        modelId: row["model_id"] as string,
        promptTokens: row["total_prompt"] as number,
        requestCount: row["request_count"] as number,
    };
};

export class UsageAggregator {
    private db: D1Database;

    constructor(env: AppEnv) {
        this.db = env.USAGE_DB;
    }

    /**
     * Get usage summary for a user over a given period.
     */
    async getUserUsage(userId: string, days: number = 30): Promise<UsageSummary> {
        return summarise(await this.getUserDailyUsage(userId, days), days);
    }

    /**
     * Usage per UTC day and model over the last `days` days.
     *
     * Read from `usage_log` alone. It keeps every call of the last 90 days (`cleanupOldUsageLogs`),
     * which is the longest window anyone can ask for, so no day in range is ever missing. `usage_daily`
     * is not used: a summed day is still in the log then, so adding both would count it twice.
     */
    async getUserDailyUsage(userId: string, days: number = 30): Promise<DayModelUsage[]> {
        const since = sqliteTime(Date.now() - days * 86_400_000);

        const result = await this.db
            .prepare(
                `SELECT
                    DATE(created_at) as day,
                    model_id,
                    COUNT(*) as request_count,
                    SUM(prompt_tokens) as total_prompt,
                    SUM(completion_tokens) as total_completion,
                    SUM(cost_microdollars) as total_cost
                 FROM usage_log
                 WHERE user_id = ? AND created_at >= ?
                 GROUP BY day, model_id
                 ORDER BY day, model_id`,
            )
            .bind(userId, since)
            .all();

        return (result.results ?? []).map((row) => dayModelUsageOf(row));
    }

    /** Usage per range and model. Each range is one read of the index on `(user_id, created_at)`; ranges that overlap each count a call. */
    async getUserUsageInRanges(userId: string, ranges: UsageRange[]): Promise<DayModelUsage[]> {
        const result = await this.db
            .prepare(
                // One JSON parameter: D1 takes at most 100. `CROSS JOIN` keeps the ranges as the outer loop.
                `SELECT
                    json_extract(value, '$[0]') as day,
                    model_id,
                    COUNT(*) as request_count,
                    SUM(prompt_tokens) as total_prompt,
                    SUM(completion_tokens) as total_completion,
                    SUM(cost_microdollars) as total_cost
                 FROM json_each(?2) CROSS JOIN usage_log
                 WHERE user_id = ?1 AND created_at >= json_extract(value, '$[1]') AND created_at < json_extract(value, '$[2]')
                 GROUP BY day, model_id
                 ORDER BY day, model_id`,
            )
            .bind(userId, JSON.stringify(ranges.map(({ from, name, to }) => [name, sqliteTime(from), sqliteTime(to)])))
            .all();

        return (result.results ?? []).map((row) => dayModelUsageOf(row));
    }

    /**
     * Materialize daily aggregates from usage_log into usage_daily.
     * Called by scheduled cron.
     */
    async materializeDailyAggregates(date?: string): Promise<void> {
        const targetDate = date ?? new Date().toISOString().slice(0, 10);

        await this.db
            .prepare(
                `INSERT OR REPLACE INTO usage_daily (user_id, org_id, model_id, date, request_count, prompt_tokens, completion_tokens, total_cost_microdollars, avg_latency_ms, error_count)
                 SELECT
                    user_id, COALESCE(org_id, '') as org_id, model_id,
                    DATE(created_at) as date,
                    COUNT(*) as request_count,
                    SUM(prompt_tokens) as prompt_tokens,
                    SUM(completion_tokens) as completion_tokens,
                    SUM(cost_microdollars) as total_cost_microdollars,
                    AVG(latency_ms) as avg_latency_ms,
                    SUM(CASE WHEN error_code IS NOT NULL THEN 1 ELSE 0 END) as error_count
                 FROM usage_log
                 WHERE created_at >= ? AND created_at < DATE(?, '+1 day')
                 GROUP BY user_id, org_id, model_id, DATE(created_at)`,
            )
            .bind(targetDate, targetDate)
            .run();
    }

    /**
     * Sums the days that are over: the job runs just after midnight, so the day it runs on is not one of them. Two groups of three, so a
     * night it missed is caught up: the last days, and the oldest days still whole in the log. The second group makes sure that the full
     * sum is there before `cleanupOldUsageLogs` deletes the calls behind it, whatever an earlier run wrote. A day summed again is
     * replaced, not added.
     */
    async materializeFinishedDays(): Promise<void> {
        for (const daysAgo of [RETENTION_DAYS, RETENTION_DAYS - 1, RETENTION_DAYS - 2, 3, 2, 1]) {
            await this.materializeDailyAggregates(new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10));
        }
    }

    /**
     * Delete old usage_log rows that have already been aggregated into usage_daily.
     * Retains the last `retentionDays` of raw data (default: 90 days).
     * Called by scheduled cron after materializeFinishedDays.
     *
     * Only deletes rows whose date exists in usage_daily (safety check),
     * and batches deletes to stay within D1 CPU limits.
     */
    async cleanupOldUsageLogs(retentionDays: number = RETENTION_DAYS, batchSize: number = 5000): Promise<number> {
        const cutoffDate = new Date(Date.now() - retentionDays * 86_400_000).toISOString().slice(0, 10);
        let totalDeleted = 0;

        // Delete in batches to avoid hitting D1 CPU limits on large datasets

        while (true) {
            const result = await this.db
                .prepare(
                    // Range comparisons, not `DATE(created_at)`: a function on the
                    // column stops SQLite from using `idx_usage_log_created_at`, so every
                    // batch used to scan the whole table. `created_at` is text
                    // (`YYYY-MM-DD HH:MM:SS` or ISO), and it sorts within its day.
                    `DELETE FROM usage_log WHERE rowid IN (
                        SELECT usage_log.rowid FROM usage_log
                        INNER JOIN usage_daily ON usage_log.created_at >= usage_daily.date
                            AND usage_log.created_at < DATE(usage_daily.date, '+1 day')
                            AND usage_log.user_id = usage_daily.user_id
                            AND usage_log.model_id = usage_daily.model_id
                        WHERE usage_log.created_at < ?
                        LIMIT ?
                    )`,
                )
                .bind(cutoffDate, batchSize)
                .run();

            const deleted = result.meta?.changes ?? 0;

            totalDeleted += deleted;

            if (deleted < batchSize) {
                break; // No more rows to delete
            }
        }

        return totalDeleted;
    }
}
