"use client";

import { useLingui } from "@lingui/react/macro";

import { formatClock, parseSchedule } from "../lib/schedule-text";

/**
 * Returns a function that words a task's cron expression with the time zone it is read in: the plain hourly, daily,
 * weekly and monthly shapes and an hourly window, and the expression itself for anything else.
 */
export const useScheduleLabel = (): ((cronExpression: string, zone?: string) => string) => {
    const { i18n, t } = useLingui();

    return (cronExpression: string, zone = "UTC"): string => {
        const parts = parseSchedule(cronExpression);

        if (parts === null) {
            return t`Repeats (${cronExpression}, ${zone})`;
        }

        if (parts.kind === "hourly") {
            const { minute } = parts;

            return minute === 0 ? t`Every hour` : t`Every hour at minute ${minute}`;
        }

        if (parts.kind === "window") {
            const from = formatClock(parts.fromHour, parts.minute);
            const to = formatClock(parts.toHour, parts.minute);

            return parts.weekdaysOnly ? t`Every hour from ${from} to ${to} on weekdays (${zone})` : t`Every hour from ${from} to ${to} (${zone})`;
        }

        const time = formatClock(parts.hour, parts.minute);

        if (parts.kind === "daily") {
            return t`Every day at ${time} (${zone})`;
        }

        if (parts.kind === "weekdays") {
            return t`Weekdays at ${time} (${zone})`;
        }

        if (parts.kind === "monthly") {
            const [monthDay = 1, ...more] = parts.monthDays;

            if (more.length > 0) {
                const number = new Intl.NumberFormat(i18n.locale);
                const days = new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(parts.monthDays.map((day) => number.format(day)));

                return t`On days ${days} of the month at ${time} (${zone})`;
            }

            // The scheduler skips a month without the date, so days 29 to 31 do not run every month.
            if (monthDay > 28) {
                return t`Day ${monthDay} of the months that have one, at ${time} (${zone})`;
            }

            return t`Day ${monthDay} of every month at ${time} (${zone})`;
        }

        // 2024-01-07 was a Sunday.
        const weekday = new Intl.DateTimeFormat(i18n.locale, { timeZone: "UTC", weekday: "long" }).format(new Date(Date.UTC(2024, 0, 7 + parts.weekday)));

        return t`Every ${weekday} at ${time} (${zone})`;
    };
};
