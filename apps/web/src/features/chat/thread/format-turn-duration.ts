import { formatNumber } from "@neore/ui/utils/locale-format";

/** A length of time in the reader's own units: seconds, then minutes and seconds, then hours and minutes. A part of zero is left out. */
const formatTurnDuration = (ms: number, locale: string): string => {
    const total = Math.max(1, Math.round(ms / 1000));
    const parts: [number, string][] =
        total < 3600
            ? [
                  [Math.floor(total / 60), "minute"],
                  [total % 60, "second"],
              ]
            : [
                  [Math.floor(total / 3600), "hour"],
                  [Math.floor((total % 3600) / 60), "minute"],
              ];

    return parts
        .filter(([value]) => value > 0)
        .map(([value, unit]) => formatNumber(value, locale, { style: "unit", unit, unitDisplay: "short" }))
        .join(" ");
};

export default formatTurnDuration;
