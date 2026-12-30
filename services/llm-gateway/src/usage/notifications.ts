/**
 * Notification rules engine for cost/usage threshold alerts.
 *
 * Evaluates rules after each usage_log insert. Can trigger:
 *   - notify: send notification to user (via a backend webhook)
 *   - block: reject future requests until period resets
 *   - notify_and_block: both
 */
import { resolveRetiredModelId } from "@neore/ai/models";

import type { AppEnv } from "../env.js";
import { sqliteTime } from "../lib/sqlite-time.js";
import type { UsageLogEntry } from "./tracker.js";

export interface NotificationEvent {
    action: "notify" | "block" | "notify_and_block";
    currentValue: number;
    /** When the rule fired (epoch ms): the backend keys the inbox row on it, so one firing is one row however often it is delivered. */
    firedAt: number;
    metric: string;
    ruleId: string;
    ruleName: string;
    threshold: number;
}

/** Cooldown: don't re-trigger the same rule within 1 hour */
const COOLDOWN_MS = 3_600_000;

export const evaluateRules = async (
    env: AppEnv,
    userId: string,
    orgId: string | undefined,
    newUsage: UsageLogEntry,
): Promise<{ blocked: boolean; notifications: NotificationEvent[] }> => {
    const database = env.USAGE_DB;
    const notifications: NotificationEvent[] = [];
    let isBlocked = false;

    try {
        // Fetch active rules for this user
        const rulesResult = await database.prepare("SELECT * FROM notification_rules WHERE user_id = ? AND is_active = 1").bind(userId).all();

        const rules = rulesResult.results ?? [];

        for (const rule of rules) {
            const ruleId = rule["id"] as string;
            const lastTriggered = rule["last_triggered_at"] as string | null;

            // Check cooldown
            if (lastTriggered && Date.now() - new Date(lastTriggered).getTime() < COOLDOWN_MS) {
                continue;
            }

            const modelFilter = rule["model_filter"] as string | null;

            // Apply model filter. Both sides as the model that runs: a rule may name a retired model, whose calls its successor takes.
            if (modelFilter && resolveRetiredModelId(newUsage.modelId) !== resolveRetiredModelId(modelFilter)) {
                continue;
            }

            const metric = rule["metric"] as string;
            const threshold = rule["threshold"] as number;
            const period = rule["period"] as string;
            const action = rule["action"] as "notify" | "block" | "notify_and_block";

            // Query current aggregated value for the rule's period
            const currentValue = await getMetricValue(database, userId, metric, period);

            if (currentValue >= threshold) {
                // Claim the cooldown slot before acting: the read above is not serialised with other requests of the same
                // user, so only the evaluation whose conditional update changes a row may fire.
                const firedAt = await claimOrDeliver(database, ruleId);

                if (firedAt === undefined) {
                    continue;
                }

                if (action === "block" || action === "notify_and_block") {
                    isBlocked = true;
                }

                if (action === "notify" || action === "notify_and_block") {
                    notifications.push({
                        action,
                        currentValue,
                        firedAt,
                        metric,
                        ruleId,
                        ruleName: rule["name"] as string,
                        threshold,
                    });
                }
            }
        }
    } catch (error) {
        console.error("[Notifications] Rule evaluation failed:", error);
        // Don't block on evaluation failure
    }

    return { blocked: isBlocked, notifications };
};

/** Compare-and-set on `last_triggered_at`: true only for the caller whose update changed the row. */
const claimCooldown = async (database: D1Database, ruleId: string): Promise<boolean> => {
    const result = await database
        .prepare(
            "UPDATE notification_rules SET last_triggered_at = datetime('now') WHERE id = ? AND (last_triggered_at IS NULL OR last_triggered_at <= datetime('now', ?))",
        )
        .bind(ruleId, `-${COOLDOWN_MS / 1000} seconds`)
        .run();

    return (result.meta?.changes ?? 0) > 0;
};

/**
 * Claim the cooldown slot and return the instant the rule fired, or undefined when another evaluation holds the slot.
 * A claim that could not be made at all counts as won: a missed usage or budget alert costs the user more than a duplicate one.
 * Nothing then limits repeats to one an hour, so the firing is stamped with the start of the current hour instead of the
 * present: every unclaimed firing in that hour shares one backend dedupe key.
 */
const claimOrDeliver = async (database: D1Database, ruleId: string): Promise<number | undefined> => {
    try {
        return (await claimCooldown(database, ruleId)) ? Date.now() : undefined;
    } catch (error) {
        console.error("[Notifications] Cooldown claim failed, delivering anyway:", error);

        return Math.floor(Date.now() / COOLDOWN_MS) * COOLDOWN_MS;
    }
};

const getMetricValue = async (database: D1Database, userId: string, metric: string, period: string): Promise<number> => {
    const since = getPeriodStart(period);

    switch (metric) {
        case "daily_cost":
        case "monthly_cost": {
            const result = await database
                .prepare("SELECT SUM(cost_microdollars) as total FROM usage_log WHERE user_id = ? AND created_at >= ?")
                .bind(userId, since)
                .first<{ total: number | null }>();

            return result?.total ?? 0;
        }
        case "request_count": {
            const result = await database
                .prepare("SELECT COUNT(*) as total FROM usage_log WHERE user_id = ? AND created_at >= ?")
                .bind(userId, since)
                .first<{ total: number | null }>();

            return result?.total ?? 0;
        }
        case "token_count": {
            const result = await database
                .prepare("SELECT SUM(prompt_tokens + completion_tokens) as total FROM usage_log WHERE user_id = ? AND created_at >= ?")
                .bind(userId, since)
                .first<{ total: number | null }>();

            return result?.total ?? 0;
        }
        default: {
            return 0;
        }
    }
};

const getPeriodStart = (period: string): string => {
    const now = new Date();

    switch (period) {
        case "day": {
            return sqliteTime(now.getTime() - 86_400_000);
        }
        case "hour": {
            return sqliteTime(now.getTime() - 3_600_000);
        }
        case "month": {
            return sqliteTime(new Date(now.getFullYear(), now.getMonth(), 1).getTime());
        }
        default: {
            return sqliteTime(now.getTime() - 86_400_000);
        }
    }
};
