/**
 * Trigger Schedule Provider
 *
 * Cron-driven check that finds all enabled schedule triggers whose
 * nextTriggerAt has passed, fires them, and computes the next run time.
 *
 * Uses a simple cron expression parser for standard 5-field expressions.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { findNextCronTime, isHourlyOrSlowerCronExpression } from "./cron";
import { createPauseScopeCache, pauseScopeOf } from "../chat/lib/pause-scope";
import { withoutUndefined } from "../lib/patch";
import { zoneAfterSlot } from "../lib/schedule-zone";
import { isAccountClosed } from "../organization-security/access-rows";

/** What a routine shows for a slot a pause skipped; the next run that happens clears it. */
const PAUSED_SKIP_REASON = "Skipped: paused";

/** The same for a slot of a suspended account. */
const CLOSED_SKIP_REASON = "Skipped: your account is closed";

// Max triggers to process per cron run to avoid mutation limits
export const TRIGGER_BATCH_SIZE = 25;

const SWITCHED_OFF_REASON = "Schedule must run at most hourly and fire at least once in the next 28 years. It was switched off.";

/**
 * What a due schedule does. One that breaks the hourly rule, or never fires, is
 * switched off with a reason and never runs. This is the policy for triggers
 * armed before the rule, and for any that stop matching. Enabling refuses the
 * same schedules (`setTriggerEnabled`).
 */
export const dueScheduleStep = (
    cronExpression: string | undefined,
    now: number,
    timeZone?: string | null,
): { kind: "run"; nextTime?: number } | { kind: "switchOff"; reason: string } => {
    if (!cronExpression) {
        return { kind: "run" };
    }

    const nextTime = isHourlyOrSlowerCronExpression(cronExpression) ? findNextCronTime(cronExpression, now, timeZone) : undefined;

    return nextTime === undefined ? { kind: "switchOff", reason: SWITCHED_OFF_REASON } : { kind: "run", nextTime };
};

export const checkDueTriggers = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const { now } = ctx;

        // Tasks ride this every-minute tick instead of declaring a cron of their
        // own: recurrences that are due, and rounds that stopped reporting.
        await ctx.scheduler.runAfter(0, internal.tasks.internal.checkDueTasks, {});

        const dueTriggers = await ctx.runQuery(internal.triggers.functions.getDueScheduleTriggers, { now });

        if (dueTriggers.length === 0) {
            return null;
        }

        // Process only the first batch in this run
        const batch = dueTriggers.slice(0, TRIGGER_BATCH_SIZE);
        const closedByUser = new Map<string, boolean>();
        const pauseCache = createPauseScopeCache();
        const personTimeZones = new Map<string, string | undefined>();

        for (const trigger of batch) {
            const triggerId = trigger._id;
            const step = dueScheduleStep(trigger.cronExpression, now, trigger.timezone);

            if (step.kind === "switchOff") {
                await ctx.db.patch("triggers", triggerId, { enabled: false, lastError: step.reason, updatedAt: now });

                continue;
            }

            const advanced = step.nextTime === undefined ? undefined : await zoneAfterSlot(ctx, trigger, step.nextTime, now, personTimeZones);
            const advance = advanced && withoutUndefined({ nextTriggerAt: advanced.next, timezone: advanced.timezone });

            const isPaused = (await pauseScopeOf(ctx, { botId: trigger.botId, userId: trigger.userId }, pauseCache)) !== undefined;

            // A slot that falls in a pause or a suspension is skipped, never run later.
            if (isPaused || (await isAccountClosed(ctx, trigger.userId, closedByUser))) {
                await ctx.db.patch("triggers", triggerId, {
                    lastError: isPaused ? PAUSED_SKIP_REASON : CLOSED_SKIP_REASON,
                    ...advance,
                    updatedAt: now,
                });

                continue;
            }

            // Schedule the execution as a background action. A failed call leaves this trigger due, so the next
            // tick retries it, and the rest of the batch still runs. A throw here would roll back the whole batch.
            try {
                await ctx.scheduler.runAfter(0, internal.triggers.execute.executeTrigger, {
                    payload: trigger.inputTemplate ?? undefined,
                    triggerId,
                });
            } catch (error) {
                console.error(`[Triggers] Could not schedule trigger ${triggerId}; it stays due for the next tick`, error);
                await ctx.db.patch("triggers", triggerId, { lastError: "Could not schedule this run; it will be retried", updatedAt: now });

                continue;
            }

            // Compute next trigger time
            if (advance) {
                await ctx.db.patch("triggers", triggerId, { ...advance, updatedAt: now });
            }
        }

        // If more triggers remain, schedule a follow-up run. A failed one is not fatal: the every-minute tick picks up what remains.
        if (dueTriggers.length > TRIGGER_BATCH_SIZE) {
            try {
                await ctx.scheduler.runAfter(100, internal.triggers.schedule.checkDueTriggers, {});
            } catch (error) {
                console.error("[Triggers] Could not schedule the follow-up check; the next tick picks up the rest", error);
            }
        }

        return null;
    });

export {
    findNextCronTime,
    findNextRecurrenceAt,
    getNextCronTime,
    isHourlyOrSlowerCronExpression,
    isValidCronExpression,
    MIN_RECURRENCE_INTERVAL_MS,
    movePendingSlot,
    nextRecurrenceAt,
} from "./cron";
