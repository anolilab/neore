/**
 * Reads the plain cron shapes a suggestion or the schedule fields carry (one fixed minute, at most hourly) into the parts a sentence
 * needs, and writes the two the fields edit back (`monthlyCron`, `windowCron`). Anything else answers `null` and the caller shows the expression itself. Times are in the zone the schedule is read in.
 */
export type ScheduleParts =
    | { hour: number; kind: "daily"; minute: number }
    | { hour: number; kind: "monthly"; minute: number; /** In order, each once. */ monthDays: number[] }
    | { hour: number; kind: "weekdays"; minute: number }
    | { hour: number; kind: "weekly"; minute: number; weekday: number }
    | { kind: "hourly"; minute: number }
    /** Every hour from `fromHour` to `toHour`, both included; past midnight when `toHour` is the earlier one. */
    | { fromHour: number; kind: "window"; minute: number; toHour: number; weekdaysOnly: boolean };

const WHOLE_NUMBER = /^\d{1,2}$/;
const WHITESPACE = /\s+/;

const readNumber = (field: string | undefined, max: number): number | null => {
    if (field === undefined || !WHOLE_NUMBER.test(field)) {
        return null;
    }

    const value = Number(field);

    return value <= max ? value : null;
};

/** A list of days and ranges of them (`1,15` or `1-5,20`), in order and each once; `null` for anything else. */
const readMonthDays = (field: string | undefined): number[] | null => {
    const days = new Set<number>();

    const parts = (field ?? "").split(",");

    for (const part of parts) {
        const [start, end = start, ...rest] = part.split("-");
        const first = readNumber(start, 31);
        const last = readNumber(end, 31);

        if (rest.length > 0 || first === null || last === null || first < 1 || last < first) {
            return null;
        }

        for (let day = first; day <= last; day += 1) {
            days.add(day);
        }
    }

    return [...days].toSorted((a, b) => a - b);
};

const HOUR_RANGE = /^(\d{1,2})-(\d{1,2})$/;
const LAST_HOUR = 23;

/** The hours of a window: `9-17`, or `22-23,0-6` for one past midnight. */
const readWindow = (field: string | undefined): { fromHour: number; toHour: number } | null => {
    const ranges = (field ?? "").split(",").map((part) => {
        const match = HOUR_RANGE.exec(part);
        const from = readNumber(match?.[1], LAST_HOUR);
        const to = readNumber(match?.[2], LAST_HOUR);

        return from === null || to === null || to < from ? null : { from, to };
    });
    const [evening, morning] = ranges;

    if (!evening || ranges.length > 2) {
        return null;
    }

    if (ranges.length === 1) {
        return { fromHour: evening.from, toHour: evening.to };
    }

    // Two ranges are one window only when they meet at midnight, and leave a gap in the day.
    return morning && evening.to === LAST_HOUR && morning.from === 0 && morning.to < evening.from ? { fromHour: evening.from, toHour: morning.to } : null;
};

/** The day fields of a schedule that fires at a fixed time of day. */
const readDays = (monthDayField: string | undefined, weekdayField: string | undefined, hour: number, minute: number): ScheduleParts | null => {
    if (monthDayField === "*") {
        if (weekdayField === "*") {
            return { hour, kind: "daily", minute };
        }

        if (weekdayField === "1-5") {
            return { hour, kind: "weekdays", minute };
        }

        const weekday = readNumber(weekdayField, 7);

        // Both 0 and 7 are Sunday in cron.
        return weekday === null ? null : { hour, kind: "weekly", minute, weekday: weekday % 7 };
    }

    const monthDays = weekdayField === "*" ? readMonthDays(monthDayField) : null;

    return monthDays === null ? null : { hour, kind: "monthly", minute, monthDays };
};

export const parseSchedule = (cronExpression: string): ScheduleParts | null => {
    const fields = cronExpression.trim().split(WHITESPACE);

    if (fields.length !== 5) {
        return null;
    }

    const [minuteField, hourField, monthDayField, monthField, weekdayField] = fields;
    const minute = readNumber(minuteField, 59);

    if (minute === null || monthField !== "*") {
        return null;
    }

    if (hourField === "*") {
        return monthDayField === "*" && weekdayField === "*" ? { kind: "hourly", minute } : null;
    }

    const window = monthDayField === "*" && (weekdayField === "*" || weekdayField === "1-5") ? readWindow(hourField) : null;

    if (window !== null) {
        return { ...window, kind: "window", minute, weekdaysOnly: weekdayField === "1-5" };
    }

    const hour = readNumber(hourField, 23);

    return hour === null ? null : readDays(monthDayField, weekdayField, hour, minute);
};

export const formatClock = (hour: number, minute: number): string => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

/** Days as cron writes them, runs of three and more as a range, so a full month stays short: `1-5,20`. */
const writeDays = (days: ReadonlyArray<number>): string => {
    const runs: number[][] = [];

    const ordered = [...new Set(days)].toSorted((a, b) => a - b);

    for (const day of ordered) {
        const run = runs.at(-1);

        if (run?.at(-1) === day - 1) {
            run.push(day);
        } else {
            runs.push([day]);
        }
    }

    return runs.map((run) => (run.length > 2 ? `${String(run[0])}-${String(run.at(-1))}` : run.join(","))).join(",");
};

/** On these days of the month at one time. `monthDays` holds at least one day. */
export const monthlyCron = ({ hour, minute, monthDays }: { hour: number; minute: number; monthDays: ReadonlyArray<number> }): string =>
    `${String(minute)} ${String(hour)} ${writeDays(monthDays)} * *`;

/** Every hour of a window, on every day or on weekdays. For a window past midnight, "weekdays" is about the day each run falls on. */
export const windowCron = ({ fromHour, minute, toHour, weekdaysOnly }: { fromHour: number; minute: number; toHour: number; weekdaysOnly: boolean }): string => {
    const hours = fromHour <= toHour ? `${String(fromHour)}-${String(toHour)}` : `${String(fromHour)}-${String(LAST_HOUR)},0-${String(toHour)}`;

    return `${String(minute)} ${hours} * * ${weekdaysOnly ? "1-5" : "*"}`;
};
