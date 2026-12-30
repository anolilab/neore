import { describe, expect, it } from "vitest";

import { dayRangesOf, rangeBefore } from "./usage-ranges";

const HOUR = 60 * 60 * 1000;

describe(dayRangesOf, () => {
    it("ends with today in the zone, each day from midnight to midnight", () => {
        // 03:00 UTC on 30 December is still the 29th in New York.
        expect(dayRangesOf(Date.UTC(2026, 11, 30, 3), 2, "America/New_York")).toEqual([
            { from: Date.UTC(2026, 11, 28, 5), name: "2026-12-28", to: Date.UTC(2026, 11, 29, 5) },
            { from: Date.UTC(2026, 11, 29, 5), name: "2026-12-29", to: Date.UTC(2026, 11, 30, 5) },
        ]);
    });

    it("leaves no gap and no overlap over a clock change", () => {
        const ranges = dayRangesOf(Date.UTC(2026, 9, 26, 12), 3, "Europe/Berlin");

        expect(ranges.map(({ from, to }) => (to - from) / HOUR)).toEqual([24, 25, 24]);
        expect(ranges.slice(1).map(({ from }) => from)).toEqual(ranges.slice(0, -1).map(({ to }) => to));
        expect(dayRangesOf(Date.UTC(2026, 2, 29, 12), 1, "Europe/Berlin").map(({ from, to }) => (to - from) / HOUR)).toEqual([23]);
    });

    it("reads an unknown or unset zone as UTC", () => {
        const utc = [{ from: Date.UTC(2026, 11, 30), name: "2026-12-30", to: Date.UTC(2026, 11, 31) }];

        expect(dayRangesOf(Date.UTC(2026, 11, 30, 3), 1, undefined)).toEqual(utc);
        expect(dayRangesOf(Date.UTC(2026, 11, 30, 3), 1, "Mars/Base")).toEqual(utc);
    });
});

describe(rangeBefore, () => {
    it("is as many days before, up to the time of day it is now", () => {
        expect(rangeBefore(Date.UTC(2026, 11, 30, 3, 20), 7, "America/New_York")).toEqual({
            from: Date.UTC(2026, 11, 16, 5),
            name: "before",
            to: Date.UTC(2026, 11, 23, 3, 20),
        });
    });

    it("is absent when the gateway no longer keeps it", () => {
        expect(rangeBefore(Date.UTC(2026, 11, 30), 45, "UTC")).toBeDefined();
        expect(rangeBefore(Date.UTC(2026, 11, 30), 46, "UTC")).toBeUndefined();
    });
});
