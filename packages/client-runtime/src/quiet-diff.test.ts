import { describe, expect, it } from "vitest";

import { changedWordsOfLines } from "./changed-words";
import { linesOfRow, quietRows } from "./diff-rows";
import { numberDiffLines, pairDiffLines } from "./pull-request-diff";
import type { QuietRule } from "./quiet-diff";
import { quietDiff, quietRuleOf } from "./quiet-diff";

const NOTE = String.raw`\ No newline at end of file`;
const none: ReadonlySet<number> = new Set();

const quiet = (
    patch: string[],
    { kept = none, rule = "indentation", shown = none }: { kept?: ReadonlySet<number>; rule?: QuietRule; shown?: ReadonlySet<number> } = {},
) => {
    const lines = numberDiffLines(patch.join("\n"));
    const pairs = pairDiffLines(lines);
    const result = quietDiff(lines, pairs, { kept, rule, shown });
    const textOf = (at: number | null): string => (at === null ? "" : (lines[at]?.text ?? ""));
    /** One column as it reads: an unchanged line with a space before it, as in a patch. */
    const column = quietRows(lines, result.pairs, false).map((row) => {
        if (row.kind === "folded") {
            return "folded";
        }

        return row.kind === "same"
            ? ` ${textOf(row.new).slice(1)}`
            : linesOfRow(row)
                  .map((at) => textOf(at))
                  .join("|");
    });

    return { ...result, column, lines, sides: quietRows(lines, result.pairs, true) };
};

/** One change between two lines that stay, and another that is always shown, so that the hunk is never folded. */
const around = (...change: string[]): string[] => ["@@ -1,9 +1,9 @@", " top", ...change, " mid", "-was", "+is"];
const shownOf = (rule: QuietRule, ...change: string[]): string[] => quiet(around(...change), { rule }).column.slice(2, -3);

describe("what counts as whitespace", () => {
    it.each<[string, string[], string[]]>([
        ["indentation that grew", ["-a();", "+    a();"], ["     a();"]],
        ["tabs for spaces before a line", ["-    a();", "+\ta();"], [" \ta();"]],
        ["blanks at the end of a line", ["-a();  \t", "+a();"], [" a();"]],
        ["a line end", ["-a();\r", "+a();"], [" a();"]],
        ["blanks on a line with nothing else", ["-   ", "+"], [" "]],
        ["a blank line that is new, shown as the file has it", ["+"], [" "]],
        ["a blank line that is gone", ["-"], []],
        ["blank lines that came and went around a line that moved in", ["-", "-a();", "+  a();", "+"], ["   a();", " "]],
    ])("hides %s", (_name, change, expected) => {
        expect(shownOf("indentation", ...change)).toEqual(expected);
    });

    it.each([
        ["more blanks between two words", ["-a = 1;", "+a  = 1;"]],
        ["blanks inside a string", ['-say("a b");', '+say("a  b");']],
        ["a tab for a space inside a line", ["-a b", "+a\tb"]],
        ["a word put together", ["-foo bar", "+foobar"]],
        ["a blank nobody sees, such as a no-break space", ["-a();", "+\u{A0}a();"]],
        ["a byte order mark", ["-a();", "+\u{FEFF}a();"]],
        ["a line broken in two", ["-a(b);", "+a(", "+b);"]],
    ])("shows %s", (_name, change) => {
        expect(shownOf("indentation", ...change)).toEqual(change);
    });

    it.each<QuietRule>(["indentation", "ends"])("shows what ends or begins a line that goes on in the next (%s)", (rule) => {
        const blank = ["-run a \\", String.raw`+run a \ `];

        expect(shownOf(rule, ...blank)).toEqual(blank);
        // Blanks after other blanks change nothing of it, nor does a line end.
        expect(shownOf(rule, "-run a \\", "+run a \\\r")).toEqual([" run a \\\r"]);

        const goingOn = ["@@ -1,3 +1,4 @@", " run a \\", "+", " b", "-was", "+is"];

        expect(quiet(goingOn, { rule }).column).toEqual(goingOn);
        expect(quiet(["@@ -1,4 +1,3 @@", " run a \\", "-", " b", "-was", "+is"], { rule }).column).toContain("-");
    });

    it("leaves indentation alone where it is part of the program, and hides the rest", () => {
        const indented = ["-return a", "+    return a"];

        expect(shownOf("ends", ...indented)).toEqual(indented);
        expect(shownOf("ends", "-return a  ", "+return a", "+")).toEqual([" return a", " "]);
    });

    it("hides nothing but line ends where blanks are part of the text", () => {
        expect(shownOf("line-ends", "-text  ", "+text", "+")).toEqual(["-text  ", "+text", "+"]);
        expect(shownOf("line-ends", "-text\r", "+text")).toEqual([" text"]);
    });

    it.each<[string | undefined, QuietRule]>([
        ["src/a.ts", "indentation"],
        ["src/A.GO", "indentation"],
        ["LICENSE", "ends"],
        ["bin/run", "ends"],
        ["values.yaml.j2", "ends"],
        ["a.unknown", "ends"],
        ["deploy.sh", "ends"],
        ["README.md.erb", "line-ends"],
        ["src/py.ts", "indentation"],
        ["app/models.py", "ends"],
        [".github/workflows/ci.yml", "ends"],
        ["Makefile", "ends"],
        ["BUILD.bazel", "ends"],
        ["README.md", "line-ends"],
        ["fix.patch", "line-ends"],
        [undefined, "ends"],
    ])("goes by the name of the file: %s", (path, rule) => {
        expect(quietRuleOf(path)).toBe(rule);
    });
});

describe("quietDiff", () => {
    // What was wrapped in an `if`, with one real change in it.
    const WRAPPED = [
        "@@ -1,5 +1,7 @@",
        " start",
        "-one();",
        "-two();",
        "-}",
        "-old();",
        "-}",
        "+if (x) {",
        "+  one();",
        "+  two();",
        "+  }",
        "+  next();",
        "+  }",
        "+}",
        " end",
    ];

    it("leaves what has changed in the place it has in the file", () => {
        const { column, hidden } = quiet(WRAPPED);

        expect(column).toEqual(["@@ -1,5 +1,7 @@", " start", "+if (x) {", "   one();", "   two();", "   }", "-old();", "+  next();", "+  }", " }", " end"]);
        expect(hidden).toBe(4);
    });

    it("stands the same side by side, with both numbers of a line that was only re-spaced", () => {
        const { lines, sides } = quiet(WRAPPED);
        const row = sides.find((candidate) => candidate.kind === "same");

        expect(row).toEqual({ kind: "same", new: 8, old: 2 });
        expect([lines[2]?.oldLine, lines[8]?.newLine]).toEqual([2, 3]);
        expect(sides.filter((candidate) => candidate.kind === "pair").map((candidate) => linesOfRow(candidate))).toEqual([[1], [7], [5, 11], [12], [14]]);
    });

    it("marks the words of the change that is left, not those of a line that was re-spaced", () => {
        const { lines, pairs } = quiet(["@@ -1,2 +1,2 @@", "-a  (b);", "-call(one, two);", "+  a  (b);", "+  call(one, three);"]);
        const marks = changedWordsOfLines(
            lines,
            pairs.flatMap((pair) => ("folded" in pair ? [] : [pair])),
        );

        expect([...marks.keys()].toSorted((a, b) => a - b)).toEqual([2, 4]);
    });

    it.each([
        ["the old line", 2],
        ["the new line", 8],
    ])("shows both lines when one is kept, and leaves every other row as it is (%s)", (_name, at) => {
        const { column, hidden } = quiet(WRAPPED, { kept: new Set([at]) });

        expect(column.slice(0, 7)).toEqual(["@@ -1,5 +1,7 @@", " start", "-one();", "+if (x) {", "+  one();", "   two();", "   }"]);
        expect(hidden).toBe(3);
    });

    it("keeps a blank line with something on it, gone or new", () => {
        const patch = around("-", "+");

        expect(quiet(["@@ -1,3 +1,3 @@", " a", "-", " b", "-c", "+d"], { kept: new Set([2]) }).column).toContain("-");
        expect(quiet(patch, { kept: new Set([3]) }).column.slice(2, 4)).toEqual(["-", "+"]);
    });

    it("folds a hunk of which nothing is left, and not one that has a line to keep", () => {
        const patch = ["@@ -1,3 +1,3 @@", " a", "-b", "+  b", " c", "@@ -20,2 +20,2 @@", " d", "-e", "+f"];

        expect(quiet(patch).column).toEqual(["folded", "@@ -20,2 +20,2 @@", " d", "-e", "+f"]);
        expect(quiet(patch).isAll).toBe(false);
        // A comment on a line that did not change keeps its hunk, too.
        expect(quiet(patch, { kept: new Set([1]) }).column.slice(0, 4)).toEqual(["@@ -1,3 +1,3 @@", " a", "   b", " c"]);
        expect(quiet(patch, { shown: new Set([0]) })).toMatchObject({ column: patch, hidden: 0 });
    });

    it("says that nothing else has changed in a file, and nothing of the kind for one without a change to hide", () => {
        expect(quiet(["@@ -1,1 +1,1 @@", "-a", "+ a"])).toMatchObject({ column: ["folded"], hidden: 1, isAll: true });
        expect(quiet(["@@ -1,1 +1,1 @@", "-a", "+b"])).toMatchObject({ hidden: 0, isAll: false });
        expect(quiet([""])).toMatchObject({ hidden: 0, isAll: false });
    });

    it("takes a newline at the end of the file for a line end, and keeps the note that it is missing now", () => {
        const before = ["@@ -1,2 +1,2 @@", "-x", "+y"];

        expect(quiet([...before, " k", "-a", NOTE, "+a"]).column.slice(3)).toEqual([" k", " a"]);
        expect(quiet([...before, " k", "-a", "+a", NOTE]).column.slice(3)).toEqual([" k", " a", NOTE]);
        expect(quiet([...before, " k", "-a", NOTE, "+b", NOTE]).column.slice(3)).toEqual([" k", "-a", NOTE, "+b", NOTE]);
    });

    it("loses no line: each is drawn once, or is what a drawn line stands for, or is a blank one that is gone", () => {
        const { lines, pairs } = quiet(WRAPPED);
        const held = pairs.flatMap((pair) => {
            if ("folded" in pair) {
                return [];
            }

            return "full" in pair ? [pair.full] : [pair.old, pair.new];
        });

        expect([...new Set(held.filter((at) => at !== null))].toSorted((a, b) => a - b)).toEqual(lines.map((_, at) => at));
    });

    it("gives each line a place that does not change with what is kept or shown, and grows down the page", () => {
        const plain = quiet(WRAPPED);

        expect(quiet(WRAPPED, { kept: new Set([2, 9, 12]) }).places).toEqual(plain.places);
        expect(quiet(WRAPPED, { shown: new Set([0]) }).places).toEqual(plain.places);

        const down = plain.sides.map((row) => Math.max(...linesOfRow(row).map((at) => plain.places[at] ?? 0)));

        expect(down).toEqual(down.toSorted((a, b) => a - b));
    });

    it("is done with 5,000 re-indented lines of few kinds in no time", () => {
        const texts = Array.from({ length: 2500 }, (_, index) => (index % 3 === 0 ? "}" : `line(${String(index)});`));
        const start = performance.now();
        const { hidden } = quiet(["@@ -1,2500 +1,2500 @@", ...texts.map((text) => `-${text}`), ...texts.map((text) => `+  ${text}`)]);

        expect(hidden).toBe(2500);
        expect(performance.now() - start).toBeLessThan(1000);
    });
});
