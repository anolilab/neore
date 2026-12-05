/**
 * The time rules of a reminder a follow-up sets: the earliest and the latest it may be, and the one way an instant is read. Pure and
 * free of any stored data, so the approval card (web) judges a time with the very numbers and parser the creating write uses
 * (`follow-up-input.ts#followUpProblem`), and the two cannot drift.
 */

/** The furthest a reminder may be set, the same bound a time watcher has (`triggers/event-sources/types.ts`). */
export const FOLLOW_UP_MAX_AHEAD_MS = 5 * 365 * 24 * 60 * 60 * 1000;

/** Under a minute ahead is not a reminder the watcher can honour: its checks run on the minute tick. */
export const FOLLOW_UP_MIN_AHEAD_MS = 60 * 1000;

const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:(Z)|([+-])(\d{2}):(\d{2}))$/u;

const isLeapYear = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const daysInMonth = (year: number, month: number): number => [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;

/**
 * The instant an ISO string with an explicit offset names, or `undefined` for anything else. A local time with no offset has no
 * instant, and a date or time that does not exist (February 30, hour 24, second 60) is refused, never moved to the next real one
 * the way `Date.parse` would: the instant is built from the components that were written.
 */
export const parseFollowUpInstant = (when: string): number | undefined => {
    const match = ISO_INSTANT_RE.exec(when);

    if (match === null) {
        return undefined;
    }

    const [year, month, day, hour, minute, second, fraction, offsetSign, offsetHour, offsetMinute] = [
        Number(match[1]),
        Number(match[2]),
        Number(match[3]),
        Number(match[4]),
        Number(match[5]),
        Number(match[6] ?? 0),
        Number(`0.${match[7] ?? "0"}`),
        match[9],
        Number(match[10] ?? 0),
        Number(match[11] ?? 0),
    ];

    if (
        year < 100 ||
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > daysInMonth(year, month) ||
        hour > 23 ||
        minute > 59 ||
        second > 59 ||
        offsetHour > 23 ||
        offsetMinute > 59
    ) {
        return undefined;
    }

    const offsetMs = (offsetHour * 60 + offsetMinute) * 60_000 * (offsetSign === "-" ? -1 : 1);

    return Date.UTC(year, month - 1, day, hour, minute, second, Math.round(fraction * 1000)) - offsetMs;
};
