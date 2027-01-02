/** How long a coding agent had a turn: the monotonic clock's reading, and none where a sleep or a clock change makes it mean something else. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { noteSleep, TurnClock } from "./turn-clock";

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("a turn's clock", () => {
    it("reads the time from its start to its stop, and the first stop stands", () => {
        const clock = new TurnClock();

        vi.advanceTimersByTime(61_000);
        clock.stop();
        vi.advanceTimersByTime(5000);
        clock.stop();

        expect(clock.lengthMs()).toBe(61_000);
    });

    it("ends a turn of the agent's own with the last it was heard, not with the quiet after it", () => {
        const clock = new TurnClock();

        vi.advanceTimersByTime(4000);
        clock.heard();
        vi.advanceTimersByTime(20_000);
        clock.stopAtLastHeard();

        expect(clock.lengthMs()).toBe(4000);
    });

    it("says nothing of a turn the computer slept in, told by the system or seen by the clocks coming apart", () => {
        const told = new TurnClock();
        const apart = new TurnClock();

        noteSleep();
        told.stop();
        // A sleep nobody told of: the wall clock went on, the monotonic one did not (Linux).
        vi.setSystemTime(Date.now() + 60_000);
        apart.stop();

        expect(told.lengthMs()).toBeUndefined();
        expect(apart.lengthMs()).toBeUndefined();
    });

    it("keeps the length of a turn that was over before the computer slept", () => {
        const clock = new TurnClock();

        vi.advanceTimersByTime(3000);
        clock.stop();
        noteSleep();
        vi.setSystemTime(Date.now() + 60_000);

        expect(clock.lengthMs()).toBe(3000);
    });
});
