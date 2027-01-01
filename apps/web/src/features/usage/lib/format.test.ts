import { describe, expect, it } from "vitest";

import { formatAxis } from "./format";
import { niceCeiling } from "./usage-series";

const ticks = (ceiling: number): string[] => [1, 0.75, 0.5, 0.25].map((part) => formatAxis(ceiling * part, "cost", "en"));

describe("formatAxis", () => {
    it.each([
        [40_000, ["$0.04", "$0.03", "$0.02", "$0.01"]],
        [1_000_000, ["$1", "$0.75", "$0.50", "$0.25"]],
        [10_000_000, ["$10", "$7.50", "$5", "$2.50"]],
        [37_000_000, ["$40", "$30", "$20", "$10"]],
    ])("labels the quarters of a scale for %d microdollars without rounding them", (value, labels) => {
        expect(ticks(niceCeiling(value))).toEqual(labels);
    });

    it.each(["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"])("fits beside the chart in %s", (locale) => {
        for (const amount of [7_500_000, 300_000_000, 1_000_000_000]) {
            expect(formatAxis(amount, "cost", locale).length).toBeLessThanOrEqual(7);
        }
    });
});
