import { describe, expect, it } from "vitest";

import { readStep } from "./window-input.js";

const screen = { height: 10, width: 5 };

describe(readStep, () => {
    it("takes the steps the page can make, on the screen main showed it", () => {
        expect(readStep({ at: { x: 0.5, y: 1 }, do: "tap", screen: { height: 1, width: 1 } }, screen)).toStrictEqual({ at: { x: 0.5, y: 1 }, do: "tap", screen });
        expect(readStep({ at: { x: 0, y: 0 }, do: "swipe", ms: 1e9, to: { x: 1, y: 1 } }, screen)).toMatchObject({ ms: 3000 });
        expect(readStep({ do: "key", key: "home" }, undefined)).toStrictEqual({ do: "key", key: "home" });
    });

    it("refuses anything else", () => {
        for (const step of [
            undefined,
            {},
            { at: { x: 2, y: 0 }, do: "tap" },
            { at: { x: NaN, y: 0 }, do: "tap" },
            { at: { x: "0", y: 0 }, do: "tap" },
            { at: { x: 0, y: 0 }, do: "swipe", ms: Infinity, to: { x: 0, y: 0 } },
            { do: "key", key: "power; id" },
            { do: "type", text: "x".repeat(1001) },
        ]) {
            expect(() => readStep(step, screen)).toThrow("not a step");
        }

        expect(() => readStep({ at: { x: 0, y: 0 }, do: "tap" }, undefined)).toThrow("not a step");
    });
});
