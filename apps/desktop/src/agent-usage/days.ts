/** The days of a time zone: which one a time falls on, and where each begins and ends. */

/** One day as the core reads it: from `from` (included) to `to` (not included), in milliseconds. */
export interface CutDay {
    from: number;
    key: string;
    to: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** No zone is further from UTC than this. */
const MOST_OFFSET_MS = 15 * 60 * 60 * 1000;

const formats = new Map<string, Intl.DateTimeFormat>();

const formatOf = (zone: string): Intl.DateTimeFormat => {
    const known = formats.get(zone);

    if (known !== undefined) {
        return known;
    }

    const format = new Intl.DateTimeFormat("en-US", { calendar: "gregory", day: "2-digit", month: "2-digit", numberingSystem: "latn", timeZone: zone, year: "numeric" });

    formats.set(zone, format);

    return format;
};

/** Whether this computer knows the zone. */
export const isZone = (zone: unknown): zone is string => {
    if (typeof zone !== "string" || zone === "") {
        return false;
    }

    try {
        formatOf(zone);

        return true;
    } catch {
        return false;
    }
};

/** The day of `at` in `zone`, as `2026-12-30`. */
export const dayOf = (at: number, zone: string): string => {
    const parts = Object.fromEntries(formatOf(zone).formatToParts(at).map(({ type, value }) => [type, value]));

    return `${parts.year ?? ""}-${parts.month ?? ""}-${parts.day ?? ""}`;
};

export const addDays = (day: string, count: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10);

/** The days from `first` to `last`, both included. */
export const daysBetween = (first: string, last: string): string[] => {
    const days: string[] = [];

    for (let day = first; day <= last; day = addDays(day, 1)) {
        days.push(day);
    }

    return days;
};

/** The first moment of `day` in `zone`. It is searched for, as a day does not begin at midnight everywhere: where the clocks go forward then, it begins at one. */
const startOf = (day: string, zone: string): number => {
    const midnight = Date.parse(`${day}T00:00:00Z`);
    let before = midnight - MOST_OFFSET_MS;
    let from = midnight + MOST_OFFSET_MS;

    while (from - before > 1) {
        const middle = Math.floor((before + from) / 2);

        if (dayOf(middle, zone) < day) {
            before = middle;
        } else {
            from = middle;
        }
    }

    return from;
};

/** `days`, oldest first, as `zone` cuts them. A day the zone never had (it moved over the date line) is left out. */
export const cutDays = (days: ReadonlyArray<string>, zone: string): CutDay[] =>
    days
        .map((key) => {
            return { from: startOf(key, zone), key, to: startOf(addDays(key, 1), zone) };
        })
        .filter(({ from, to }) => from < to);
