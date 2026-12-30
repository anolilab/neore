import type { Period, UsageBar } from "@neore/client-runtime/device-usage";
import { formatDate, formatNumber, formatTime } from "@neore/ui/utils/locale-format";
import { barY, defineChart } from "@tanstack/charts";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";

import { OTHERS_COLOR } from "./segments";

/** When a bar begins, in words. */
export const formatBarStart = (from: number, period: Period, locale: string): string =>
    period === "week" ? formatDate(from, locale, { weekday: "short" }) : formatTime(from, locale, { hour: "2-digit", minute: "2-digit" });

/** The first, the middle and the last bar are named. */
const labelled = (bars: ReadonlyArray<UsageBar>): string[] => {
    const places = [0, Math.floor((bars.length - 1) / 2), bars.length - 1];

    return [...new Set(places)].flatMap((place) => (bars[place] === undefined ? [] : [String(bars[place].from)]));
};

/** One column per step of the period, the slow ones in the warning colour. A time that was not measured has none. */
export const pastChartDefinition = (bars: ReadonlyArray<UsageBar>, period: Period, locale: string) => {
    const columns = bars.map((bar) => {
        return { from: String(bar.from), isSlow: bar.slow !== undefined, used: bar.used ?? 0 };
    });
    const starts = labelled(bars);

    return defineChart({
        focus: "group-x",
        focusRing: false,
        margin: { left: 0, top: 8 },
        marks: [
            barY(columns, {
                fill: (column) => (column.isSlow ? "var(--warning)" : OTHERS_COLOR),
                id: "used",
                maxThickness: 24,
                radius: { end: 3 },
                states: [{ style: { opacity: 0.4 }, when: { focus: "unmatched" } }],
                x: "from",
                y: "used",
            }),
        ],
        maxFocusDistance: Infinity,
        scales: {
            x: {
                axis: {
                    line: { stroke: "var(--border)", strokeOpacity: 1 },
                    tickLabels: { fontSize: 12, opacity: 1, thin: { minGap: 12, priority: "ends" } },
                    ticks: { format: (from) => formatBarStart(Number(from), period, locale), line: false, values: starts },
                },
                scale: () => scaleBand<string>().paddingInner(0.25),
            },
            y: {
                axis: {
                    line: false,
                    tickLabels: { fontSize: 12, opacity: 1 },
                    ticks: { format: (value) => formatNumber(value, locale, { style: "percent" }), line: false, values: [0.5, 1] },
                },
                grid: { stroke: "var(--border)", strokeOpacity: 1 },
                scale: scaleLinear().domain([0, 1]),
                side: "right",
            },
        },
        theme: { foreground: "var(--foreground)", muted: "var(--muted-foreground)" },
    });
};
