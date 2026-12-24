import type { MutationCtx } from "../_generated/server";
import { patchRow } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { movePendingSlot } from "./schedule";

/**
 * Triggers one change of zone moves. A person has no cap on them: one past this moves when its next slot is served
 * (`zoneAfterSlot`) or it is switched on (`inPersonZone`).
 */
const MAX_FOLLOWING_TRIGGERS_MOVED = 500;

/**
 * Moves the person's scheduled triggers that follow their time zone to `zone`, in the caller's transaction, each pending slot by
 * `movePendingSlot`. One whose slot is already due is left to the sweep, which moves it after serving that slot (`zoneAfterSlot`).
 */
export const moveFollowingTriggers = async (ctx: MutationCtx, userId: string, zone: string, now: number): Promise<void> => {
    const following = await ctx.db
        .query("triggers")
        .withIndex("by_userId_timezoneMode_timezone", (q) => q.eq("userId", userId).eq("timezoneMode", "follow"))
        .take(MAX_FOLLOWING_TRIGGERS_MOVED);
    let earliest: number | undefined;

    for (const trigger of following) {
        if (trigger.timezone === zone) {
            continue;
        }

        // A trigger that is off has no slot to keep: enabling it takes the first one in the new zone (`firstRunOf`).
        if (!trigger.enabled || !trigger.cronExpression || trigger.nextTriggerAt === undefined) {
            await patchRow(ctx.db, "triggers", trigger, { nextTriggerAt: undefined, timezone: zone });

            continue;
        }

        if (trigger.nextTriggerAt > now) {
            const nextTriggerAt = movePendingSlot(trigger.cronExpression, trigger.nextTriggerAt, trigger.timezone, zone, now);

            await ctx.db.patch("triggers", trigger._id, { nextTriggerAt, timezone: zone });
            earliest = Math.min(earliest ?? nextTriggerAt, nextTriggerAt);
        }
    }

    if (earliest !== undefined) {
        await noteShardDue(ctx, earliest, userId);
    }
};
