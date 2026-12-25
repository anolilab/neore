/** When the hero's request should be done: at once, as a chat, or again and again, as a task. */
export type When = "monday" | "night" | "now" | "weekdays";

/** The hour of the visitor's own day, and the days in cron's numbers (1 is Monday). */
const RHYTHMS = {
    monday: { days: "1", hour: 7 },
    night: { days: "*", hour: 2 },
    weekdays: { days: "1-5", hour: 6 },
} as const;

export const hourOf = (when: Exclude<When, "now">): number => RHYTHMS[when].hour;

/** The cron expression of the visitor's own hour: the task keeps the time zone it is read in beside it. */
export const cronFor = (when: Exclude<When, "now">): string => `0 ${String(RHYTHMS[when].hour)} * * ${RHYTHMS[when].days}`;
