import { describe, expect, it } from "vitest";

import { followUpProblem, parseFollowUpInstant } from "./follow-up-input";

const NOW = Date.UTC(2026, 0, 5, 12, 0);

describe(parseFollowUpInstant, () => {
    it("reads a valid instant with its offset", () => {
        expect(parseFollowUpInstant("2026-12-11T09:00:00+01:00")).toBe(Date.UTC(2026, 11, 11, 8, 0));
        expect(parseFollowUpInstant("2026-12-11T09:00Z")).toBe(Date.UTC(2026, 11, 11, 9, 0));
        expect(parseFollowUpInstant("2026-12-11T09:00:30.250-05:30")).toBe(Date.UTC(2026, 11, 11, 14, 30, 30, 250));
    });

    it.each([
        ["February 30", "2026-02-30T09:00:00Z"],
        ["February 31", "2026-02-31T09:00:00+01:00"],
        ["April 31", "2026-04-31T09:00:00Z"],
        ["June 31", "2026-06-31T09:00:00Z"],
        ["a leap day in a year that has none", "2027-02-29T09:00:00Z"],
        ["a leap day in a century year that has none", "2100-02-29T09:00:00Z"],
        ["month 13", "2026-13-01T09:00:00Z"],
        ["month 0", "2026-00-10T09:00:00Z"],
        ["day 0", "2026-05-00T09:00:00Z"],
        ["hour 24", "2026-05-10T24:00:00Z"],
        ["minute 60", "2026-05-10T09:60:00Z"],
        ["second 60", "2026-05-10T09:00:60Z"],
        ["an offset hour past 23", "2026-05-10T09:00:00+24:00"],
        ["an offset minute past 59", "2026-05-10T09:00:00+01:60"],
    ])("rejects %s, which Date.parse would move to another day", (_name, when) => {
        expect(parseFollowUpInstant(when)).toBeUndefined();
    });

    it.each([
        ["a leap day in a leap year", "2028-02-29T09:00:00Z", Date.UTC(2028, 1, 29, 9, 0)],
        ["a leap day in a year divisible by 400", "2400-02-29T09:00:00Z", Date.UTC(2400, 1, 29, 9, 0)],
        ["the 31st of a long month", "2026-07-31T09:00:00Z", Date.UTC(2026, 6, 31, 9, 0)],
        ["the 30th of April", "2026-04-30T09:00:00Z", Date.UTC(2026, 3, 30, 9, 0)],
        ["the last minute of the year", "2026-12-31T23:59:59Z", Date.UTC(2026, 11, 31, 23, 59, 59)],
        ["the first instant of the year", "2027-01-01T00:00:00Z", Date.UTC(2027, 0, 1, 0, 0)],
        ["the widest offsets", "2026-05-10T09:00:00+23:59", Date.UTC(2026, 4, 9, 9, 1)],
    ])("still accepts %s", (_name, when, expected) => {
        expect(parseFollowUpInstant(when)).toBe(expected);
    });

    it("refuses a time with no explicit offset or a different shape", () => {
        expect(parseFollowUpInstant("2026-12-11T09:00:00")).toBeUndefined();
        expect(parseFollowUpInstant("2026-12-11")).toBeUndefined();
        expect(parseFollowUpInstant("Dec 11 2026 09:00 UTC")).toBeUndefined();
    });
});

describe(followUpProblem, () => {
    const reminder = (when: string) => {
        return { instructions: "Chase the invoice", kind: "reminder" as const, title: "Invoice", when };
    };

    it("holds the reminder's bounds to the millisecond: a minute ahead is the earliest, five years the latest", () => {
        const at = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();
        const fiveYears = 5 * 365 * 24 * 60 * 60 * 1000;

        expect(followUpProblem(reminder(at(-1)), NOW)).toContain("a minute");
        expect(followUpProblem(reminder(at(59_999)), NOW)).toContain("a minute");
        expect(followUpProblem(reminder(at(60_000)), NOW)).toBeUndefined();
        expect(followUpProblem(reminder(at(fiveYears)), NOW)).toBeUndefined();
        expect(followUpProblem(reminder(at(fiveYears + 1)), NOW)).toContain("five years");
    });

    it("takes a recurring task only with the zone its schedule is meant in", () => {
        const task = { cron: "0 9 * * 1", instructions: "Summarise last week", kind: "task" as const, title: "Weekly" };

        expect(followUpProblem({ ...task, timezone: "Europe/Berlin" }, NOW)).toBeUndefined();
        expect(followUpProblem(task, NOW)).toContain("IANA name");
        expect(followUpProblem({ ...task, timezone: "Berlin time" }, NOW)).toContain("IANA name");
        expect(followUpProblem({ ...reminder("2026-02-28T09:00:00Z"), timezone: "Europe/Berlin" }, NOW)).toBeUndefined();
    });

    it("refuses a reminder on a date that does not exist, instead of setting it for the next real day", () => {
        expect(followUpProblem(reminder("2026-02-30T09:00:00Z"), NOW)).toContain("ISO 8601");
        expect(followUpProblem(reminder("2026-04-31T09:00:00+02:00"), NOW)).toContain("ISO 8601");
        expect(followUpProblem(reminder("2026-02-28T09:00:00Z"), NOW)).toBeUndefined();
        expect(followUpProblem(reminder("2028-02-29T09:00:00Z"), NOW)).toBeUndefined();
    });
});
