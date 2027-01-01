import { describe, expect, it } from "vitest";

import type { DiffGap } from "./diff-gaps";
import { agreesWithPatch, diffGaps, gapCount, linesOfText, NONE_SHOWN, withGaps } from "./diff-gaps";
import { diffRowKey, diffRows, linesOfRow } from "./diff-rows";
import { numberDiffLines, pairDiffLines } from "./pull-request-diff";

const lines = (...patch: string[]) => numberDiffLines(patch.join("\n"));

// A file of 40 lines: line 10 was changed and a line was added after 25.
const FILE = Array.from({ length: 40 }, (_, index) => `line ${String(index + 1)}`);
const PATCH = lines(
    "@@ -7,7 +7,7 @@ fn",
    " line 7",
    " line 8",
    " line 9",
    "-was",
    "+line 10",
    " line 11",
    " line 12",
    " line 13",
    "@@ -23,6 +23,7 @@",
    " line 23",
    " line 24",
    " line 25",
    "+line 26",
    " line 27",
    " line 28",
    " line 29",
);
const [START, MIDDLE, END] = diffGaps(PATCH) as [DiffGap, DiffGap, DiffGap];

describe("diffGaps", () => {
    it("finds what is left out above, between and below the hunks, in both files", () => {
        expect(diffGaps(PATCH)).toEqual([
            { count: 6, hunk: 0, newStart: 1, oldStart: 1 },
            { count: 9, hunk: 9, newStart: 14, oldStart: 14 },
            { count: null, hunk: null, newStart: 30, oldStart: 29 },
        ]);
        expect(gapCount(END, undefined)).toBeNull();
        expect(gapCount(END, FILE)).toBe(11);
    });

    it.each([
        ["a new file", ["@@ -0,0 +1,3 @@", "+a", "+b", "+c"]],
        ["a deleted file", ["@@ -1,3 +0,0 @@", "-a", "-b", "-c"]],
        ["a file that ends right after the change", ["@@ -1,3 +1,3 @@", " a", "-b", "+B", " c"]],
        ["a file that ends without a newline", ["@@ -1,4 +1,4 @@", "-a", "+A", " b", " c", " d", String.raw`\ No newline at end of file`]],
        ["a patch cut short", ["@@ -1,9 +1,9 @@", " a", "-b", "+B", " c", " d", " e"]],
        ["hunks that do not fit together", ["@@ -1,1 +1,1 @@", " a", "@@ -9,1 +20,1 @@", " b"]],
        ["a header nobody can read", ["@@ odd @@", " a"]],
        ["no patch", [""]],
    ])("finds none in %s", (_name, patch) => {
        expect(diffGaps(lines(...patch))).toEqual([]);
    });

    it("counts from the line before when a hunk only adds or only removes", () => {
        expect(diffGaps(lines("@@ -5,0 +6,1 @@", "+x"))[0]).toEqual({ count: 5, hunk: 0, newStart: 1, oldStart: 1 });
        expect(diffGaps(lines("@@ -6,1 +5,0 @@", "-x"))[0]).toEqual({ count: 5, hunk: 0, newStart: 1, oldStart: 1 });
    });
});

describe("the file beside its patch", () => {
    it("reads its lines whatever ends them, and without a byte order mark", () => {
        expect(linesOfText("\u{FEFF}a\r\nb\n\nc")).toEqual(["a", "b", "", "c"]);
        expect(linesOfText("a\n")).toEqual(["a"]);
        expect(linesOfText("")).toEqual([]);
    });

    it("agrees when each line of the patch is the file's", () => {
        expect(agreesWithPatch(PATCH, FILE)).toBe(true);
    });

    it.each([
        ["carriage returns on one side", lines("@@ -1,2 +1,2 @@", " a\r", "-b\r", "+B\r"), "a\nB\n"],
        ["a byte order mark on one side", lines("@@ -1,1 +1,2 @@", " \u{FEFF}a", "+b"), "a\nb"],
        ["a missing newline at the end", lines("@@ -1,1 +1,1 @@", "-b", "+a", String.raw`\ No newline at end of file`), "a"],
        ["a last line cut with the patch", lines("@@ -1,3 +1,4 @@", " a", "+some lo"), "a\nsome long line\nb\nc\n"],
    ])("is not put off by %s", (_name, patch, text) => {
        expect(agreesWithPatch(patch, linesOfText(text))).toBe(true);
    });

    it.each([
        ["another version", FILE.map((line) => (line === "line 24" ? "other" : line))],
        ["one line too many above", ["new", ...FILE]],
        ["a file that ends too soon", FILE.slice(0, 20)],
    ])("does not agree with %s", (_name, file) => {
        expect(agreesWithPatch(PATCH, file)).toBe(false);
    });
});

describe("withGaps", () => {
    const rows = diffRows(PATCH);
    const drawn = (file: string[] | undefined, shown: Partial<Record<string, { bottom: number; top: number }>> = {}) =>
        withGaps(rows, diffGaps(PATCH), (gap) => shown[String(gap.hunk)] ?? NONE_SHOWN, file);

    it("puts a row where lines are left out, and moves no line of the patch", () => {
        const all = drawn(undefined);

        expect(all.flatMap((row) => (row.kind === "gap" ? [row.hidden] : []))).toEqual([6, 9, null]);
        expect(all.flatMap((row) => linesOfRow(row))).toEqual(PATCH.map((_, at) => at));
        expect(all[0]?.kind).toBe("gap");
        expect(all.at(-1)?.kind).toBe("gap");
    });

    it("shows lines from both ends of a gap, numbered in both files, around what is still hidden", () => {
        const middle = drawn(FILE, { 9: { bottom: 1, top: 2 } });
        const from = middle.findIndex((row) => row.kind === "file");

        expect(middle.slice(from, from + 5)).toEqual([
            { kind: "file", line: { new: 14, old: 14, text: "line 14" } },
            { kind: "file", line: { new: 15, old: 15, text: "line 15" } },
            { gap: MIDDLE, hidden: 6, kind: "gap" },
            { kind: "file", line: { new: 22, old: 22, text: "line 22" } },
            { at: 9, kind: "hunk" },
        ]);
    });

    it("has no row left for a gap that is open, however much was asked for, and no line twice", () => {
        const open = drawn(FILE, { 0: { bottom: 99, top: 99 }, 9: { bottom: 5, top: 5 }, null: { bottom: 0, top: 1000 } });

        expect(open.some((row) => row.kind === "gap")).toBe(false);
        expect(new Set(open.map((row) => diffRowKey(row))).size).toBe(open.length);
        expect(open.flatMap((row) => (row.kind === "file" ? [row.line.new] : []))).toEqual([
            ...FILE.slice(0, 6).map((_, index) => index + 1),
            ...FILE.slice(13, 22).map((_, index) => index + 14),
            ...FILE.slice(29).map((_, index) => index + 30),
        ]);
        expect(open.at(-1)).toEqual({ kind: "file", line: { new: 40, old: 39, text: "line 40" } });
    });

    it("stands the same side by side", () => {
        const paired = withGaps(
            diffRows(PATCH, pairDiffLines(PATCH)),
            [START],
            () => {
                return { bottom: 0, top: 6 };
            },
            FILE,
        );

        expect(paired.slice(0, 7).map((row) => row.kind)).toEqual(["file", "file", "file", "file", "file", "file", "hunk"]);
    });

    it("drops the row at the end once the file turns out to end there", () => {
        expect(drawn(FILE.slice(0, 29)).at(-1)?.kind).toBe("line");
    });
});
