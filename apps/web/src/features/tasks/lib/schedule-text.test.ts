import { isValidCronExpression } from "@neore/backend/triggers/cron";
import { describe, expect, it } from "vitest";

import { formatClock, monthlyCron, parseSchedule, windowCron } from "./schedule-text";

describe("parseSchedule", () => {
    it.each([
        ["30 * * * *", { kind: "hourly", minute: 30 }],
        ["5 8 * * *", { hour: 8, kind: "daily", minute: 5 }],
        ["0 9 * * 1-5", { hour: 9, kind: "weekdays", minute: 0 }],
        ["15 18 * * 1", { hour: 18, kind: "weekly", minute: 15, weekday: 1 }],
        ["0 7 * * 7", { hour: 7, kind: "weekly", minute: 0, weekday: 0 }],
        ["0 10 1 * *", { hour: 10, kind: "monthly", minute: 0, monthDays: [1] }],
        ["0 10 15,1-3,2 * *", { hour: 10, kind: "monthly", minute: 0, monthDays: [1, 2, 3, 15] }],
        ["0 9-17 * * 1-5", { fromHour: 9, kind: "window", minute: 0, toHour: 17, weekdaysOnly: true }],
        ["30 22-23,0-6 * * *", { fromHour: 22, kind: "window", minute: 30, toHour: 6, weekdaysOnly: false }],
    ])("reads %s", (cron, parts) => {
        expect(parseSchedule(cron)).toEqual(parts);
    });

    it.each([
        "",
        "* * * * *",
        "*/15 * * * *",
        "0,30 9 * * *",
        "0 9 * 6 *",
        "0 9 1 * 1",
        "0 24 * * *",
        "60 9 * * *",
        "0 9 * * 8",
        "0 9 0 * *",
        "0 9 * *",
        "0 9 1-5/2 * *",
        "0 9 5-1 * *",
        "0 9-12,14-17 * * *",
        "0 9-17 1 * *",
    ])("leaves %j to be shown as written", (cron) => {
        expect(parseSchedule(cron)).toBeNull();
    });
});

describe("formatClock", () => {
    it("pads the hour and the minute", () => {
        expect(formatClock(7, 5)).toBe("07:05");
    });
});

describe("the schedules the fields write", () => {
    it.each([
        [monthlyCron({ hour: 9, minute: 5, monthDays: [15, 1] }), "5 9 1,15 * *"],
        [monthlyCron({ hour: 0, minute: 0, monthDays: Array.from({ length: 31 }, (_, index) => index + 1) }), "0 0 1-31 * *"],
        [windowCron({ fromHour: 9, minute: 0, toHour: 17, weekdaysOnly: true }), "0 9-17 * * 1-5"],
        [windowCron({ fromHour: 22, minute: 0, toHour: 6, weekdaysOnly: false }), "0 22-23,0-6 * * *"],
        [windowCron({ fromHour: 8, minute: 0, toHour: 8, weekdaysOnly: false }), "0 8-8 * * *"],
        [windowCron({ fromHour: 23, minute: 0, toHour: 0, weekdaysOnly: false }), "0 23-23,0-0 * * *"],
    ])("is %s, which the scheduler takes and the fields read back", (cron, expected) => {
        expect(cron).toBe(expected);
        expect(isValidCronExpression(cron)).toBe(true);
        expect(["monthly", "window"]).toContain(parseSchedule(cron)?.kind);
    });

    it("stays within the length a task's schedule may have, for the longest choice of days", () => {
        const everyOther = Array.from({ length: 16 }, (_, index) => index * 2 + 1);

        expect(monthlyCron({ hour: 23, minute: 59, monthDays: everyOther }).length).toBeLessThanOrEqual(100);
    });
});
