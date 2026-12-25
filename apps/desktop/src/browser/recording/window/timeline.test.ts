import { describe, expect, it } from "vitest";

import { createTimeline } from "./timeline";
import { frameTimes } from "./video";

const size = { height: 600, width: 800 };
const STEPS = [
    { at: 0, caption: "Opens", ...size },
    { at: 60_000, caption: "Clicks", click: { x: 100, y: 200 }, ...size },
    { at: 60_100, caption: "Scrolls", ...size },
];

describe("when a recording shows what", () => {
    it("shows each picture for a while, whatever the agent waited for, and moves the pointer to the next click before its result", () => {
        const { at, duration, starts } = createTimeline(STEPS);

        // 2.5 s at most and 1.2 s at least to look, one second for what comes next, three for the last.
        expect(starts).toEqual([0, 3500, 5700]);
        expect(duration).toBe(8700);
        expect(at(0)).toEqual({ caption: "Opens", index: 0 });
        expect(at(2500)).toEqual({ caption: "Clicks", index: 0, pointer: { x: 400, y: 300 } });
        expect(at(2850)).toEqual({ caption: "Clicks", index: 0, pointer: { x: 250, y: 250 } });
        expect(at(3350)).toEqual({ caption: "Clicks", index: 0, pointer: { x: 100, y: 200 }, press: 0.5 });
        // The pointer rests where it clicked.
        expect(at(3500)).toEqual({ caption: "Clicks", index: 1, pointer: { x: 100, y: 200 } });
        expect(at(5000)).toEqual({ caption: "Scrolls", index: 1, pointer: { x: 100, y: 200 } });
        expect(at(99_999)).toEqual({ caption: "Scrolls", index: 2, pointer: { x: 100, y: 200 } });
    });

    it("is empty for a recording of nothing", () => {
        const { at, duration } = createTimeline([]);

        expect(duration).toBe(0);
        expect(at(10)).toEqual({ caption: "", index: 0 });
    });

    it("needs a picture of a video only where something changes, and one a second", () => {
        const times = frameTimes(createTimeline(STEPS));
        const still = times.filter((time) => time < 2400);

        expect(still.length).toBeLessThanOrEqual(3);
        expect(times.filter((time) => time >= 2500 && time < 3500).length).toBeGreaterThan(10);
        expect(times.length).toBeLessThan(40);
    });
});
