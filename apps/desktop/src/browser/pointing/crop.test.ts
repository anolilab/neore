import { describe, expect, it } from "vitest";

import { cropRegion, paintOutline } from "./crop";

const PAGE = { height: 600, width: 800 };

describe("the part of the page a picture shows", () => {
    it("is the place with 96 of the page around it, at least 320 by 200", () => {
        expect(cropRegion({ height: 300, width: 400, x: 200, y: 150 }, PAGE)).toEqual({ height: 492, width: 592, x: 104, y: 54 });
        expect(cropRegion({ height: 20, width: 20, x: 390, y: 290 }, PAGE)).toEqual({ height: 212, width: 320, x: 240, y: 194 });
    });

    it("moves inwards at each edge and never goes beyond the visible page", () => {
        const corners = [
            { x: 0, y: 0 },
            { x: 780, y: 0 },
            { x: 0, y: 580 },
            { x: 780, y: 580 },
        ];

        for (const corner of corners) {
            const region = cropRegion({ height: 20, width: 20, ...corner }, PAGE);

            expect(region.x).toBeGreaterThanOrEqual(0);
            expect(region.y).toBeGreaterThanOrEqual(0);
            expect(region.x + region.width).toBeLessThanOrEqual(PAGE.width);
            expect(region.y + region.height).toBeLessThanOrEqual(PAGE.height);
        }

        expect(cropRegion({ height: 900, width: 900, x: 0, y: 0 }, PAGE)).toEqual({ height: 600, width: 800, x: 0, y: 0 });
        expect(cropRegion({ height: 10, width: 10, x: 5, y: 5 }, { height: 100, width: 100 })).toEqual({ height: 100, width: 100, x: 0, y: 0 });
    });

    it("draws an outline just outside the place, also at the page's zoom", () => {
        const size = { height: 30, width: 30 };
        const bitmap = Buffer.alloc(size.height * size.width * 4);

        paintOutline(bitmap, size, { height: 10, width: 10, x: 4, y: 4 }, 1.5);

        const inked = (x: number, y: number): boolean => bitmap[(y * size.width + x) * 4 + 2] === 0xff;

        // The place is 6 to 21 in the picture's dots; the outline is the two dots around it.
        expect(inked(4, 4)).toBe(true);
        expect(inked(22, 22)).toBe(true);
        expect(inked(10, 10)).toBe(false);
        expect(inked(6, 6)).toBe(false);
        expect(inked(3, 3)).toBe(false);
        expect(inked(23, 23)).toBe(false);
    });
});
