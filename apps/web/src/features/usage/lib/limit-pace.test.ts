import { describe, expect, it } from "vitest";

import { paceOf } from "./limit-pace";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);

describe("paceOf", () => {
    it.each([
        // Half of the ten hours are still to come.
        [0.2, "ahead"],
        [0.44, "ahead"],
        [1 - 55 / 100, "on"],
        [0.46, "on"],
        [0.54, "on"],
        [1 - 45 / 100, "on"],
        [0.9, "under"],
    ])("compares what is left (%d) with the time that is left", (left, pace) => {
        expect(paceOf(left, NOW, NOW + 5 * HOUR, 10 * HOUR)).toEqual({ pace, timeLeft: 0.5 });
    });

    it("stays within the window when the clocks disagree", () => {
        expect(paceOf(1, NOW, NOW + 11 * HOUR, 10 * HOUR)?.timeLeft).toBe(1);
        expect(paceOf(0.5, NOW, NOW - HOUR, 10 * HOUR)?.timeLeft).toBe(0);
    });

    it("says nothing without a share, for a limit that is reached, and without the end or the length of the window", () => {
        expect(paceOf(undefined, NOW, NOW + HOUR, 5 * HOUR)).toBeUndefined();
        expect(paceOf(0, NOW, NOW + HOUR, 5 * HOUR)).toBeUndefined();
        expect(paceOf(0.5, NOW, undefined, HOUR)).toBeUndefined();
        expect(paceOf(0.5, NOW, NOW + HOUR, undefined)).toBeUndefined();
    });
});
