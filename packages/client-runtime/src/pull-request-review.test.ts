import { describe, expect, it } from "vitest";

import type { LinePlace } from "./pull-request-review";
import { countViewed, groupByLine, isApprovalFromEarlier, lineKey, threadLineKey, unplacedThreads, VERDICT_CAPABILITIES } from "./pull-request-review";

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
