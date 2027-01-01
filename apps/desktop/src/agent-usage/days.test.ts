import { describe, expect, it } from "vitest";

import { addDays, cutDays, dayOf, daysBetween, isZone } from "./days";

const HOUR = 60 * 60 * 1000;

describe("cutDays", () => {
    it("cuts days in the zone, as long as they are when the clocks change", () => {
        expect(cutDays(["2026-03-28", "2026-03-29", "2026-10-25"], "Europe/Berlin")).toEqual([
            { from: Date.parse("2026-03-28T00:00:00+01:00"), key: "2026-03-28", to: Date.parse("2026-03-29T00:00:00+01:00") },
            { from: Date.parse("2026-03-29T00:00:00+01:00"), key: "2026-03-29", to: Date.parse("2026-03-29T00:00:00+01:00") + 23 * HOUR },
            { from: Date.parse("2026-10-25T00:00:00+02:00"), key: "2026-10-25", to: Date.parse("2026-10-25T00:00:00+02:00") + 25 * HOUR },
        ]);
    });

    it("begins a day at one where midnight is skipped, and leaves out a day a zone never had", () => {
        // Cairo's clocks go from 23:59 to 01:00.
        const [skipped] = cutDays(["2024-04-26"], "Africa/Cairo");

        expect(skipped).toEqual({ from: Date.parse("2024-04-26T01:00:00+03:00"), key: "2024-04-26", to: Date.parse("2024-04-27T00:00:00+03:00") });
        expect(cutDays(["2011-12-29", "2011-12-30", "2011-12-31"], "Pacific/Apia").map(({ key }) => key)).toEqual(["2011-12-29", "2011-12-31"]);
    });

    it("reaches the zones furthest from UTC", () => {
        for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12"]) {
            const [day] = cutDays(["2026-05-05"], zone);

            expect([dayOf((day?.from ?? 0) - 1, zone), dayOf(day?.from ?? 0, zone), dayOf((day?.to ?? 0) - 1, zone)]).toEqual(["2026-05-04", "2026-05-05", "2026-05-05"]);
        }
    });
});

it("counts days over the end of a month and a year", () => {
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(daysBetween("2026-12-30", "2027-01-01")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01"]);
    expect(daysBetween("2026-12-30", "2026-12-29")).toEqual([]);
});

it("knows a zone from any other text", () => {
    expect([isZone("Europe/Berlin"), isZone("UTC"), isZone("Mars/Base"), isZone(""), isZone(1)]).toEqual([true, true, false, false, false]);
});
