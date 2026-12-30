import { describe, expect, it } from "vitest";

import { placeIn, turnTarget } from "./turn-target";

const ORDER = ["a", "b", "c"];

describe(turnTarget, () => {
    it.each([
        ["the next turn", { id: "a", isStartAbove: false }, "next", "b"],
        ["the first turn from above all of them", { id: undefined, isStartAbove: false }, "next", "a"],
        ["nothing after the last", { id: "c", isStartAbove: true }, "next", undefined],
        ["the turn before", { id: "b", isStartAbove: false }, "previous", "a"],
        ["the start of the turn being read", { id: "b", isStartAbove: true }, "previous", "b"],
        ["nothing before the first", { id: "a", isStartAbove: false }, "previous", undefined],
    ] as const)("goes to %s", (_name, position, direction, target) => {
        expect(turnTarget(ORDER, position, direction)).toBe(target);
    });
});

describe(placeIn, () => {
    const at = (tops: Record<string, number>, { isAtEnd = false, viewTop = 0 } = {}) => {
        return { height: 800, isAtEnd, topOf: (id: string) => tops[id], viewTop };
    };

    it("is the last prompt that has reached the middle of the view, and says when its start is out of sight", () => {
        expect(placeIn(ORDER, at({ a: -900, b: -100, c: 450 }))).toStrictEqual({ id: "b", isStartAbove: true });
        expect(placeIn(ORDER, at({ a: -900, b: 0, c: 450 }))).toStrictEqual({ id: "b", isStartAbove: false });
    });

    it("measures a start against where the list begins, not the window", () => {
        expect(placeIn(ORDER, at({ a: 40 }, { viewTop: 60 }))).toStrictEqual({ id: "a", isStartAbove: true });
    });

    it("is nowhere above the first prompt, and skips one that is not in the list", () => {
        expect(placeIn(ORDER, at({ a: 500 }))).toStrictEqual({ id: undefined, isStartAbove: false });
        expect(placeIn(ORDER, at({ a: -10, c: 100 })).id).toBe("c");
        expect(placeIn(ORDER, at({ x: 0 })).id).toBeUndefined();
    });

    it("counts every prompt on screen at the end of the list, so the newest wins", () => {
        expect(placeIn(ORDER, at({ a: 100, b: 450, c: 600 }, { isAtEnd: true })).id).toBe("c");
        expect(placeIn(ORDER, at({ a: 100, b: 450, c: 900 }, { isAtEnd: true })).id).toBe("b");
    });
});
