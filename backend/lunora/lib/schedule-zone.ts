/**
 * The time zone a saved schedule (a task's or a trigger's cron) is read in: `timezone`, or UTC when a row has none, and
 * `timezoneMode`. A row in the `follow` mode still stores the zone in force, so the scheduler reads one field in both modes;
 * a change of the person's own zone moves those rows (`auth/lib/person-time-zone.ts`).
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { QueryCtx } from "../_generated/server";
import { movePendingSlot } from "../triggers/cron";
import { resolveTimeZone } from "./zoned-time";

/** `fixed` (also when unset): the stored zone stays. `follow`: the zone is the person's own, and moves with it. */
export const vTimeZoneMode = v.union(v.literal("fixed"), v.literal("follow"));

export type TimeZoneMode = Infer<typeof vTimeZoneMode>;

export const isKnownTimeZone = (timeZone: string): boolean => resolveTimeZone(timeZone) === timeZone;

/**
 * A zone the scheduler would read as UTC (`resolveTimeZone`) is a typo here, not UTC:
 * the row would show the typed name beside a cron that runs in UTC.
 */
export const assertTimeZone = (timeZone: string): void => {
    if (!isKnownTimeZone(timeZone)) {
        throw new LunoraError("BAD_REQUEST", "Unknown time zone");
    }
};

/** The person's own zone (Settings, Account), or `undefined` when none is saved or the runtime does not know it. */
export const readPersonTimeZone = async (ctx: Pick<QueryCtx, "db">, userId: string, cache?: Map<string, string | undefined>): Promise<string | undefined> => {
    if (cache?.has(userId) === true) {
        return cache.get(userId);
    }

    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();
    const zone = settings?.timezone;
    const resolved = zone && isKnownTimeZone(zone) ? zone : undefined;

    cache?.set(userId, resolved);

    return resolved;
};

interface ScheduleZone {
    timezone?: string;
    timezoneMode?: TimeZoneMode;
}

/**
 * The zone columns a save writes. `follow` takes the person's zone and no zone of its own. A zone alone fixes the schedule to it, also
 * on a row that followed. `fixed` alone keeps the zone in force. Neither keeps what `current` has, so a client that does not know the
 * fields never moves a schedule. `rearms`: the save sets a new slot, so a row that follows and still waits in an older zone takes the
 * person's now.
 */
export const resolveScheduleZone = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    input: ScheduleZone,
    current: ScheduleZone = {},
    rearms = false,
): Promise<ScheduleZone> => {
    const requested = input.timezone?.trim() || undefined;
    const keepsFollowing = current.timezoneMode === "follow" && input.timezoneMode === undefined && requested === undefined;

    if (input.timezoneMode === "follow" || (keepsFollowing && rearms)) {
        if (requested !== undefined) {
            throw new LunoraError("BAD_REQUEST", "Choose a time zone or follow your own, not both");
        }

        const zone = (await readPersonTimeZone(ctx, userId)) ?? (current.timezoneMode === "follow" ? current.timezone : undefined);

        if (zone === undefined) {
            throw new LunoraError("BAD_REQUEST", "Set your time zone in Settings, Account before a schedule can follow it");
        }

        return { timezone: zone, timezoneMode: "follow" };
    }

    if (requested !== undefined) {
        assertTimeZone(requested);

        return { timezone: requested };
    }

    return { timezone: current.timezone, timezoneMode: input.timezoneMode === "fixed" ? undefined : current.timezoneMode };
};

/** A schedule as it is about to be switched on: one that follows its person takes the zone they have now, and a first slot in it. */
export const inPersonZone = async <T extends { nextTriggerAt?: number; timezone?: string; timezoneMode?: TimeZoneMode; userId: string }>(
    ctx: Pick<QueryCtx, "db">,
    row: T,
): Promise<T> => {
    const zone = row.timezoneMode === "follow" ? await readPersonTimeZone(ctx, row.userId) : undefined;

    return zone === undefined || zone === row.timezone ? row : { ...row, nextTriggerAt: undefined, timezone: zone };
};

/**
 * The slot after the one a sweep serves, and the zone it is in. `next` is that slot in the row's stored zone. A row that follows its
 * person and still holds an older zone (its slot was due when the zone changed) moves here: taking `next` in the new zone straight away
 * would run the wall-clock time just served a second time.
 */
export const zoneAfterSlot = async (
    ctx: Pick<QueryCtx, "db">,
    row: ScheduleZone & { cronExpression?: string; userId: string },
    next: number,
    now: number,
    cache?: Map<string, string | undefined>,
): Promise<{ next: number; timezone?: string }> => {
    const zone = row.timezoneMode === "follow" ? await readPersonTimeZone(ctx, row.userId, cache) : undefined;

    if (zone === undefined || zone === row.timezone || !row.cronExpression) {
        return { next };
    }

    return { next: movePendingSlot(row.cronExpression, next, row.timezone, zone, now), timezone: zone };
};
