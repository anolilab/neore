import { afterEach, describe, expect, it, vi } from "vitest";

import { parseSchedule } from "@/features/tasks/lib/schedule-text";

import { cronFor } from "./hero-schedule";

const WINTER = new Date("2026-12-25T12:00:00Z");

describe("cronFor", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it.each([
        ["Europe/Berlin", "0 1 * * *", "0 5 * * 1-5", "0 6 * * 1"],
        // The same hours are the day before in UTC.
        ["Asia/Tokyo", "0 17 * * *", "0 21 * * 0-4", "0 22 * * 0"],
        ["Asia/Kolkata", "30 20 * * *", "30 0 * * 1-5", "30 1 * * 1"],
        ["America/Los_Angeles", "0 10 * * *", "0 14 * * 1-5", "0 15 * * 1"],
    ])("keeps the visitor's hour in %s", (zone, night, weekdays, monday) => {
        vi.stubEnv("TZ", zone);

        expect(cronFor("night", WINTER)).toBe(night);
        expect(cronFor("weekdays", WINTER)).toBe(weekdays);
        expect(cronFor("monday", WINTER)).toBe(monday);
    });

    it("moves the days on the first of a month too", () => {
        vi.stubEnv("TZ", "Asia/Tokyo");

        expect(cronFor("monday", new Date("2027-01-01T03:00:00Z"))).toBe("0 22 * * 0");
    });

    it("gives a schedule the app can say in words", () => {
        vi.stubEnv("TZ", "Asia/Tokyo");

        expect(parseSchedule(cronFor("monday", WINTER))).toEqual({ hour: 22, kind: "weekly", minute: 0, weekday: 0 });
    });
});
