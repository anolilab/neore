import { describe, expect, it, vi } from "vitest";

import { paintOver } from "./develop";

vi.mock("electron", () => {
    return { nativeImage: {} };
});

/** Which dots of a picture were painted, a row a line. */
const painted = (size: { height: number; width: number }, boxes: { height: number; width: number; x: number; y: number }[], scale: number): string[] => {
    const bitmap = Buffer.alloc(size.width * size.height * 4, 1);

    paintOver(bitmap, size, boxes, scale);

    return Array.from({ length: size.height }, (_row, y) =>
        Array.from({ length: size.width }, (_dot, x) => (bitmap.subarray((y * size.width + x) * 4, (y * size.width + x) * 4 + 4).every((byte) => byte === 0x80) ? "#" : ".")).join(""),
    );
};

describe("painting over what is not to be seen", () => {
    it("covers the box with a margin, whole dots of it, in the measure of the picture", () => {
        expect(painted({ height: 8, width: 10 }, [{ height: 1, width: 1, x: 4, y: 4 }], 1)).toEqual([
            "..........",
            "..........",
            "..#####...",
            "..#####...",
            "..#####...",
            "..#####...",
            "..#####...",
            "..........",
        ]);
        expect(painted({ height: 4, width: 5 }, [{ height: 1, width: 1, x: 4, y: 4 }], 0.5)).toEqual([".....", ".###.", ".###.", ".###."]);
    });

    it("stays inside the picture for a box that is partly or wholly outside", () => {
        expect(painted({ height: 2, width: 4 }, [{ height: 100, width: 3, x: -5, y: -50 }], 1)).toEqual(["....", "...."]);
        expect(painted({ height: 2, width: 4 }, [{ height: 100, width: 4, x: -5, y: -50 }], 1)).toEqual(["#...", "#..."]);
        expect(painted({ height: 2, width: 4 }, [{ height: 5, width: 5, x: 100, y: 100 }], 1)).toEqual(["....", "...."]);
    });
});
