import { describe, expect, it } from "vitest";

import { diffRowKey, diffRows, linesOfRow } from "./diff-rows";
import { classifyPatch } from "./patch-lines";
import { numberDiffLines, pairDiffLines, pairPatchLines } from "./pull-request-diff";

const NO_NEWLINE = String.raw`\ No newline at end of file`;
const PATCH = ["@@ -1,3 +1,2 @@", " a", "-b", "-c", "+d", NO_NEWLINE, "@@ -9 +8 @@", " e"].join("\n");

describe("diffRows", () => {
    const lines = numberDiffLines(PATCH);

    it("is a row for each line in one column", () => {
        expect(diffRows(lines)).toEqual([
            { at: 0, kind: "hunk" },
            { at: 1, kind: "line" },
            { at: 2, kind: "line" },
            { at: 3, kind: "line" },
            { at: 4, kind: "line" },
            { at: 5, kind: "line" },
            { at: 6, kind: "hunk" },
            { at: 7, kind: "line" },
        ]);
    });

    it("is a row for each pair side by side, still by the lines' places in the patch", () => {
        expect(diffRows(lines, pairDiffLines(lines))).toEqual([
            { at: 0, kind: "hunk" },
            { kind: "pair", new: 1, old: 1 },
            { kind: "pair", new: 4, old: 2 },
            { kind: "pair", new: 5, old: 3 },
            { at: 6, kind: "hunk" },
            { kind: "pair", new: 7, old: 7 },
        ]);
    });

    it("puts the lines before a file's first hunk across both sides", () => {
        const patch = classifyPatch(`diff --git a/a b/a\n--- a/a\n+++ b/a\n${PATCH}`);

        expect(diffRows(patch, pairPatchLines(patch)).slice(0, 4)).toEqual([
            { at: 0, kind: "line" },
            { at: 1, kind: "line" },
            { at: 2, kind: "line" },
            { at: 3, kind: "hunk" },
        ]);
    });

    it.each([
        ["in one column", undefined],
        ["side by side", pairDiffLines(lines)],
    ])("holds every line of the patch once %s", (_name, pairs) => {
        const held = diffRows(lines, pairs).flatMap((row) => linesOfRow(row));

        expect(held.toSorted((a, b) => a - b)).toEqual(lines.map((_, at) => at));
    });

    it("names each row differently, whichever side its line is on", () => {
        const keys = [...diffRows(lines, pairDiffLines(lines)), { kind: "pair", new: 2, old: null } as const].map((row) => diffRowKey(row));

        expect(keys).toEqual(["0", "1:1", "2:4", "3:5", "6", "7:7", "null:2"]);
    });
});
