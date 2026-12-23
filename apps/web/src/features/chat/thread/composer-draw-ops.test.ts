import { describe, expect, it, vi } from "vitest";

import type { DrawOp } from "./composer-draw-ops";
import { fitAnnotatedSize, isAnnotatableImage, paintOps } from "./composer-draw-ops";

const fakeContext = () => {
    const modes: string[] = [];
    const context = {
        arc: vi.fn(),
        beginPath: vi.fn(),
        clearRect: vi.fn(),
        closePath: vi.fn(),
        fill: vi.fn(),
        fillText: vi.fn(),
        lineTo: vi.fn(),
        moveTo: vi.fn(),
        restore: vi.fn(),
        save: vi.fn(),
        stroke: vi.fn(),
        strokeText: vi.fn(),
        set globalCompositeOperation(mode: string) {
            modes.push(mode);
        },
    };

    return { context, modes };
};

const paint = (ops: DrawOp[]) => {
    const fake = fakeContext();

    paintOps(fake.context as unknown as CanvasRenderingContext2D, ops, 100, 100);

    return fake;
};

const text: DrawOp = { at: { x: 1, y: 2 }, color: "#000000", size: 30, text: "before", type: "text" };

describe("paintOps", () => {
    it("paints only what came after the last clear", () => {
        const { context } = paint([text, { type: "clear" }, { ...text, text: "after" }]);

        expect(context.fillText.mock.calls).toStrictEqual([["after", 1, 2]]);
    });

    it("erases drawing by taking the layer away, not by painting over the picture", () => {
        const { modes } = paint([{ color: "#000000", points: [{ x: 1, y: 1 }], type: "eraser", width: 6 }]);

        expect(modes).toStrictEqual(["destination-out"]);
    });

    it("points an arrow's head at where the drag ended", () => {
        const { context } = paint([{ color: "#ef4444", from: { x: 0, y: 0 }, to: { x: 80, y: 0 }, type: "arrow", width: 4 }]);

        expect(context.moveTo).toHaveBeenLastCalledWith(80, 0);
        expect(context.closePath).toHaveBeenCalledTimes(1);
    });
});

describe("fitAnnotatedSize", () => {
    it("keeps a small image and scales a large one by its longest side", () => {
        expect(fitAnnotatedSize(640, 480)).toStrictEqual({ height: 480, width: 640 });
        expect(fitAnnotatedSize(4096, 1024)).toStrictEqual({ height: 512, width: 2048 });
    });
});

describe("isAnnotatableImage", () => {
    it("takes still raster images only", () => {
        expect(
            ["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml", "text/plain"].filter((type) => isAnnotatableImage({ type })),
        ).toStrictEqual(["image/png", "image/jpeg", "image/webp"]);
    });
});
