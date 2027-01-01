import { describe, expect, it } from "vitest";

import { pixelRatioFor } from "./canvas-pixels";

describe("pixelRatioFor", () => {
    it("draws a design as finely as the screen shows it", () => {
        expect(pixelRatioFor({ height: 1080, width: 1080 }, 2)).toBe(2);
        expect(pixelRatioFor({ height: 300, width: 300 }, 1)).toBe(1);
    });

    it("keeps a design zoomed on a phone within what a canvas may hold, whatever its shape", () => {
        for (const size of [
            { height: 1080 * 5, width: 1080 * 5 },
            { height: 1920 * 5, width: 1080 * 5 },
        ]) {
            const ratio = pixelRatioFor(size, 3);

            expect(size.width * ratio * size.height * ratio).toBeCloseTo(4096 * 4096, -1);
        }
    });
});
