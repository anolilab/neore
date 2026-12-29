import { describe, expect, it } from "vitest";

import { paceOf } from "./limit-pace";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);

describe("paceOf", () => {
    // Half of the ten hours have passed.
    const half = { resetsAt: NOW + 5 * HOUR, windowMs: 10 * HOUR };

    it("says when a limit that is used too fast is empty", () => {
        // 80% in five hours: the other 20% last for an hour and a quarter.
        expect(paceOf({ ...half, left: 0.2 }, NOW)?.emptyAt).toBeCloseTo(NOW + 1.25 * HOUR, -3);
        expect(paceOf({ ...half, left: 0.44 }, NOW)?.emptyAt).toBeLessThan(half.resetsAt);
    });

    it.each([1 - 55 / 100, 0.46, 0.54, 0.9, 1])("does not for one that lasts, or is within five points of it (%d left)", (left) => {
        expect(paceOf({ ...half, left }, NOW)).toEqual({ timeLeft: 0.5 });
    });

    it("stays within the window when the clocks disagree", () => {
        // Nothing of the window has passed, so there is no speed to go by.
        expect(paceOf({ left: 0.5, resetsAt: NOW + 11 * HOUR, windowMs: 10 * HOUR }, NOW)).toEqual({ timeLeft: 1 });
        expect(paceOf({ left: 0.5, resetsAt: NOW - HOUR, windowMs: 10 * HOUR }, NOW)).toEqual({ timeLeft: 0 });
    });

    it("says nothing without a share, for a limit that is reached, and without the end or the length of the window", () => {
        expect(paceOf(half, NOW)).toBeUndefined();
        expect(paceOf({ ...half, left: 0 }, NOW)).toBeUndefined();
        expect(paceOf({ left: 0.5, windowMs: HOUR }, NOW)).toBeUndefined();
        expect(paceOf({ left: 0.5, resetsAt: NOW + HOUR }, NOW)).toBeUndefined();
    });
});
