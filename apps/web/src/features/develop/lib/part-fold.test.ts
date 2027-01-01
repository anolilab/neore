import { describe, expect, it } from "vitest";

import type { ReviewPart } from "./part-fold";
import { partFoldOf } from "./part-fold";

/** Three hunks, headers at positions 0, 3 and 6; a line after each. */
const LINES = ["hunk", "add", "add", "hunk", "add", "add", "hunk", "add"].map((kind) => {
    return { kind };
});
const NONE = new Map<number, number>();
const NO_COMMENTS = new Set<number>();

const part = (more: Partial<ReviewPart> & Pick<ReviewPart, "hunks">): ReviewPart => {
    return { isFirst: false, ...more };
};

const fold = (p: ReviewPart, commented = NO_COMMENTS, opened: ReadonlyMap<number, number> = NONE) => partFoldOf({ commented, lines: LINES, opened, part: p });

describe("partFoldOf", () => {
    it("folds the hunks a part does not show, and leads to the part that does", () => {
        const { folded, leads } = fold(
            part({
                claimedBy: new Map([
                    [0, 0],
                    [3, 1],
                ]),
                hunks: new Set([0]),
                id: 0,
            }),
        );

        expect([...folded]).toEqual([3, 6]);
        expect([...leads]).toEqual([[3, 1]]);
    });

    it("keeps a comment on a hunk no step shows in sight, in the first part only", () => {
        const claimedBy = new Map([[0, 0]]);
        const first = fold(part({ claimedBy, hunks: new Set([0]), id: 0, isFirst: true }), new Set([4]));
        const second = fold(part({ claimedBy, hunks: new Set(), id: 1 }), new Set([4]));

        expect(first.folded.has(3)).toBe(false);
        expect(second.folded.has(3)).toBe(true);
    });

    it("lets a hunk opened by hand in another part win over the first part forcing it open", () => {
        const opened = new Map([[3, 1]]);
        const first = fold(part({ hunks: new Set([0]), id: 0, isFirst: true }), new Set([4]), opened);
        const second = fold(part({ hunks: new Set(), id: 1 }), new Set([4]), opened);

        expect(first.folded.has(3)).toBe(true);
        expect(first.leads.get(3)).toBe(1);
        expect(second.folded.has(3)).toBe(false);
    });

    it("never folds a hunk the part itself shows, and a comment on a claimed hunk forces nothing elsewhere", () => {
        const claimedBy = new Map([[3, 1]]);
        const first = fold(part({ claimedBy, hunks: new Set(), id: 0, isFirst: true }), new Set([4]));
        const owner = fold(part({ claimedBy, hunks: new Set([3]), id: 1 }), new Set([4]));

        expect(first.folded.has(3)).toBe(true);
        expect(owner.folded.has(3)).toBe(false);
    });

    it("returns which header each line belongs to", () => {
        const { hunkOf } = fold(part({ hunks: new Set([0, 3, 6]), id: 0 }));

        expect(hunkOf).toEqual([0, 0, 0, 3, 3, 3, 6, 6]);
    });
});
