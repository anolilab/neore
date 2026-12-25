/**
 * Product analytics of runs, sent by the server for people who opted in, under a hashed id. Off by default three times over: without
 * `POSTHOG_API_KEY`, without the person's stored consent (`gdpr/consent.ts`), and while the run's organization has telemetry off
 * (`auth/lib/telemetry-policy.ts`), nothing is sent.
 */
import { MODEL_LOOKUP } from "@neore/ai/models";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalQuery } from "../_generated/server";
import { isTelemetryOffInAnyOrganization, isTelemetryOffInOrganization } from "../auth/lib/telemetry-policy";
import { hasMeasurementConsent } from "../gdpr/consent";
import { assertOk, FETCH_TIMEOUT_SHORT_MS, fetchWithDeadline } from "../lib/fetch-timeout";
import { logger } from "../lib/logger";
import { currentUserShard } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { deletionUnderwayOnPrimary } from "./gdpr";
import type { EndedRun } from "./run-analytics-logic";
import { analyticsIdOf, eventsOfRun, vEndedRun } from "./run-analytics-logic";
import { vRunFeature } from "./run-features";

const analyticsLogger = logger.scope("run-analytics");

const DEFAULT_HOST = "https://eu.i.posthog.com";
const TRAILING_SLASH = /\/$/u;

const isConfigured = (): boolean => Boolean(process.env["POSTHOG_API_KEY"]?.trim());

interface SchedulerLike {
    runAfter: (delayMs: number, target: never, args: never) => Promise<unknown>;
}

/**
 * Reports a run, once, where it ends: a run that pauses for an answer or a rate limit has not ended. Queued on the person's own shard,
 * where their consent is. Never throws and never waits: a run must neither fail nor end later for what it is measured by.
 */
export const reportRunEnd = (scheduler: SchedulerLike, userId: string, run: EndedRun): void => {
    if (!isConfigured()) {
        return;
    }

    const target = internal.usage.run_analytics.sendRunEvents;
    // Made here, so that a second delivery of the job sends the same events.
    const args = { at: Date.now(), eventIds: { feature_used: crypto.randomUUID(), run_completed: crypto.randomUUID() }, run, userId };

    const scheduled =
        currentUserShard() === userId ? scheduler.runAfter(0, target as never, args as never) : runAfterOnShard(scheduler, 0, target, args, userId);

    void scheduled.catch((error: unknown) => {
        analyticsLogger.warn("A run could not be reported to analytics", { error });
    });
};

/** Whether the person's consent and the run's organization allow it. */
export const mayMeasure = internalQuery
    .input({ feature: vRunFeature, organizationId: v.union(v.string(), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args: { feature, organizationId, userId }, ctx }) => {
        if (!(await hasMeasurementConsent(ctx, userId)) || (await deletionUnderwayOnPrimary(ctx, userId))) {
            return false;
        }

        // The brief sums up the person's day in every space at once.
        return !(await (feature === "daily_brief" ? isTelemetryOffInAnyOrganization(ctx, userId) : isTelemetryOffInOrganization(ctx, organizationId)));
    });

export const sendRunEvents = internalAction
    .input({
        at: v.number(),
        eventIds: v.object({ feature_used: v.string().max(MAX_LENGTH.id), run_completed: v.string().max(MAX_LENGTH.id) }),
        run: vEndedRun,
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .action(async ({ args: { at, eventIds, run, userId }, ctx }) => {
        const apiKey = process.env["POSTHOG_API_KEY"]?.trim();

        try {
            // Asked last, so a withdrawal or a deletion that came after the run still holds.
            if (
                !apiKey ||
                !(await ctx.runQuery(internal.usage.run_analytics.mayMeasure, { feature: run.feature, organizationId: run.organizationId, userId }))
            ) {
                return null;
            }

            const host = (process.env["POSTHOG_HOST"]?.trim() || DEFAULT_HOST).replace(TRAILING_SLASH, "");
            const distinctId = await analyticsIdOf(userId);
            const timestamp = new Date(at).toISOString();
            const response = await fetchWithDeadline(`${host}/batch/`, {
                body: JSON.stringify({
                    api_key: apiKey,
                    batch: eventsOfRun(run, (model) => MODEL_LOOKUP.has(model)).map(({ event, properties }) => {
                        return {
                            distinct_id: distinctId,
                            event,
                            // The Worker's address would be read as the person's place.
                            properties: { ...properties, $geoip_disable: true, environment: process.env["ENVIRONMENT"] ?? "unknown", source: "backend" },
                            timestamp,
                            uuid: eventIds[event],
                        };
                    }),
                }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
                timeoutMs: FETCH_TIMEOUT_SHORT_MS,
            });

            await assertOk(response, "[run-analytics] events refused");
            await response.body?.cancel();
        } catch (error) {
            // A lost event is not worth a retry.
            analyticsLogger.warn("Run events could not be sent", { error });
        }

        return null;
    });
