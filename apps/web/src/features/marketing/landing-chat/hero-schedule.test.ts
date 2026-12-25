import { describe, expect, it } from "vitest";

import { parseSchedule } from "@/features/tasks/lib/schedule-text";

import { cronFor } from "./hero-schedule";

describe("cronFor", () => {
    it("gives the visitor's own hour, in a schedule the app can say in words", () => {
        expect(parseSchedule(cronFor("night"))).toEqual({ hour: 2, kind: "daily", minute: 0 });
        expect(parseSchedule(cronFor("monday"))).toEqual({ hour: 7, kind: "weekly", minute: 0, weekday: 1 });
        expect(cronFor("weekdays")).toBe("0 6 * * 1-5");
    });
});
