import { formatDateTime } from "@neore/ui/utils/locale-format";

/** A time that has to do with a limit, such as when it resets: the day is named only when it is not today. */
export const formatLimitTime = (at: number, now: number, locale: string): string => {
    const isToday = new Date(at).toDateString() === new Date(now).toDateString();

    return formatDateTime(at, locale, isToday ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
};
