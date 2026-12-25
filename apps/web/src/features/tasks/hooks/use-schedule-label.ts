"use client";

import { useLingui } from "@lingui/react/macro";

import { formatClock, parseSchedule } from "../lib/schedule-text";

/**
 * Returns a function that words a task's cron expression with the time zone it is read in: the plain hourly, daily,
 * weekly and monthly shapes, and the expression itself for anything else.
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

        const time = formatClock(parts.hour, parts.minute);

        if (parts.kind === "daily") {
            return t`Every day at ${time} (${zone})`;
        }

        if (parts.kind === "weekdays") {
            return t`Weekdays at ${time} (${zone})`;
        }

        if (parts.kind === "monthly") {
            const { monthDay } = parts;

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
