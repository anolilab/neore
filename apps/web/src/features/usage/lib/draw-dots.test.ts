import { describe, expect, it } from "vitest";

import type { DotsSpec } from "./draw-dots";
import { BAYER_8, dotOn, layoutCells, paintPixels } from "./draw-dots";
import { filled } from "./filled";

const flat = (value: number, count = 4): number[] => filled(count, value);

describe("the dot pattern", () => {
    it("is the 8 by 8 ordered matrix: every threshold from 0 to 63 once", () => {
        expect(BAYER_8).toHaveLength(64);
        expect(new Set(BAYER_8).size).toBe(64);
        expect(Math.min(...BAYER_8)).toBe(0);
        expect(Math.max(...BAYER_8)).toBe(63);
    });

    it("lights more cells as the level rises, none at 0 and all at 1", () => {
        const lit = (level: number): number => {
            let count = 0;

            for (let y = 0; y < 8; y += 1) {
                for (let x = 0; x < 8; x += 1) {
                    count += dotOn(x, y, level) ? 1 : 0;
                }
            }

            return count;
        };

        expect(lit(0)).toBe(0);
        expect(lit(0.5)).toBe(32);
        expect(lit(1)).toBe(64);
    });

    it("repeats every 8 cells", () => {
        expect(dotOn(3, 5, 0.4)).toBe(dotOn(11, 13, 0.4));
    });
});

describe("layoutCells", () => {
    const area: DotsSpec = { bands: [{ lower: flat(0), token: "--chart-1", upper: flat(0.5) }], mode: "area" };

    it("fills the lower half of a flat half-height area, from the edge down to the foot", () => {
        const grid = layoutCells(20, 40, area);
        const owned = (y: number): number => Array.from({ length: 20 }, (_, x) => grid.band[y * 20 + x]).filter((band) => band === 0).length;

        expect(owned(5)).toBe(0);
        expect(owned(19)).toBe(0);
        expect(owned(21)).toBe(20);
        expect(owned(38)).toBe(20);
    });

    it("draws the same cells for the same data", () => {
        expect(layoutCells(30, 30, area)).toEqual(layoutCells(30, 30, area));
    });

    it("keeps the outline solid and thins the fill below it", () => {
        const grid = layoutCells(16, 40, area);
        const edge = Math.round(0.5 * 39);

        expect(Array.from({ length: 16 }, (_, x) => grid.alpha[edge * 16 + x])).toEqual(filled(16, 255));
        expect(new Set([...grid.alpha].filter((alpha) => alpha > 0 && alpha < 255)).size).toBe(2);
    });

    it("stacks bands without overlap: each cell has one owner, and a gap row separates them", () => {
        const stacked: DotsSpec = {
            bands: [
                { lower: flat(0), token: "--chart-1", upper: flat(0.4) },
                { lower: flat(0.4), token: "--chart-2", upper: flat(1) },
            ],
            mode: "area",
        };
        const grid = layoutCells(10, 50, stacked);
        const column = Array.from({ length: 50 }, (_, y) => grid.band[y * 10 + 4]);

        expect(column.filter((band) => band === 0).length).toBeGreaterThan(15);
        expect(column.filter((band) => band === 1).length).toBeGreaterThan(25);
        // Top down: the upper band, one empty row, then the lower band.
        expect(column.slice(column.indexOf(0) - 2, column.indexOf(0))).toEqual([1, -1]);
    });

    it("draws bars with a gap between them", () => {
        const bars: DotsSpec = { bands: [{ lower: flat(0), token: "--chart-1", upper: [1, 1, 1, 1] }], mode: "bars" };
        const grid = layoutCells(40, 10, bars);
        const bottom = Array.from({ length: 40 }, (_, x) => grid.band[8 * 40 + x]);

        expect(bottom.filter((band) => band === 0).length).toBeLessThan(40);
        expect(bottom.filter((band) => band === 0).length).toBeGreaterThan(30);
        expect(bottom[9]).toBe(-1);
    });

    it("draws nothing for no data or no room", () => {
        expect([...layoutCells(10, 10, { bands: [], mode: "area" }).band].every((band) => band === -1)).toBe(true);
        expect(layoutCells(0, 0, area).alpha).toHaveLength(0);
    });
});

describe("paintPixels", () => {
    it("paints each cell as a whole block of device pixels, so dots are sharp at any pixel ratio", () => {
        const grid = { alpha: Uint8Array.of(255, 0, 0, 128), band: Int8Array.of(0, -1, -1, 0), cols: 2, rows: 2 };

        for (const cellPx of [2, 3, 5]) {
            const size = cellPx * 2;
            const pixels = paintPixels(grid, [[10, 20, 30]], cellPx, size, size);
            const alphaAt = (x: number, y: number): number => pixels[(y * size + x) * 4 + 3] ?? -1;

            expect(alphaAt(0, 0)).toBe(255);
            expect(alphaAt(cellPx - 1, cellPx - 1)).toBe(255);
            expect(alphaAt(cellPx, 0)).toBe(0);
            expect(alphaAt(size - 1, size - 1)).toBe(128);
            expect([...pixels.subarray(0, 3)]).toEqual([10, 20, 30]);
        }
    });
});
