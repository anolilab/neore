import { formatDate, formatNumber } from "@neore/ui/utils/locale-format";

import { dayKeyToDate } from "@/features/settings/lib/usage-activity";

import type { UsageMetric } from "./usage-series";

const MICRO = 1_000_000;

/** Tokens as a short number: 1.2K, 3.4M. */
export const formatTokensShort = (value: number, locale: string): string => formatNumber(value, locale, { maximumFractionDigits: 1, notation: "compact" });

/** An amount in microdollars, in the reader's currency format; below a dollar, to the tenth of a cent where that shows something. */
export const formatMoney = (microdollars: number, locale: string): string => {
    const dollars = microdollars / MICRO;

    return formatNumber(dollars, locale, {
        currency: "USD",
        maximumFractionDigits: dollars > 0 && dollars < 1 ? 4 : 2,
        minimumFractionDigits: 2,
        style: "currency",
    });
};

/** The same for a sentence that says "about": from ten dollars on without the cents. */
export const formatMoneyRoughly = (microdollars: number, locale: string): string => {
    const dollars = microdollars / MICRO;

    return dollars < 10 ? formatMoney(microdollars, locale) : formatNumber(dollars, locale, { currency: "USD", maximumFractionDigits: 0, style: "currency" });
};

/** A chart's value: money for the Cost tab, a short token count for the Tokens tab. */
export const formatValue = (value: number, metric: UsageMetric, locale: string): string =>
    metric === "cost" ? formatMoney(value, locale) : formatTokensShort(value, locale);

/** A figure for an axis: whole dollars where it is whole, with cents where it is not. The short sign, as the axis has room for seven characters. */
export const formatAxis = (value: number, metric: UsageMetric, locale: string): string => {
    if (metric === "tokens") {
        return formatTokensShort(value, locale);
    }

    const dollars = value / MICRO;

    return formatNumber(dollars, locale, {
        currency: "USD",
        currencyDisplay: "narrowSymbol",
        maximumFractionDigits: 2,
        minimumFractionDigits: Number.isSafeInteger(dollars) ? 0 : 2,
        style: "currency",
    });
};

export const formatPercent = (share: number, locale: string): string => formatNumber(share, locale, { maximumFractionDigits: 0, style: "percent" });

/** A day key (`2026-12-10`) as "Dec 10" in the reader's language. The key is a date without a time, read as UTC so that no zone moves it. */
export const formatDay = (dayKey: string, locale: string): string =>
    formatDate(dayKeyToDate(dayKey), locale, { day: "numeric", month: "short", timeZone: "UTC" });

/** The same with the year, for a tooltip or a table row. */
export const formatDayLong = (dayKey: string, locale: string): string =>
    formatDate(dayKeyToDate(dayKey), locale, { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" });

/** The oldest day of some rows, which can be a day before the period's first full one; `undefined` without rows. */
export const firstDayOf = (rows: ReadonlyArray<{ date: string }>): string | undefined => rows.map((row) => row.date).toSorted((a, b) => a.localeCompare(b))[0];
