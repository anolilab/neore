/**
 * The times a follow-up's approval card shows. A task's schedule is a cron in UTC, so what the person needs is the next real
 * firing instant, in their own zone WITH its day: a schedule at 23:00 UTC on a Monday runs on a Tuesday for someone in Berlin, and
 * the time of day alone would say Monday.
 */
import type { ScheduleParts } from "@/features/tasks/lib/schedule-text";
import { parseSchedule } from "@/features/tasks/lib/schedule-text";

const HOUR_MS = 3_600_000;

/** Days searched for the next firing: a monthly schedule on the 31st waits at most a few months for a month that has one. */
const SEARCH_DAYS = 400;

const firesOn = (parts: Exclude<ScheduleParts, { kind: "hourly" }>, day: Date): boolean => {
    if (parts.kind === "monthly") {
        return day.getUTCDate() === parts.monthDay;
    }

    if (parts.kind === "weekly") {
        return day.getUTCDay() === parts.weekday;
    }

    // Weekdays are Monday to Friday; a daily schedule fires on every day.
    return parts.kind === "daily" || (day.getUTCDay() >= 1 && day.getUTCDay() <= 5);
};

/**
 * The first instant after `now` a UTC schedule fires at, or `null` when it is not one of the plain shapes (`parseSchedule`), which the
 * card then shows as the expression alone.
 */
export const nextFiring = (cron: string, now: number): number | null => {
    const parts = parseSchedule(cron);

    if (parts === null) {
        return null;
    }

    const start = new Date(now);

    if (parts.kind === "hourly") {
        const thisHour = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate(), start.getUTCHours(), parts.minute);

        return thisHour > now ? thisHour : thisHour + HOUR_MS;
    }

    for (let offset = 0; offset <= SEARCH_DAYS; offset += 1) {
        const candidate = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + offset, parts.hour, parts.minute);

        if (candidate > now && firesOn(parts, new Date(candidate))) {
            return candidate;
        }
    }

    return null;
};

/** A zone name the runtime can format with, else the browser's own: for a setting that has loaded and holds none, or an unknown one. */
export const usableTimeZone = (zone: string | null | undefined): string => {
    const own = new Intl.DateTimeFormat().resolvedOptions().timeZone;

    if (!zone) {
        return own;
    }

    try {
        return new Intl.DateTimeFormat(undefined, { timeZone: zone }).resolvedOptions().timeZone;
    } catch {
        return own;
    }
};

/** A moment in a zone with its weekday, date, zone name and offset, e.g. "Tuesday, December 15, 2026 at 12:00:00 AM GMT+1". */
export const formatMoment = (at: number, locale: string, timeZone: string): string =>
    new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "long", timeZone }).format(new Date(at));
