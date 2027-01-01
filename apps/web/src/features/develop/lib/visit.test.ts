import { describe, expect, it } from "vitest";

import type { PullRef } from "./queue";
import { listedKeysOf, placeInVisit } from "./visit";

const ref = (number: number): PullRef => {
    return { key: `example/shop#${String(number)}`, number, repository: "example/shop", title: `Title ${String(number)}` };
};
const order = [1, 2, 3, 4].map((number) => ref(number));
const at = (number: number, extra: Partial<Parameters<typeof placeInVisit>[0]> = {}) =>
    placeInVisit({ current: { number, repository: "Example/Shop" }, listed: undefined, live: [], order, skipped: new Set(), ...extra });

describe("placeInVisit", () => {
    it("counts from the start of the visit and names the next", () => {
        expect(at(2)).toEqual({ next: order[2], position: { at: 2, of: 4 } });
    });

    it("has no next after the last", () => {
        expect(at(4).next).toBeUndefined();
    });

    it("keeps the place of the one being read when it leaves the lists, and passes over the ones that left or were put back", () => {
        const listed = new Set([order[3]?.key ?? ""]);
        const skipped = new Set([order[2]?.key ?? ""]);

        expect(at(1, { listed, skipped })).toEqual({
            next: order[3],
            position: { at: 1, of: 4 },
        });
    });

    it("offers the first of the live queue for one opened by a link, without a position", () => {
        const live = [{ ...ref(9), key: "example/shop#9" }] as never;

        expect(at(7, { live })).toEqual({ next: ref(9), position: null });
        expect(at(9, { live }).next).toBeUndefined();
    });
});

describe("listedKeysOf", () => {
    const read = (status: "failed" | "off" | "ok" | "pending", numbers: number[] = [], hasNext = false) => {
        return {
            hasNext,
            items: numbers.map((number) => {
                return { number, repository: "Example/Shop" };
            }),
            status,
        };
    };

    it("holds every pull request of the lists, once every offered list was read", () => {
        expect(listedKeysOf([read("ok", [1, 2]), read("off"), read("ok", [2, 3])])).toEqual(new Set(["example/shop#1", "example/shop#2", "example/shop#3"]));
    });

    it.each<[string, ReturnType<typeof read>]>([
        ["a list that failed", read("failed")],
        ["a list still loading", read("pending")],
        ["a list with more pages", read("ok", [1], true)],
    ])("is not known with %s: none of the others is taken to have left", (_name, other) => {
        expect(listedKeysOf([read("ok", [1]), other])).toBeUndefined();
    });
});
