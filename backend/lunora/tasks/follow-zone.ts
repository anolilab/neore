import type { MutationCtx } from "../_generated/server";
import { noteShardDue } from "../lib/shard-housekeeping";
import { movePendingSlot } from "../triggers/schedule";
import { MAX_RECURRING_TASKS_PER_USER } from "./logic";

/**
 * Moves the person's recurring tasks that follow their time zone to `zone`, in the caller's transaction, each pending slot by
 * `movePendingSlot`. One whose slot is already due is left to the sweep, which moves it after serving that slot (`zoneAfterSlot`).
 * `updatedAt` is left alone: the stale-round check reads it as a run's last sign of life.
 */
export const moveFollowingTasks = async (ctx: MutationCtx, userId: string, zone: string, now: number): Promise<void> => {
    const recurring = await ctx.db
        .query("tasks")
        .withIndex("by_user_and_recurring", (q) => q.eq("userId", userId).eq("recurring", true))
        .take(MAX_RECURRING_TASKS_PER_USER);
    let earliest: number | undefined;

    for (const task of recurring) {
        if (task.timezoneMode !== "follow" || task.timezone === zone) {
            continue;
        }

        // A schedule that was stopped (its owner left the organization) stays stopped.
        if (task.nextRunAt === undefined || !task.cronExpression) {
            await ctx.db.patch("tasks", task._id, { timezone: zone });

            continue;
        }

        if (task.nextRunAt > now) {
            const nextRunAt = movePendingSlot(task.cronExpression, task.nextRunAt, task.timezone, zone, now);

            await ctx.db.patch("tasks", task._id, { nextRunAt, timezone: zone });
            earliest = Math.min(earliest ?? nextRunAt, nextRunAt);
        }
    }

    if (earliest !== undefined) {
        await noteShardDue(ctx, earliest, userId);
    }
};
