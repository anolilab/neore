const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Narrow writes a month as a bare "m", which reads as minutes, so months take the short unit ("2 mths" in English).
const COMPACT_UNITS: ReadonlyArray<[NonNullable<Intl.NumberFormatOptions["unit"]>, number, "narrow" | "short"]> = [
    ["year", 365 * DAY, "narrow"],
    ["month", 30 * DAY, "short"],
    ["week", 7 * DAY, "narrow"],
    ["day", DAY, "narrow"],
    ["hour", HOUR, "narrow"],
    ["minute", MINUTE, "narrow"],
];

/** How long ago as short as the locale writes it (2h, 3d, 2 mths), for the right edge of a row. */
export const formatCompactAge = (time: number, locale: string, now: number = Date.now()): string => {
    const elapsed = Math.max(0, now - time);

    for (const [unit, size, unitDisplay] of COMPACT_UNITS) {
        if (elapsed >= size) {
            return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay }).format(Math.floor(elapsed / size));
        }
    }

    return new Intl.NumberFormat(locale, { style: "unit", unit: "minute", unitDisplay: "narrow" }).format(0);
};
