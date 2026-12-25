import { afterEach, describe, expect, it } from "vitest";

import { measureTurnPosition, turnTarget } from "./turn-navigation";

const ORDER = ["a", "b", "c"];

describe("turnTarget", () => {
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

describe("measureTurnPosition", () => {
    const show = (tops: Record<string, number>) => {
        for (const [id, top] of Object.entries(tops)) {
            const row = document.createElement("div");

            row.dataset.listMessageId = id;
            row.getBoundingClientRect = () => new DOMRect(0, top, 100, 20);
            document.body.appendChild(row);
        }
    };

    afterEach(() => document.body.replaceChildren());

    it("steps on from the last target while it is on screen, and measures once it is not", () => {
        // The end of a chat: `b` and `c` are both on screen, and the list cannot scroll `b` up to the reading line.
        show({ a: -900, b: window.innerHeight - 200, c: window.innerHeight - 60 });

        expect(measureTurnPosition(ORDER, "b")).toEqual({ id: "b", isStartAbove: false });
        expect(measureTurnPosition(ORDER, "a").id).not.toBe("a");
    });
});
