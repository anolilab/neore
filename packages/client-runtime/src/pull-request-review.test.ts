import { describe, expect, it } from "vitest";

import { numberDiffLines } from "./pull-request-diff";
import type { LinePlace } from "./pull-request-review";
import {
    commentRange,
    commentRangeText,
    countViewed,
    groupByLine,
    isApprovalFromEarlier,
    lineKey,
    rangePositions,
    stepCommentRange,
    threadLineKey,
    unplacedThreads,
    VERDICT_CAPABILITIES,
} from "./pull-request-review";

const thread = (overrides: Partial<LinePlace & { id: string }> = {}): LinePlace & { id: string } => {
    return { id: "T1", line: 12, side: "new", ...overrides };
};

describe("review helpers", () => {
    it("keys a line by side and number, so the same number on the two sides is two lines", () => {
        expect(lineKey("new", 4)).not.toBe(lineKey("old", 4));
        expect(threadLineKey(thread({ line: 4, side: "old" }))).toBe(lineKey("old", 4));
        expect(threadLineKey(thread({ line: null }))).toBeNull();
    });

    it("groups by line and leaves out what has none", () => {
        const groups = groupByLine([thread({ id: "1" }), thread({ id: "2" }), thread({ id: "3", line: null }), thread({ id: "4", line: 5 })], threadLineKey);

        expect(groups.get(lineKey("new", 12))?.map((entry) => entry.id)).toEqual(["1", "2"]);
        expect(groups.get(lineKey("new", 5))?.map((entry) => entry.id)).toEqual(["4"]);
        expect(groups.size).toBe(2);
    });

    it("finds the threads that sit on no line shown", () => {
        const placed = new Set([lineKey("new", 12)]);

        expect(
            unplacedThreads([thread({ id: "on" }), thread({ id: "gone", line: null }), thread({ id: "cut", line: 99 })], placed).map((entry) => entry.id),
        ).toEqual(["gone", "cut"]);
    });

    it("gates every verdict on its own capability", () => {
        expect(Object.values(VERDICT_CAPABILITIES).toSorted((a, b) => a.localeCompare(b))).toEqual([
            "review.verdictApprove",
            "review.verdictComment",
            "review.verdictRequestChanges",
        ]);
    });

    it("does not carry an approval to a commit it was not given on, but leaves a review with comments on its own", () => {
        expect(isApprovalFromEarlier({ comments: [], commitId: "h1", verdict: "approve" }, "h2")).toBe(true);
        expect(isApprovalFromEarlier({ comments: [], commitId: "h1", verdict: "approve" }, "h1")).toBe(false);
        expect(isApprovalFromEarlier({ comments: [{}], commitId: "h1", verdict: "approve" }, "h2")).toBe(false);
        expect(isApprovalFromEarlier(null, "h2")).toBe(false);
    });

    it("counts only the files marked viewed, not those changed since", () => {
        const states = new Map([
            ["a", "viewed"],
            ["b", "changed"],
            ["c", "unviewed"],
        ]);

        expect(countViewed(["a", "b", "c", "d"], states)).toBe(1);
    });
});

describe("a comment on several lines", () => {
    // Positions: 0 hunk, 1 " a" (1/1), 2 "-b" (old 2), 3 "-c" (old 3), 4 "+B" (new 2), 5 " d" (4/3), 6 hunk, 7 " x" (20/19), 8 "+y" (new 20), 9 meta.
    const LINES = numberDiffLines("@@ -1,4 +1,3 @@\n a\n-b\n-c\n+B\n d\n@@ -20,1 +19,2 @@\n x\n+y\n\\ No newline at end of file");

    it.each([
        ["one line", 4, 4, { line: 2, side: "new", startLine: null }],
        ["removed lines", 2, 3, { line: 3, side: "old", startLine: 2 }],
        ["upwards the same as downwards", 3, 2, { line: 3, side: "old", startLine: 2 }],
        ["from an unchanged line to a removed one, on the old file", 1, 3, { line: 3, side: "old", startLine: 1 }],
        ["over removed lines, on the new file", 1, 4, { line: 2, side: "new", startLine: 1 }],
        ["from an added line to an unchanged one", 4, 5, { line: 3, side: "new", startLine: 2 }],
        ["a removed and an added line", 3, 4, "side"],
        ["a removed line above an unchanged one", 2, 5, "side"],
        ["two hunks", 5, 7, "hunk"],
        ["a hunk header", 5, 6, "hunk"],
        ["the note on a missing newline", 8, 9, "hunk"],
        ["a position the patch does not have", 8, 40, "hunk"],
    ] as const)("%s", (_name, from, to, expected) => {
        expect(commentRange(LINES, from, to)).toEqual(expected);
    });

    it.each([
        ["passes lines of the other side", 4, 4, -1, 1],
        ["goes back towards where it began", 1, 3, -1, 2],
        ["stops at the end of the hunk", 5, 5, 1, "hunk"],
        ["stops at the end of the patch, past the note on a missing newline", 8, 8, 1, "hunk"],
        ["stops where only lines of the other file follow", 3, 3, 1, "side"],
    ] as const)("a step %s", (_name, anchor, head, step, expected) => {
        expect(stepCommentRange(LINES, anchor, head, step)).toBe(expected);
    });

    it("covers the lines of its own side only, and quotes them", () => {
        const range = { line: 2, side: "new", startLine: 1 } as const;

        expect(commentRangeText(LINES, range)).toBe(" a\n+B");
        expect([...rangePositions(LINES, [range]).new]).toEqual([1, 4]);
        expect([...rangePositions(LINES, [{ line: 3, side: "old", startLine: 1 }]).old]).toEqual([1, 2, 3]);
    });

    it("covers nothing for a comment on one line, or on none", () => {
        const positions = rangePositions(LINES, [
            { line: 2, side: "new", startLine: null },
            { line: null, side: "new", startLine: 1 },
        ]);

        expect([positions.new.size, positions.old.size]).toEqual([0, 0]);
    });
});
