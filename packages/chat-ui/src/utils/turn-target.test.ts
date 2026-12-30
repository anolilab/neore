import { describe, expect, it } from "vitest";

import { turnTarget } from "./turn-target";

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
