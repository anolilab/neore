/** The time ranges the gateway sums a person's usage over: whole days in their own time zone, as the usage rollup files them. */
import { localParts, resolveTimeZone, zonedTimeToUtc } from "../lib/zoned-time";
import { addDays, usageDayOf } from "../usage/activity-logic";

/** `from` (included) to `to` (not included), in epoch ms. The gateway answers under `name`. */
export interface UsageRange {
    from: number;
    name: string;
    to: number;
}

/** The name of {@link rangeBefore}. */
export const BEFORE_RANGE = "before";

/** What the gateway keeps, in days. */
export const MAX_USAGE_DAYS = 90;

/** The instant a local wall-clock time of the day `dayKey` is. */
const instantOf = (dayKey: string, zone: string, hour = 0, minute = 0): number => {
    const [year = 0, month = 1, day = 1] = dayKey.split("-").map(Number);

    return zonedTimeToUtc(year, month, day, hour, minute, zone);
};

/**
 * One range for each of the last `days` days of `timeZone`, today's included, named by its date. A day is as long as it is: 23 or 25
 * hours when the clocks change.
 */
export const dayRangesOf = (now: number, days: number, timeZone: string | null | undefined): UsageRange[] => {
    const zone = resolveTimeZone(timeZone);
    const today = usageDayOf(now, zone);

    return Array.from({ length: days }, (_, index) => {
        const name = addDays(today, index - days + 1);

        return { from: instantOf(name, zone), name, to: instantOf(addDays(name, 1), zone) };
    });
};

/**
 * The `days` days before those, up to the time of day it is now, so an unfinished today is compared with an unfinished day. `undefined`
 * when they reach back further than the gateway keeps.
 */
export const rangeBefore = (now: number, days: number, timeZone: string | null | undefined): UsageRange | undefined => {
    if (days * 2 > MAX_USAGE_DAYS) {
        return undefined;
    }

    const zone = resolveTimeZone(timeZone);
    const today = usageDayOf(now, zone);
    const { hour, minute } = localParts(now, zone);

    return { from: instantOf(addDays(today, 1 - days * 2), zone), name: BEFORE_RANGE, to: instantOf(addDays(today, -days), zone, hour, minute) };
};
