/**
 * The cron expression format triggers and recurring tasks share: validation, the hourly rule, and the next firing in a zone. Pure
 * (no stored data), so the web app's approval card reads a schedule with the same code that runs it.
 */
import { localParts, resolveTimeZone, zonedTimeToUtc, zoneOffset } from "../lib/zoned-time";

const WHITESPACE_RE = /\s+/;
const DIGITS_RE = /^\d+$/;

const HOUR_MS = 3_600_000;

/**
 * Searched days ahead: 28 years, the cycle after which a leap day falls on the same
 * weekday again. A schedule on Feb 29 that is a given weekday is up to 28 years out.
 * A gap across a century year that is not a leap year can be longer, and such a
 * schedule is refused as "never fires".
 */
const SEARCH_DAYS = 366 * 28;

/**
 * The UTC instant of a local wall-clock time, with one rule for every zone.
 * `zonedTimeToUtc` alone is not enough: for a time inside a spring-forward gap it
 * lands an hour early in the Americas and an hour late in Europe, and in a
 * fall-back overlap it picks either occurrence. Here a gap time runs just after
 * the gap (02:30 becomes 03:30), and an overlap time runs at its earlier occurrence.
 */
const wallTimeToUtc = (year: number, month: number, day: number, hour: number, minute: number, zone: string): number => {
    const wall = Date.UTC(year, month - 1, day, hour, minute);
    const guess = zonedTimeToUtc(year, month, day, hour, minute, zone);
    // The offset in force before the guess, so a gap resolves to the instant after it.
    const shifted = wall - zoneOffset(guess - 3 * HOUR_MS, zone);
    const isWallTime = (instant: number): boolean => {
        const p = localParts(instant, zone);

        return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
    };
    const guessFits = isWallTime(guess);
    const shiftedFits = isWallTime(shifted);

    if (guessFits && shiftedFits) {
        return Math.min(guess, shifted);
    }

    return guessFits ? guess : shifted;
};

/**
 * The first time `expression` fires strictly after `after`, or `undefined` when
 * it never does (an invalid expression, or one like Feb 30). Only whole days that
 * match are searched in detail, so a monthly or yearly schedule costs a day loop,
 * not a minute loop.
 *
 * The fields are read in `timeZone` (an IANA name). A missing or unusable zone
 * reads as UTC, so a trigger stored without one keeps firing at its UTC times.
 * Day, month and weekday are matched on the LOCAL date. A local time that does
 * not exist on a spring-forward day runs just after the gap; one that occurs
 * twice on a fall-back day runs once, at its earlier occurrence.
 *
 * Supports: minute (0-59), hour (0-23), day-of-month (1-31), month (1-12), day-of-week (0-6).
 * Supports: *, specific values, comma-separated lists, ranges (1-5), steps (0/15 * * * *).
 * Day-of-month and day-of-week must BOTH match (AND), unlike standard cron's OR.
 *
 * Returns a timestamp in milliseconds.
 */
export const findNextCronTime = (expression: string, after: number, timeZone?: string | null): number | undefined => {
    // Checked as a whole: the field parser reads an unknown token as a wildcard, so
    // `bad 0 * * *` would otherwise come back as a time.
    if (!isValidCronExpression(expression)) {
        return undefined;
    }

    const fields = expression.trim().split(WHITESPACE_RE);

    const [minuteField, hourField, dayField, monthField, dowField] = fields;

    // Sorted, so the first match in the loops below is the earliest one.
    const minutes = parseCronField(minuteField!, 0, 59).toSorted((a, b) => a - b);
    const hours = parseCronField(hourField!, 0, 23).toSorted((a, b) => a - b);
    const days = parseCronField(dayField!, 1, 31);
    const months = parseCronField(monthField!, 1, 12);
    const dows = parseCronField(dowField!, 0, 6);

    const zone = resolveTimeZone(timeZone);
    const isUtc = zone === "UTC";

    // The next whole minute after `after`.
    const start = Math.floor((after + 60_000) / 60_000) * 60_000;
    // The calendar below is walked with UTC getters on purpose: it is a plain date
    // counter, so the process's own time zone never enters. The zone only decides
    // which date `start` falls on and where a wall time lands on the timeline.
    const startDate = new Date(start);
    const first = isUtc ? { day: startDate.getUTCDate(), month: startDate.getUTCMonth() + 1, year: startDate.getUTCFullYear() } : localParts(start, zone);

    for (let offset = 0; offset < SEARCH_DAYS; offset += 1) {
        const dayStart = Date.UTC(first.year, first.month - 1, first.day + offset);
        const day = new Date(dayStart);

        if (!days.includes(day.getUTCDate()) || !months.includes(day.getUTCMonth() + 1) || !dows.includes(day.getUTCDay())) {
            continue;
        }

        // The earliest, not the first: a gap time shifts forward and may pass a later slot.
        let earliest: number | undefined;

        for (const hour of hours) {
            for (const minute of minutes) {
                const candidate = isUtc
                    ? dayStart + hour * HOUR_MS + minute * 60_000
                    : wallTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, zone);

                if (candidate >= start && (earliest === undefined || candidate < earliest)) {
                    earliest = candidate;
                }
            }
        }

        if (earliest !== undefined) {
            return earliest;
        }
    }

    return undefined;
};

/**
 * The next time from {@link findNextCronTime}, or one hour from `after` when there is no
 * match. Only for callers that need a number (recurring tasks). Arming paths must use
 * `findNextCronTime`: the one-hour value would arm a run that was never scheduled.
 */
export const getNextCronTime = (expression: string, after: number, timeZone?: string | null): number =>
    findNextCronTime(expression, after, timeZone) ?? after + 3_600_000;

// `*`, `n`, `*/s`, `n/s` or `a-b`. A stepped range (`1-5/2`) is refused because
// `getNextCronTime` would read it as `1/2` and run far more often than written.
const CRON_PART_RE = /^(?:(?:\*|\d{1,2})(?:\/\d{1,2})?|\d{1,2}-\d{1,2})$/u;

const CRON_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
];

/**
 * The schedule format {@link getNextCronTime} reads: five fields, each `*`,
 * a value, a range or a step, comma-separated. Stricter than the parser, which
 * quietly treats garbage as a wildcard — so an expression that fails here would
 * fire every minute. Triggers and recurring tasks both refuse one at save time.
 */
/**
 * A trigger may fire at most once an hour: the minute field must be one literal
 * minute. A per-minute trigger runs a full agent 1,440 times a day, and nothing
 * else bounds that. The check is on the field's shape rather than on the gap
 * between occurrences, so `0,1,2 * * * *` and `*\/30 * * * *` are refused too.
 */
export const isHourlyOrSlowerCronExpression = (expression: string): boolean => {
    if (!isValidCronExpression(expression)) {
        return false;
    }

    const [minute] = expression.trim().split(WHITESPACE_RE);

    return minute !== undefined && DIGITS_RE.test(minute);
};

export const isValidCronExpression = (expression: string): boolean => {
    const fields = expression.trim().split(WHITESPACE_RE);

    if (fields.length !== 5) {
        return false;
    }

    return fields.every((field, index) => {
        const [min, max] = CRON_RANGES[index]!;

        return field.split(",").every((part) => {
            if (!CRON_PART_RE.test(part)) {
                return false;
            }

            const [range, step] = part.split("/", 2);

            if (step !== undefined && Number(step) < 1) {
                return false;
            }

            if (range === "*") {
                return true;
            }

            const [start, end] = range!.split("-", 2).map(Number);

            return start! >= min && start! <= max && (end === undefined || (end >= start! && end <= max));
        });
    });
};

const parseCronField = (field: string, min: number, max: number): number[] => {
    const values: number[] = [];

    for (const part of field.split(",")) {
        if (part === "*") {
            for (let i = min; i <= max; i += 1) values.push(i);
        } else if (part.includes("/")) {
            const [base, stepString] = part.split("/", 2);
            const step = Number.parseInt(stepString!, 10);

            // Guard against step=0 (infinite loop) or invalid steps
            if (!step || step < 1 || Number.isNaN(step)) {
                continue;
            }

            const start = base === "*" ? min : Number.parseInt(base!, 10);

            if (Number.isNaN(start) || start < min || start > max) {
                continue;
            }

            for (let i = start; i <= max; i += step) {
                values.push(i);
            }
        } else if (part.includes("-")) {
            const [startString, endString] = part.split("-", 2);
            const s = Number.parseInt(startString!, 10);
            const end = Number.parseInt(endString!, 10);

            if (Number.isNaN(s) || Number.isNaN(end)) {
                continue;
            }

            // Clamp to valid range
            const clampedStart = Math.max(s, min);
            const clampedEnd = Math.min(end, max);

            for (let i = clampedStart; i <= clampedEnd; i += 1) values.push(i);
        } else {
            const value = Number.parseInt(part, 10);

            if (!Number.isNaN(value) && value >= min && value <= max) {
                values.push(value);
            }
        }
    }

    // Fallback: if no valid values parsed, treat as wildcard
    if (values.length === 0) {
        for (let i = min; i <= max; i += 1) values.push(i);
    }

    return values;
};

/** Every recurrence fires at least this far apart, whatever the expression says — each firing is a full agent run. */
export const MIN_RECURRENCE_INTERVAL_MS = 15 * 60_000;

/**
 * The next time a recurring task should re-run after `after`. The sweep passes
 * its own `now`, never the slot it is serving: a sweep that was down for several
 * slots then runs ONE catch-up and moves on to the next future slot, never a
 * burst of the missed ones (`tasks/AGENTS.md`).
 */
export const nextRecurrenceAt = (cronExpression: string, after: number, timeZone?: string | null): number => {
    let next = getNextCronTime(cronExpression, after, timeZone);

    // Skip firings closer than the floor ("* * * * *" becomes every 15 minutes).
    for (let guard = 0; next - after < MIN_RECURRENCE_INTERVAL_MS && guard < 60; guard += 1) {
        next = getNextCronTime(cronExpression, next, timeZone);
    }

    return next;
};

/**
 * The slot the scheduler would run next after `after` (the same floor as {@link nextRecurrenceAt}), or
 * `undefined` when the expression matches no date. Unlike `nextRecurrenceAt` it never falls back to "an hour
 * later": that fallback keeps a schedule ticking but is not a slot that was ever due.
 */
export const findNextRecurrenceAt = (cronExpression: string, after: number, timeZone?: string | null): number | undefined => {
    let next = findNextCronTime(cronExpression, after, timeZone);

    for (let guard = 0; next !== undefined && next - after < MIN_RECURRENCE_INTERVAL_MS && guard < 60; guard += 1) {
        next = findNextCronTime(cronExpression, next, timeZone);
    }

    return next;
};

/** Whether an hour field names hours in a row, not single times of day: `*`, a step such as every sixth hour, or `9-17` (`9-9` is one time). */
const isIntervalHours = (field: string): boolean =>
    field.startsWith("*") ||
    field.split(",").some((part) => {
        const [from, to] = part.split("-", 2);

        return to !== undefined && from !== to;
    });

/**
 * When the slot a schedule waits on (`pending`, armed in `from`) runs once its person has moved to the zone `to`.
 *
 * A slot is a wall-clock time and keeps it: "tomorrow 09:00" stays tomorrow 09:00 in the new zone. Taking the next match after `now`
 * instead would run today's 09:00 again after a flight west, and lose it after a flight east. A slot whose time has already passed in
 * the new zone is due at once (`now`), so it runs as one catch-up. A slot that is already due is left for the sweep.
 *
 * A schedule whose hour field is `*`, a step or a window of hours is an interval, not a time of day: it keeps its next firing when that is
 * a slot in the new zone too, else it takes the first slot there. Kept by the clock, a window would lose the hours a flight west adds to it.
 */
export const movePendingSlot = (cronExpression: string, pending: number, from: string | null | undefined, to: string, now: number): number => {
    const next = findNextCronTime(cronExpression, now, to);

    if (pending <= now || next === undefined || resolveTimeZone(from) === resolveTimeZone(to)) {
        return pending;
    }

    if (isIntervalHours(cronExpression.trim().split(WHITESPACE_RE)[1]!)) {
        return findNextCronTime(cronExpression, pending - 60_000, to) === pending ? pending : next;
    }

    const { day, hour, minute, month, year } = localParts(pending, resolveTimeZone(from));

    return Math.max(wallTimeToUtc(year, month, day, hour, minute, resolveTimeZone(to)), now);
};
