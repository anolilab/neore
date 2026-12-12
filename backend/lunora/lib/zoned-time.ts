/**
 * Wall-clock time in a named zone: the zone's fields at an instant, its offset, and the instant of a local time. Pure, so the cron
 * search (`triggers/cron.ts`) and the memory schedule share it, and the web app can import what it needs.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * The wall-clock formatter for `timeZone`, built once per zone: constructing an
 * `Intl.DateTimeFormat` is the expensive part, and a zoned cron search calls
 * `localParts` thousands of times. `undefined` for an unknown zone, which is not
 * cached (user-supplied names would grow the map without bound).
 */
const formatterFor = (timeZone: string): Intl.DateTimeFormat | undefined => {
    const cached = formatters.get(timeZone);

    if (cached) {
        return cached;
    }

    try {
        const formatter = new Intl.DateTimeFormat("en-US", {
            day: "numeric",
            hour: "numeric",
            hourCycle: "h23",
            minute: "numeric",
            month: "numeric",
            timeZone,
            year: "numeric",
        });

        formatters.set(timeZone, formatter);

        return formatter;
    } catch {
        // `Intl` throws `RangeError` for an unknown zone.
        return undefined;
    }
};

/** Anything unusable reads as UTC. */
export const resolveTimeZone = (timeZone: string | null | undefined): string => {
    if (!timeZone) {
        return "UTC";
    }

    return formatterFor(timeZone) ? timeZone : "UTC";
};

export interface LocalParts {
    day: number;
    hour: number;
    minute: number;
    month: number;
    year: number;
}

export const localParts = (instant: number, timeZone: string): LocalParts => {
    // An unusable zone reads as UTC, as in `resolveTimeZone`, without resolving twice.
    const parts = (formatterFor(timeZone) ?? formatterFor("UTC")!).formatToParts(instant);
    const get = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value ?? 0);

    return { day: get("day"), hour: get("hour"), minute: get("minute"), month: get("month"), year: get("year") };
};

/** Offset of `timeZone` from UTC at `instant`, in ms (positive east of Greenwich). */
export const zoneOffset = (instant: number, timeZone: string): number => {
    const p = localParts(instant, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);

    return asUtc - Math.floor(instant / 60_000) * 60_000;
};

/** The UTC instant of a local wall-clock time. Resolved twice so a DST change between guess and answer lands right. */
export const zonedTimeToUtc = (year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number => {
    const wall = Date.UTC(year, month - 1, day, hour, minute);
    const first = wall - zoneOffset(wall, timeZone);

    return wall - zoneOffset(first, timeZone);
};
