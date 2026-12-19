import { describe, expect, it } from "vitest";

import { IDS_PER_READ, inBatches } from "./id-batches";

const idsOf = (count: number) => Array.from({ length: count }, (_, index) => `id-${index}`);

describe("inBatches", () => {
    it.each([
        [0, []],
        [90, [90]],
        [91, [90, 1]],
        [181, [90, 90, 1]],
    ])("splits %i ids into runs of %j", (count, sizes) => {
        expect(inBatches(idsOf(count)).map((batch) => batch.length)).toStrictEqual(sizes);
    });

    it("keeps the order of the ids across runs", () => {
        const ids = idsOf(181);

        expect(inBatches(ids).flat()).toStrictEqual(ids);
    });

    it("keeps a read's ids under D1's 100 bound parameters, with room for the query's own", () => {
        expect(IDS_PER_READ).toBe(90);
    });
});
