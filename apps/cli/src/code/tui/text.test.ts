import { describe, expect, it } from "vitest";

import { renderMarkdown } from "./markdown";
import type { Line, Theme } from "./style";
import { colorLevel, encodeLine, span, wrap } from "./style";
import { clean, fit, label, reveal, trimLines, widthOf } from "./text";

const NO_COLOR: Theme = { background: "unknown", level: "none" };
const textOf = (line: Line): string => line.map((part) => part.text).join("");
const FAMILY = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}";
/** Anything a terminal acts on, or that changes the order or place of what is drawn. */
const ACTIVE = /[\p{Cc}\u{61C}\u{200E}\u{200F}\u{2028}-\u{202E}\u{2066}-\u{2069}]/u;

describe("text for reading", () => {
    it.each([
        ["a colour", "\u{1B}[31mred\u{1B}[0m", "red"],
        ["a title with its text", "a\u{1B}]0;owned\u{7}b", "ab"],
        ["a sequence cut in two", "a\u{1B}[3", "a"],
        ["a title that never ends, without its text", "a\u{1B}]0;all of this", "a0;all of this"],
        ["a character set", "a\u{1B}(Bb\u{1B}cd\u{1B}", "abd"],
        ["the one-byte form", "a\u{9B}2Jb", "ab"],
        ["bidirectional marks", "a\u{202E}b\u{2066}c", "abc"],
        ["zero-width characters", "a\u{200B}b\u{FEFF}c\u{3164}", "abc"],
        ["a line written over", "real\rfake", "real\nfake"],
        ["odd line breaks", "a\r\nb\u{2028}c", "a\nb\nc"],
        ["half a character", "a\u{D83D}b", "a\u{FFFD}b"],
        ["an emoji of several parts", FAMILY, FAMILY],
    ])("takes out %s", (_name, text, shown) => {
        expect(clean(text)).toBe(shown);
    });

    it("puts a label on one line and never cuts through a character", () => {
        expect(label("  a\n\tb\u{1B}[2J  ")).toBe("a b");
        expect(label("\u{1F600}\u{1F600}\u{1F600}", 2)).toBe("\u{1F600}\u{1F600}...");
        // What stands behind a wall of invisible characters is not hidden without a word.
        expect(label(`${"\u{200B}".repeat(5000)}rm -rf`)).toBe("...");
    });
});

describe("text for deciding", () => {
    it("spells out everything a person could not see, and counts it", () => {
        const shown = reveal("ls \u{202E}x\u{200D}\u{1B}[2K\ty\rz\u{A0}\n");

        expect(shown).toEqual({ hidden: 6, isRightToLeft: false, text: "ls <U+202E>x<U+200D><U+001B>[2K<U+0009>y<U+000D>z<U+00A0>\n" });
        // More marks than anyone can tell apart, and a mark on something that is no letter.
        expect(reveal(`a${"\u{301}".repeat(5)}`).hidden).toBe(5);
        expect(reveal(";\u{338}").text).toBe(";<U+0338>");
        expect(reveal("e\u{301} \u{4F60}\u{597D} \u{928}\u{92E}\u{938}\u{94D}\u{924}\u{947}").hidden).toBe(0);
        expect(reveal("rm \u{5D0}\u{5D1}").isRightToLeft).toBe(true);
        // Thai with a vowel behind its letter, and Korean in its parts, as a file system may write it.
        expect(reveal("\u{E17}\u{E33}\u{E01}\u{E49}\u{E33}").hidden).toBe(0);
        expect(reveal("\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}.txt").hidden).toBe(0);
        // A part with no syllable around it may be drawn as nothing.
        expect(reveal(";\u{1161}\u{11A8}").text).toBe(";<U+1161><U+11A8>");
        expect(reveal(";\u{E33}").text).toBe(";<U+0E33>");
        // A letter that would join what the view itself writes behind it.
        expect(reveal("\u{D4E}\u{200B}").text).toBe("<U+0D4E><U+200B>");
        // Adlam, and blanks that are no spaces.
        expect(reveal("\u{1E900}\u{1E901}").isRightToLeft).toBe(true);
        expect(reveal("a\u{1D159}b\u{2800}").text).toBe("a<U+1D159>b<U+2800>");
        // What was spelled before is told from what is spelled here.
        expect(reveal("<U+202E>\u{202E}").text).toBe("<U+003C>U+202E><U+202E>");
        expect(reveal("plain text, 1 + 1 = 2")).toEqual({ hidden: 0, isRightToLeft: false, text: "plain text, 1 + 1 = 2" });
    });
});

describe("widths and rows", () => {
    it.each([
        ["abc", 3],
        ["\u{4F60}\u{597D}", 4],
        ["\u{1F600}", 2],
        [FAMILY, 2],
        ["\u{1F1E9}\u{1F1EA}", 2],
        ["\u{2764}\u{FE0F}", 2],
        ["e\u{301}", 1],
        ["\u{D55C}", 2],
        // A mark with nothing under it gets a cell of its own, so it cannot settle on our margin.
        ["\u{301}", 1],
    ])("counts %j as %i cells", (text, width) => {
        expect(widthOf(text)).toBe(width);
    });

    it("cuts to a width in cells", () => {
        expect(fit("\u{4F60}\u{597D}\u{4F60}\u{597D}\u{4F60}", 9)).toBe("\u{4F60}\u{597D}\u{4F60}...");
        expect(fit("abc", 2)).toBe("ab");
    });

    it.each([
        ["Korean vowels with no syllable", "\u{1161}".repeat(50)],
        ["a long pile of marks", `a${"\u{301}".repeat(60)}b`],
        ["letters that join the next one", `${"\u{D4E}".repeat(40)};x`],
        ["Korean initials", "\u{1100}".repeat(40)],
    ])("draws a row of %s again as it was measured", (_name, text) => {
        const rows = wrap([span(text)], 20);

        for (const row of rows) {
            const drawn = encodeLine(row, 20, NO_COLOR);

            expect(drawn).toBe(textOf(row));
            expect(widthOf(drawn)).toBeLessThanOrEqual(20);
        }

        // Only the circle a bare mark stands on is added.
        const joined = rows.map((row) => textOf(row)).join("");

        expect(joined.replaceAll("\u{25CC}", "")).toBe(text);
    });

    it("wraps by words, breaks a word that is too long, and keeps every space of code", () => {
        expect(wrap([span("one two three")], 8, true).map((row) => textOf(row))).toEqual(["one two", "three"]);
        expect(wrap([span("abcdefghij")], 4, true).map((row) => textOf(row))).toEqual(["abcd", "efgh", "ij"]);
        expect(wrap([span("a    b    c")], 4).map((row) => textOf(row))).toEqual(["a   ", " b  ", "  c"]);
        expect(wrap([span("a\u{4F60}\u{597D}")], 4).map((row) => textOf(row))).toEqual(["a\u{4F60}", "\u{597D}"]);
    });

    it("never lets a row be wider than it may be", () => {
        for (const width of [4, 9, 40]) {
            const rows = wrap([span(`${FAMILY}x \u{4F60}\u{597D} ${"y".repeat(50)}\te\u{301}`)], width, true);

            for (const row of rows) {
                expect(widthOf(textOf(row))).toBeLessThanOrEqual(width);
            }
        }
    });
});

describe("bytes for the terminal", () => {
    it("lets no control character through, even when a caller forgot to clean its text", () => {
        const row = encodeLine([span("a\u{1B}[2J\n\u{202E}b\u{9B}1;1H\u{7}")], 80, NO_COLOR);

        expect(row).not.toMatch(ACTIVE);
        expect(row).toContain("a\u{FFFD}[2J");
    });

    it("cuts at the edge, and uses no escape at all without colour", () => {
        expect(encodeLine([span("abc", "strong"), span("\u{4F60}\u{597D}", "bad")], 6, NO_COLOR)).toBe("abc\u{4F60}");
        expect(encodeLine([span("abc", "bad")], 80, { background: "dark", level: "16" })).toBe("\u{1B}[1;31mabc\u{1B}[0m");
    });

    it("takes fixed colours only when the background is known, and different ones on each", () => {
        const code = (background: Theme["background"]): string => encodeLine([span("x", "accent")], 9, { background, level: "256" });

        expect(new Set([code("dark"), code("light"), code("unknown")]).size).toBe(3);
        expect(code("unknown")).toBe("\u{1B}[36mx\u{1B}[0m");
        expect(colorLevel({ TERM: "xterm-256color" }, false)).toBe("none");
        expect(colorLevel({ TERM: "xterm-256color" }, true)).toBe("256");
        expect(colorLevel({ TERM: "xterm" }, true)).toBe("16");
    });
});

describe("Markdown", () => {
    const shown = (text: string, width = 40): string[] => renderMarkdown(text, width).map((row) => textOf(row));

    it("shows headings, lists with hanging lines, quotes, bold and code", () => {
        expect(shown("# Title\n- one two three four\n1. x\n> quoted\n**bold** and `code`", 12)).toEqual([
            "# Title",
            "- one two",
            "  three four",
            "1. x",
            "> quoted",
            "bold and",
            "`code`",
        ]);
    });

    it("keeps code as it is and colours a diff", () => {
        const rows = renderMarkdown("```diff\n-a  **x**\n+b\n```\nafter", 40);

        expect(rows.map((row) => textOf(row))).toEqual(["[diff]", "  -a  **x**", "  +b", "after"]);
        expect(rows[1]?.[1]?.role).toBe("removed");
        expect(rows[2]?.[1]?.role).toBe("added");
        // A block that is still being written.
        expect(shown("```ts\nlet a")).toEqual(["[ts]", "  let a"]);
        expect(shown("```sh and more words\nls")).toEqual(["[sh and more words]", "  ls"]);
    });

    it("leaves marks without a partner as text", () => {
        expect(shown("2 ** 3, a `tick, ****")).toEqual(["2 ** 3, a `tick, ****"]);
    });

    it("stays fast on text made to be slow", () => {
        const start = performance.now();

        for (const text of [
            "**a ".repeat(50_000),
            "`".repeat(200_000),
            "\u{1B}]".repeat(100_000),
            `${"\u{1B}]".repeat(100_000)}\u{7}`,
            "\u{1B}[".concat(";1".repeat(100_000)),
            " ".repeat(200_000),
            `${"\n".repeat(100_000)}x`,
            "a\u{301}".repeat(60_000),
        ]) {
            renderMarkdown(trimLines(clean(text)), 40);
        }

        // Quadratic work takes minutes here; the bound only tells the two apart.
        expect(performance.now() - start).toBeLessThan(30_000);
    });
});
