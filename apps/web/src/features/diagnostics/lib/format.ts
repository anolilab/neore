import { formatNumber } from "@neore/ui/utils/locale-format";

/**
 * A share of the whole computer. Cut, never rounded up: an idle agent reads 0 %, and one that uses a little shows its tenth.
 */
export const formatShare = (share: number, locale: string): string => {
    const digits = share < 0.0995 ? 1 : 0;
    const step = 10 ** (digits + 2);

    return formatNumber(Math.floor(share * step + 1e-9) / step, locale, { maximumFractionDigits: digits, style: "percent" });
};

const KB_PER_GB = 1024 ** 2;
const KB_PER_MB = 1024;

/** As the system's own monitor writes it: a gigabyte is 1024 megabytes. */
export const formatMemory = (kb: number, locale: string): string => {
    const inGb = kb >= 100 * KB_PER_MB;
    const value = kb / (inGb ? KB_PER_GB : KB_PER_MB);

    return formatNumber(value, locale, { maximumFractionDigits: inGb && value < 100 ? 1 : 0, style: "unit", unit: inGb ? "gigabyte" : "megabyte" });
};

/** Bytes a second; nothing for next to none. */
export const formatRate = (bytes: number, locale: string): string => {
    const kb = bytes / 1024;

    if (kb < 1) {
        return formatNumber(0, locale, { style: "unit", unit: "kilobyte-per-second" });
    }

    return kb < KB_PER_MB
        ? formatNumber(kb, locale, { maximumFractionDigits: 0, style: "unit", unit: "kilobyte-per-second" })
        : formatNumber(kb / KB_PER_MB, locale, { maximumFractionDigits: 1, style: "unit", unit: "megabyte-per-second" });
};

const MINUTE = 60_000;

/** For how long something has run, in its largest unit: 12 min, 5 h, 2 days. */
export const formatLasting = (ms: number, locale: string): string => {
    const minutes = Math.max(0, Math.floor(ms / MINUTE));
    const hours = Math.floor(minutes / 60);
    const format = (value: number, unit: string): string => formatNumber(value, locale, { style: "unit", unit, unitDisplay: "short" });

    if (minutes < 60) {
        return format(minutes, "minute");
    }

    return hours < 48 ? format(hours, "hour") : format(Math.floor(hours / 24), "day");
};
