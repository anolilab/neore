import { describe, expect, it } from "vitest";

import { inBatches } from "./id-batches";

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
});
