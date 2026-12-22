import { describe, expect, it } from "vitest";

import {
    carriesFileQuote,
    cleanFileText,
    FILE_QUOTE_MAX_BYTES,
    FILE_QUOTE_MAX_LINES,
    formatFileQuote,
    formatFileTextQuote,
    incompleteLineOf,
    isFileLineRange,
    isFolderRelativePath,
    refuseFileQuote,
} from "./file-quote";

// The same table as `backend/lunora/acp/lib/changes.test.ts` (and the host's `isSummaryPath`): the rule is copied, not imported, so a
// path one side takes and the other refuses is a bug in one of them.
const ACCEPTED = ["a.ts", "src/b.ts", "dir/with space.md", "a..b/c", "..hidden"];
const REFUSED = ["c:x.md", String.raw`C:\x`, String.raw`a\..\b`, String.raw`..\a`, "a/../b", "..", String.raw`\server\x`, "/etc/passwd", "a\nb", "a\u{0}b"];

const source = { endLine: 18, path: "src/lib/a.ts", startLine: 12, threadId: "thread-1", viewedAt: new Date(2026, 11, 21, 14, 32).getTime() };

describe("isFolderRelativePath", () => {
    it("takes the paths the host sends and refuses the ones it must not", () => {
        expect(ACCEPTED.filter((candidate) => !isFolderRelativePath(candidate))).toEqual([]);
        expect(REFUSED.filter((candidate) => isFolderRelativePath(candidate))).toEqual([]);
    });

    it("refuses an empty path, which no file has", () => {
        expect(isFolderRelativePath("")).toBe(false);
    });
});

describe("isFileLineRange", () => {
    it.each([
        [1, 1, true],
        [12, 18, true],
        [1, FILE_QUOTE_MAX_LINES, true],
        [5, 5 + FILE_QUOTE_MAX_LINES - 1, true],
        [1, FILE_QUOTE_MAX_LINES + 1, false],
        [0, 3, false],
        [-2, 3, false],
        [3, 2, false],
        [1.5, 3, false],
        [1, NaN, false],
        [1, Infinity, false],
        [Number.MAX_SAFE_INTEGER + 2, Number.MAX_SAFE_INTEGER + 3, false],
        ["1", 3, false],
        [undefined, 3, false],
        [1, null, false],
    ])("lines %j to %j: %j", (start, end, expected) => {
        expect(isFileLineRange(start, end)).toBe(expected);
    });
});

describe("refuseFileQuote", () => {
    it("takes lines of a file in the folder", () => {
        expect(refuseFileQuote(source, "const a = 1;")).toBeUndefined();
    });

    it.each(REFUSED)("refuses the path %j as invalid", (path) => {
        expect(refuseFileQuote({ ...source, path }, "x")).toBe("invalid");
    });

    it("refuses numbers that are not a range as invalid, and a thread-less or time-less source", () => {
        expect(refuseFileQuote({ ...source, endLine: 3, startLine: 5 }, "x")).toBe("invalid");
        expect(refuseFileQuote({ ...source, startLine: 0 }, "x")).toBe("invalid");
        expect(refuseFileQuote({ ...source, threadId: "" }, "x")).toBe("invalid");
        expect(refuseFileQuote({ ...source, viewedAt: NaN }, "x")).toBe("invalid");
        expect(refuseFileQuote(source, "")).toBe("invalid");
    });

    it("refuses past the line cap as too large, so the person is told", () => {
        expect(refuseFileQuote({ ...source, endLine: source.startLine + FILE_QUOTE_MAX_LINES }, "x")).toBe("too_large");
        expect(refuseFileQuote({ ...source, endLine: source.startLine + FILE_QUOTE_MAX_LINES - 1 }, "x")).toBeUndefined();
    });

    it("refuses text with more lines than the numbers name, and takes fewer, as trailing blank lines are cleaned off", () => {
        // Lines 2-3 are two lines.
        expect(refuseFileQuote({ ...source, endLine: 3, startLine: 2 }, "a\nb\nc")).toBe("invalid");
        expect(refuseFileQuote({ ...source, endLine: 3, startLine: 2 }, "a\nb")).toBeUndefined();
        expect(refuseFileQuote({ ...source, endLine: 3, startLine: 2 }, "a")).toBeUndefined();
        expect(refuseFileQuote(source, "x\n".repeat(5000))).toBe("invalid");
    });

    it("counts the size in bytes, not characters, and refuses one byte past the cap", () => {
        expect(refuseFileQuote(source, "a".repeat(FILE_QUOTE_MAX_BYTES))).toBeUndefined();
        expect(refuseFileQuote(source, "a".repeat(FILE_QUOTE_MAX_BYTES + 1))).toBe("too_large");
        // 3,000 characters of three bytes each are 9,000 bytes.
        expect(refuseFileQuote(source, "€".repeat(3000))).toBe("too_large");
    });
});

describe("formatFileQuote", () => {
    it("says the file, the lines and when it was viewed, then quotes each line, ending with a blank line", () => {
        expect(formatFileQuote(source, "const a = 1;\nconst b = 2;")).toBe(
            "> `src/lib/a.ts`, lines 12-18, as viewed at 14:32:\n> const a = 1;\n> const b = 2;\n\n",
        );
    });

    it("names one line as a line", () => {
        expect(formatFileQuote({ ...source, endLine: 12 }, "x")).toContain("`src/lib/a.ts`, line 12, as viewed at");
    });

    it("keeps the indentation of the lines, and quotes a blank line with a bare marker", () => {
        expect(formatFileQuote(source, "    if (a) {\n\n\treturn;")).toBe(
            "> `src/lib/a.ts`, lines 12-18, as viewed at 14:32:\n>     if (a) {\n>\n> \treturn;\n\n",
        );
    });

    it("pads the time of day", () => {
        expect(formatFileQuote({ ...source, viewedAt: new Date(2026, 0, 1, 7, 5).getTime() }, "x")).toContain("as viewed at 07:05:");
    });

    it("writes a path with backticks so it cannot end its own span", () => {
        const header = formatFileQuote({ ...source, path: "a`b.ts" }, "x").split("\n", 1)[0];

        expect(header).toBe("> `` a`b.ts ``, lines 12-18, as viewed at 14:32:");
    });
});

describe("cleanFileText", () => {
    it("drops hidden characters and trailing line breaks but keeps the first line's indentation", () => {
        expect(cleanFileText("  indented\u{200B} line\r\nnext\n\n")).toBe("  indented line\nnext");
    });
});

describe("incompleteLineOf", () => {
    it.each([
        ["one\ntwo\nthre", true, 3],
        ["one", true, 1],
        ["one\r\ntwo\r\nth", true, 3],
        ["one\rtwo\rth", true, 3],
    ])("%j cut at the cap: the last line, %j truncated, is line %j", (text, truncated, expected) => {
        expect(incompleteLineOf(text, truncated)).toBe(expected);
    });

    it("has none when the text was not cut, ends at a line break, or is empty", () => {
        expect(incompleteLineOf("one\ntwo", false)).toBeUndefined();
        expect(incompleteLineOf("one\ntwo\n", true)).toBeUndefined();
        expect(incompleteLineOf("one\r\n", true)).toBeUndefined();
        expect(incompleteLineOf("one\r", true)).toBeUndefined();
        expect(incompleteLineOf("", true)).toBeUndefined();
    });
});

describe("carriesFileQuote", () => {
    const quote = formatFileQuote(source, "const a = 1;\nconst b = 2;");

    it.each([
        ["a file quote", quote],
        ["a file quote and the typed text after it", `${quote}why two?`],
        ["a file quote after a quote of a message", `> something the agent said\n\n${quote}comment`],
        ["a second file quote", `${quote}${formatFileQuote({ ...source, path: "src/b.ts" }, "x")}`],
        ["one line", formatFileQuote({ ...source, endLine: 12 }, "x")],
        ["a path with backticks", formatFileQuote({ ...source, path: "a`b.ts" }, "x")],
        ["a path with spaces", formatFileQuote({ ...source, path: "dir/with space.md" }, "x")],
        ["lines of a Windows text", quote.replaceAll("\n", "\r\n")],
        ["a blank first quoted line", formatFileQuote(source, "\nafter")],
        ["a quote selected from a prompt that quoted a file", formatFileTextQuote("const a = 1;\nconst b = 2;")],
        ["that quote after a quote of a message and before typed text", `> something the agent said\n\n${formatFileTextQuote("const a = 1;")}why?`],
    ])("is true for %s", (_label, text) => {
        expect(carriesFileQuote(text)).toBe(true);
    });

    it.each([
        ["typed text", "please look at src/lib/a.ts lines 12-18"],
        ["nothing", ""],
        ["a quote of a message", "> The first line\n> the second line\n\nwhy?"],
        ["the line without its quote marker", "`src/lib/a.ts`, lines 12-18, as viewed at 14:32:\n> x"],
        ["a header not followed by a quoted line", "> `src/lib/a.ts`, lines 12-18, as viewed at 14:32:\nnot quoted"],
        ["a header at the end of the text", "> `src/lib/a.ts`, lines 12-18, as viewed at 14:32:"],
        ["a header that is not at the start of a line", "see > `src/lib/a.ts`, lines 12-18, as viewed at 14:32:\n> x"],
        ["an indented header", "  > `src/lib/a.ts`, lines 12-18, as viewed at 14:32:\n> x"],
        ["a path without backticks", "> src/lib/a.ts, lines 12-18, as viewed at 14:32:\n> x"],
        ["lines with no numbers", "> `src/lib/a.ts`, lines, as viewed at 14:32:\n> x"],
        ["a range without its end", "> `src/lib/a.ts`, lines 12-, as viewed at 14:32:\n> x"],
        ["a time that is not a time", "> `src/lib/a.ts`, lines 12-18, as viewed at 25:61:\n> x"],
        ["a time without the colon after it", "> `src/lib/a.ts`, lines 12-18, as viewed at 14:32\n> x"],
        ["another wording", "> `src/lib/a.ts`, lines 12-18, seen at 14:32:\n> x"],
        ["a header split over two lines", "> `src/lib/a.ts`, lines 12-18,\nas viewed at 14:32:\n> x"],
        ["the selection header without its colon", "> (from lines of a file quoted earlier)\n> x"],
        ["the selection header without its quote marker", "(from lines of a file quoted earlier):\n> x"],
        ["the selection header with no quoted line after it", "> (from lines of a file quoted earlier):\nnot quoted"],
        ["another wording of the selection header", "> (from a file quoted earlier):\n> x"],
    ])("is false for %s", (_label, text) => {
        expect(carriesFileQuote(text)).toBe(false);
    });

    it("is true for a typed line in the same shape: over-matching only keeps it out of capture", () => {
        expect(carriesFileQuote("> `notes.md`, line 3, as viewed at 09:05:\n> hello")).toBe(true);
    });
});

describe("formatFileTextQuote", () => {
    it("puts an ordinary quote under a line that says the lines are a file's", () => {
        expect(formatFileTextQuote("one\ntwo")).toBe("> (from lines of a file quoted earlier):\n> one\n> two\n\n");
    });
});
