import { describe, expect, it } from "vitest";

import { formatMoment, nextFiring, usableTimeZone } from "./follow-up-schedule";

/** A Wednesday, 2026-12-02 12:00 UTC. */
const NOW = Date.UTC(2026, 11, 2, 12, 0);

/** The moment's weekday, day of month and clock in a zone, the way the card reads it. */
const localParts = (at: number, timeZone: string) => {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", { day: "numeric", hour: "2-digit", hourCycle: "h23", minute: "2-digit", timeZone, weekday: "long" })
            .formatToParts(new Date(at))
            .map((part) => [part.type, part.value]),
    );

    return { clock: `${parts.hour}:${parts.minute}`, day: Number(parts.day), weekday: parts.weekday };
};

describe(nextFiring, () => {
    it("finds the next real instant of a plain schedule, in UTC", () => {
        expect(nextFiring("0 9 * * *", NOW)).toBe(Date.UTC(2026, 11, 3, 9, 0));
        expect(nextFiring("0 13 * * *", NOW)).toBe(Date.UTC(2026, 11, 2, 13, 0));
        expect(nextFiring("30 * * * *", NOW)).toBe(Date.UTC(2026, 11, 2, 12, 30));
        expect(nextFiring("0 * * * *", NOW)).toBe(Date.UTC(2026, 11, 2, 13, 0));
        expect(nextFiring("0 9 * * 1-5", Date.UTC(2026, 11, 4, 12, 0))).toBe(Date.UTC(2026, 11, 7, 9, 0));
    });

    it("skips a month that has no such day, and answers null for a shape it does not read", () => {
        expect(nextFiring("0 8 31 * *", Date.UTC(2026, 10, 15))).toBe(Date.UTC(2026, 11, 31, 8, 0));
        expect(nextFiring("*/5 9 * * 1,3", NOW)).toBeNull();
    });

    describe("a weekly schedule whose UTC time crosses local midnight", () => {
        // 23:00 UTC on a Monday is already Tuesday for a zone ahead of UTC.
        it("runs on the zone's Tuesday when the zone is ahead of UTC", () => {
            const at = nextFiring("0 23 * * 1", NOW)!;

            expect(localParts(at, "UTC")).toStrictEqual({ clock: "23:00", day: 7, weekday: "Monday" });
            expect(localParts(at, "Europe/Berlin")).toStrictEqual({ clock: "00:00", day: 8, weekday: "Tuesday" });
            expect(formatMoment(at, "en-US", "Europe/Berlin")).toContain("Tuesday");
        });

        // 01:00 UTC on a Monday is still Sunday evening for a zone behind UTC.
        it("runs on the zone's Sunday when the zone is behind UTC", () => {
            const at = nextFiring("0 1 * * 1", NOW)!;

            expect(localParts(at, "UTC").weekday).toBe("Monday");
            expect(localParts(at, "America/Los_Angeles")).toStrictEqual({ clock: "17:00", day: 6, weekday: "Sunday" });
            expect(formatMoment(at, "en-US", "America/Los_Angeles")).toContain("Sunday");
        });
    });

    describe("a monthly schedule whose UTC time crosses local midnight", () => {
        it("runs on the 16th for a zone ahead of UTC when it is the 15th at 23:00 UTC", () => {
            const at = nextFiring("0 23 15 * *", NOW)!;

            expect(localParts(at, "UTC")).toStrictEqual({ clock: "23:00", day: 15, weekday: "Tuesday" });
            expect(localParts(at, "Asia/Tokyo")).toStrictEqual({ clock: "08:00", day: 16, weekday: "Wednesday" });
            expect(formatMoment(at, "en-US", "Asia/Tokyo")).toContain("December 16");
        });

        it("runs on the 14th for a zone behind UTC when it is the 15th at 01:00 UTC", () => {
            const at = nextFiring("0 1 15 * *", NOW)!;

            expect(localParts(at, "UTC").day).toBe(15);
            expect(localParts(at, "America/Los_Angeles")).toStrictEqual({ clock: "17:00", day: 14, weekday: "Monday" });
            expect(formatMoment(at, "en-US", "America/Los_Angeles")).toContain("December 14");
        });
    });
});

describe(usableTimeZone, () => {
    it("keeps a zone the runtime knows and falls back to the browser's for none or an unknown one", () => {
        const own = new Intl.DateTimeFormat().resolvedOptions().timeZone;

        expect(usableTimeZone("Asia/Tokyo")).toBe("Asia/Tokyo");
        expect(usableTimeZone(null)).toBe(own);
        expect(usableTimeZone("Not/AZone")).toBe(own);
    });
});
