import { describe, expect, it } from "vitest";

import { betweenFingers, pinchedZoom, pointUnder, scrollToKeep } from "./two-finger-view";

describe("two fingers on a design", () => {
    it("has a middle and a distance between two fingers, and none for one", () => {
        expect.assertions(2);

        expect(
            betweenFingers([
                { clientX: 10, clientY: 20 },
                { clientX: 40, clientY: 60 },
            ]),
        ).toStrictEqual({ apart: 50, middle: { x: 25, y: 40 } });
        expect(betweenFingers([{ clientX: 10, clientY: 20 }])).toBeUndefined();
    });

    it("zooms by as much as the fingers part, within the limits", () => {
        expect.assertions(4);

        expect(pinchedZoom(0.5, 100, 300)).toBeCloseTo(1.5);
        expect(pinchedZoom(1, 100, 900)).toBe(5);
        expect(pinchedZoom(1, 900, 10)).toBeCloseTo(0.1);
        // Fingers that came down on one spot.
        expect(pinchedZoom(0.7, 0, 80)).toBeCloseTo(0.7);
    });

    it("scrolls so that the point between the fingers stays between them", () => {
        expect.assertions(2);

        const point = pointUnder({ x: 150, y: 250 }, { x: 50, y: 50 }, 0.5);

        expect(point).toStrictEqual({ x: 200, y: 400 });
        // Twice as large and not scrolled yet, the point lies at 450, 850; the fingers have gone on to 170, 240.
        expect(scrollToKeep(point, { x: 170, y: 240 }, { x: 50, y: 50 }, 1)).toStrictEqual({ x: 80, y: 210 });
    });
});
