/** When the hero's request should be done: at once, as a chat, or again and again, as a task. */
export type When = "monday" | "night" | "now" | "weekdays";

/** The hour of the visitor's own day, and the days in cron's numbers (1 is Monday). */
const RHYTHMS = {
    monday: { from: 1, hour: 7, to: 1 },
    night: { from: undefined, hour: 2, to: undefined },
    weekdays: { from: 1, hour: 6, to: 5 },
} as const;

export const hourOf = (when: Exclude<When, "now">): number => RHYTHMS[when].hour;

/**
 * The cron expression the app keeps, which is in UTC. Where the visitor's hour falls on another day there, the days move with
 * it: Monday at 7:00 in Tokyo is Sunday at 22:00 UTC. It is right for the offset of `now`, so it moves by an hour when the clocks
 * change, as every task schedule does.
 */
export const cronFor = (when: Exclude<When, "now">, now = new Date()): string => {
    const { from, hour, to } = RHYTHMS[when];
    const at = new Date(now);

    at.setHours(hour, 0, 0, 0);

    const time = `${String(at.getUTCMinutes())} ${String(at.getUTCHours())}`;

    if (from === undefined) {
        return `${time} * * *`;
    }

    // -1, 0 or 1 day, also across the end of a month or a week.
    const shift = Math.round(
        (Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) - Date.UTC(at.getFullYear(), at.getMonth(), at.getDate())) / 86_400_000,
    );

    return `${time} * * ${from === to ? String(from + shift) : `${String(from + shift)}-${String(to + shift)}`}`;
};
