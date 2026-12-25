import { describe, expect, it } from "vitest";

import { makeSmall, MAX_SMALL_CHARS } from "./picture.js";

const picture = { png: Buffer.alloc(1), size: { height: 2400, width: 1080 } };

describe(makeSmall, () => {
    it("keeps the shape and makes a busy screen coarser until it fits whole", () => {
        const tried: number[] = [];
        const small = makeSmall(picture, (_png, { height, width }) => {
            tried.push(height);

            // A tenth of a byte a pixel.
            return Buffer.alloc(Math.round((height * width) / 8));
        });

        expect(tried).toStrictEqual([1000, 900, 800]);
        expect(small).toMatchObject({ height: 800, width: 360 });
        expect(small.data.length).toBeLessThanOrEqual(MAX_SMALL_CHARS);
    });

    it("gives none rather than one cut short, and never makes one larger", () => {
        expect(() => makeSmall(picture, () => Buffer.alloc(MAX_SMALL_CHARS))).toThrow("small enough");
        expect(makeSmall({ png: Buffer.alloc(1), size: { height: 300, width: 200 } }, () => Buffer.alloc(9))).toMatchObject({ height: 300, width: 200 });
    });
});
