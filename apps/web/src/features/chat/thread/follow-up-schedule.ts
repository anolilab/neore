/**
 * The times a follow-up's approval card and the schedule forms show. A schedule can be read in another zone than the person's, so
 * what they need is the next real firing instant, in their own zone WITH its day: a schedule at 23:00 UTC on a Monday runs on a
 * Tuesday for someone in Berlin, and the time of day alone would say Monday.
 */
import { findNextRecurrenceAt } from "@neore/backend/triggers/cron";

/**
 * The first run a task created at `now` gets, by the code that sets it (`findNextRecurrenceAt`, the same rule `insertTask` applies,
 * which skips a firing closer than its minimum interval), read in `timeZone` (UTC without one): the first that is far enough ahead, not simply
 * the next one. Every shape the backend accepts for a follow-up is read: lists, ranges, steps. `null` when it never fires or is not a
 * cron expression at all, which the card shows as a schedule it cannot approve.
 */
export const nextFiring = (cron: string, now: number, timeZone?: string): number | null => findNextRecurrenceAt(cron, now, timeZone) ?? null;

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

/** The same to the minute, e.g. "Tuesday, December 15, 2026 at 12:00 AM GMT+1": for a schedule, which has no seconds. An approval shows the exact instant instead. */
export const formatScheduledMoment = (at: number, locale: string, timeZone: string): string =>
    new Intl.DateTimeFormat(locale, {
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        month: "long",
        timeZone,
        timeZoneName: "short",
        weekday: "long",
        year: "numeric",
    }).format(new Date(at));
