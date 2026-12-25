import type { MutationCtx } from "../../_generated/server";
import { isKnownTimeZone } from "../../lib/schedule-zone";
import { moveFollowingTasks } from "../../tasks/follow-zone";
import { moveFollowingTriggers } from "../../triggers/follow-zone";

/**
 * Moves the schedules that follow the person's time zone. Every write of `userSettings.timezone` calls it in its own transaction, so
 * the sweep never sees the new zone with the old slots. Clearing the zone moves nothing: the schedules keep the last one.
 */
export const applyPersonTimeZone = async (ctx: MutationCtx, userId: string, zone: string | undefined): Promise<void> => {
    if (!zone || !isKnownTimeZone(zone)) {
        return;
    }

    await moveFollowingTasks(ctx, userId, zone, ctx.now);
    await moveFollowingTriggers(ctx, userId, zone, ctx.now);
};
