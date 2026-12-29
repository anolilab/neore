import { describe, expect, it } from "vitest";

import { classifyPatch } from "./patch-lines";
import { numberDiffLines, pairDiffLines, pairPatchLines, parseDiffLines } from "./pull-request-diff";

describe("parseDiffLines", () => {
    it("tags each line of a patch", () => {
        const patch = ["@@ -1,3 +1,3 @@ function a()", " keep", "-old", "+new", String.raw`\ No newline at end of file`].join("\n");

        expect(parseDiffLines(patch).map((line) => line.kind)).toEqual(["hunk", "context", "remove", "add", "meta"]);
    });

    it("keeps the text as it came, markup and all", () => {
        expect(parseDiffLines("+<img src=x onerror=alert(1)>")).toEqual([{ kind: "add", text: "+<img src=x onerror=alert(1)>" }]);
    });

    it("reads a removed line that starts with dashes as a removal, not a header", () => {
        expect(parseDiffLines("--- a/file")[0]?.kind).toBe("remove");
    });

    it("does not turn the patch's final newline into a line", () => {
        expect(parseDiffLines("+a\n")).toEqual([{ kind: "add", text: "+a" }]);
    });

    it("answers one empty line for an empty patch", () => {
        expect(parseDiffLines("")).toEqual([{ kind: "context", text: "" }]);
    });
});

describe("numberDiffLines", () => {
    const patch = [
        "@@ -10,4 +10,5 @@ fn",
        " keep",
        "-old",
        "+new one",
        "+new two",
        " tail",
        String.raw`\ No newline at end of file`,
        "@@ -40 +41,2 @@",
        " a",
        "+b",
    ].join("\n");
    const numbers = numberDiffLines(patch).map((line) => [line.kind, line.oldLine, line.newLine]);

    it("counts both sides from each hunk header", () => {
        expect(numbers).toEqual([
            ["hunk", null, null],
            ["context", 10, 10],
            ["remove", 11, null],
            ["add", null, 11],
            ["add", null, 12],
            ["context", 12, 13],
            ["meta", null, null],
            ["hunk", null, null],
            ["context", 40, 41],
            ["add", null, 42],
        ]);
    });

    it("numbers nothing before a first hunk header, and not an empty line (a blank context line is a single space)", () => {
        expect(numberDiffLines("+stray").map((line) => [line.oldLine, line.newLine])).toEqual([[null, null]]);
        // The patch's own trailing newline is no line at all.
        expect(numberDiffLines("@@ -1 +1 @@\n+a\n").map((line) => [line.oldLine, line.newLine])).toEqual([
            [null, null],
            [null, 1],
        ]);
        expect(numberDiffLines("@@ -1 +1,2 @@\n+a\n\n").map((line) => [line.oldLine, line.newLine])).toEqual([
            [null, null],
            [null, 1],
            [null, null],
        ]);
    });

    it("does not number a line of content that looks like a header", () => {
        expect(numberDiffLines("@@ -1 +1 @@\n+@@ -5 +5 @@").map((line) => line.newLine)).toEqual([null, 1]);
    });
});

describe("pairDiffLines", () => {
    const NO_NEWLINE = String.raw`\ No newline at end of file`;

    it.each<[string, string[], unknown[]]>([
        ["only added", ["@@ -1 +1,3 @@", " a", "+b", "+c"], [{ full: 0 }, [1, 1], [null, 2], [null, 3]]],
        ["only removed", ["@@ -1,3 +1 @@", "-a", "-b", " c"], [{ full: 0 }, [1, null], [2, null], [3, 3]]],
        ["more removed than added", ["@@ -1,3 +1 @@", "-a", "-b", "-c", "+d"], [{ full: 0 }, [1, 4], [2, null], [3, null]]],
        ["more added than removed", ["@@ -1 +1,3 @@", "-a", "+b", "+c", "+d"], [{ full: 0 }, [1, 2], [null, 3], [null, 4]]],
        ["two blocks without a line between them", ["@@ -1,2 +1,2 @@", "-a", "+b", "-c", "+d"], [{ full: 0 }, [1, 2], [3, 4]]],
        ["several hunks", ["@@ -1 +1 @@", "-a", "+b", "@@ -9 +9 @@", "-c", "+d"], [{ full: 0 }, [1, 2], { full: 3 }, [4, 5]]],
        ["no newline on either side", ["@@ -1 +1 @@", "-a", NO_NEWLINE, "+b", NO_NEWLINE], [{ full: 0 }, [1, 3], [2, 4]]],
        ["no newline on the old side", ["@@ -1 +1 @@", "-a", NO_NEWLINE, "+a"], [{ full: 0 }, [1, 3], [2, null]]],
        ["no newline after an unchanged line", ["@@ -1 +1 @@", " a", NO_NEWLINE], [{ full: 0 }, [1, 1], { full: 2 }]],
        ["an empty patch", [""], [{ full: 0 }]],
    ])("%s", (_name, patch, rows) => {
        expect(pairDiffLines(numberDiffLines(patch.join("\n")))).toEqual(
            rows.map((row) => (Array.isArray(row) ? { new: row[1] as number | null, old: row[0] as number | null } : row)),
        );
    });
});

describe("pairPatchLines", () => {
    it("pairs an agent's patch, with its headers across both sides", () => {
        const patch = ["diff --git a/a b/a", "@@ -1,2 +1,2 @@", " same", "-old", String.raw`\ No newline at end of file`, "+new"].join("\n");

        expect(pairPatchLines(classifyPatch(patch))).toEqual([{ full: 0 }, { full: 1 }, { new: 2, old: 2 }, { new: 5, old: 3 }, { new: null, old: 4 }]);
    });
});
