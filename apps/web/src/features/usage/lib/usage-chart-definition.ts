import { barY, defineChart } from "@tanstack/charts";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";

import { formatAxis, formatDay } from "./format";
import type { UsageBucket, UsageMetric } from "./usage-series";
import { niceCeiling } from "./usage-series";

/** Two cents, in microdollars: the lowest scale whose half is a whole cent. */
const LOWEST_COST_CEILING = 20_000;

/** The widest a column gets, in pixels. */
const MAX_THICKNESS = 20;

/** The columns named under the chart: about five, evenly spread, the first and last always. */
const labelledStarts = (buckets: UsageBucket[]): string[] => {
    const wanted = Math.min(5, buckets.length);

    return Array.from(
        { length: wanted },
        (_, position) => buckets[wanted === 1 ? 0 : Math.round((position * (buckets.length - 1)) / (wanted - 1))]?.start ?? "",
    );
};

/** One column per bucket, stacked by maker in the makers' colours. The others step back from the one that is picked, by a pointer or the arrow keys. */
export const usageChartDefinition = (buckets: UsageBucket[], metric: UsageMetric, locale: string) => {
    const ceiling = niceCeiling(Math.max(metric === "cost" ? LOWEST_COST_CEILING : 0, ...buckets.map((bucket) => bucket.total)));
    const starts = labelledStarts(buckets);
    // The first date starts where its column starts, the last ends where its column ends, so neither leaves the plot.
    const anchorOf = (start: string): "end" | "middle" | "start" => {
        if (start === starts[0]) {
            return "start";
        }

        return start === starts.at(-1) ? "end" : "middle";
    };
    const parts = buckets.flatMap((bucket) =>
        bucket.parts.map((part) => {
            return { ...part, start: bucket.start };
        }),
    );

    return defineChart({
        focus: "group-x",
        focusRing: false,
        margin: { left: 0, top: 8 },
        marks: [
            barY(parts, {
                fill: (part) => `var(${part.token})`,
                id: "makers",
                maxThickness: MAX_THICKNESS,
                radius: { end: 3 },
                states: [{ style: { opacity: 0.3 }, when: { focus: "unmatched" } }],
                x: "start",
                y: "value",
                z: "key",
            }),
        ],
        maxFocusDistance: Infinity,
        scales: {
            x: {
                axis: {
                    line: { stroke: "var(--border)", strokeOpacity: 1 },
                    tickLabels: {
                        anchor: ({ value }) => anchorOf(value),
                        dx: ({ bandwidth, value }) => {
                            const half = Math.min(bandwidth, MAX_THICKNESS) / 2;

                            return { end: half, middle: 0, start: -half }[anchorOf(value)];
                        },
                        fontSize: 12,
                        opacity: 1,
                        thin: { minGap: 12, priority: "ends" },
                    },
                    ticks: { format: (start) => formatDay(start, locale), line: false, values: starts },
                },
                scale: () => scaleBand<string>().paddingInner(0.4),
            },
            y: {
                axis: {
                    line: false,
                    tickLabels: { fontSize: 12, opacity: 1 },
                    ticks: { format: (value) => formatAxis(value, metric, locale), line: false, values: [ceiling / 2, ceiling] },
                },
                grid: { stroke: "var(--border)", strokeOpacity: 1 },
                scale: scaleLinear().domain([0, ceiling]),
                side: "right",
            },
        },
        theme: { foreground: "var(--foreground)", muted: "var(--muted-foreground)" },
    });
};
