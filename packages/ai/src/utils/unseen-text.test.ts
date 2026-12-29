import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    buildUnseenPatterns,
    concealsText,
    IDEOGRAPH_RANGES,
    inputTexts,
    isFileWrite,
    JOINER_SCRIPT_RANGES,
    markUnseen,
    MAX_INPUT_DEPTH,
    MAX_UNSEEN_PIECES,
    RTL_SCRIPT_RANGES,
    SPACE_SCRIPT_RANGES,
    unseenName,
} from "./unseen-text";

const EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Presentation}]$/u;

type Range = [number, number];
type Case = { hasAlarm: boolean; hasMarks: boolean; name: string; plain: string; text: string };

const SHARED = JSON.parse(readFileSync(new URL("../../../device-core/tests/common/unseen_text.json", import.meta.url), "utf8")) as {
    cases: Case[];
    emoji: Range[];
    file: Case[];
    hidden: Range[];
    ideographs: Range[];
    joinerScripts: Range[];
    prose: Case[];
    quiet: Range[];
    rtlScripts: Range[];
    spaces: Range[];
    spaceScripts: Range[];
};

/** Code points in ascending order as ranges, the way the fixture lists them. */
const rangesIn = (codes: ReadonlyArray<number>): Range[] => {
    const out: Range[] = [];

    for (const code of codes) {
        const last = out.at(-1);

        if (last !== undefined && last[1] === code - 1) {
            last[1] = code;
        } else {
            out.push([code, code]);
        }
    }

    return out;
};

const EVERY_CODE_POINT = Array.from({ length: 0x11_00_00 }, (_, code) => code).filter((code) => code < 0xd8_00 || code > 0xdf_ff);

/** The part of `ranges` that lies in one plane (65,536 code points). */
const inPlane = (ranges: Range[], plane: number): Range[] => {
    const [first, last] = [plane * 0x1_00_00, plane * 0x1_00_00 + 0xff_ff];

    return ranges.flatMap(([low, high]): Range[] => (low > last || high < first ? [] : [[Math.max(low, first), Math.min(high, last)]]));
};

describe("the list of characters that are spelled out", () => {
    // Every code point, plane by plane: all of them in one test are millions of calls, more than a busy machine makes in its time.
    it.each(Array.from({ length: 17 }, (_, plane) => plane))("is the one the Rust side reads, quiet marks and look-alike spaces too, in plane %i", (plane) => {
        const [hidden, quiet, spaces]: [number[], number[], number[]] = [[], [], []];

        for (let code = plane * 0x1_00_00; code <= plane * 0x1_00_00 + 0xff_ff; code += 1) {
            if (code >= 0xd8_00 && code <= 0xdf_ff) {
                continue;
            }

            // A character is spelled out when a text of only it is marked (a newline and a tab are layout, never marked).
            const character = String.fromCodePoint(code);
            const command = markUnseen(character);
            const prose = markUnseen(character, { kind: "prose" });

            if (command.hasMarks) {
                hidden.push(code);
            }

            if (prose.hasMarks && !prose.hasAlarm) {
                quiet.push(code);
            }

            if (command.hasMarks && !prose.hasMarks) {
                spaces.push(code);
            }
        }

        // The carriage return is marked too; the fixture lists it with the rest.
        expect(rangesIn(hidden)).toStrictEqual(inPlane(SHARED.hidden, plane));
        expect(rangesIn(quiet)).toStrictEqual(inPlane(SHARED.quiet, plane));
        expect(rangesIn(spaces)).toStrictEqual(inPlane(SHARED.spaces, plane));
    });

    it("marks an unpaired surrogate quietly, and a pair as the one character it is", () => {
        const lone = markUnseen("a\u{D800}b\u{DC00}");

        expect(lone.plain).toBe("a<U+D800>b<U+DC00>");
        expect(lone.hasMarks).toBe(true);
        expect(lone.hasAlarm).toBe(false);
        expect(markUnseen("\u{1F600}").hasMarks).toBe(false);
    });

    it("has the same emoji, joiner-script and ideograph ranges as the Rust side", () => {
        expect(rangesIn(EVERY_CODE_POINT.filter((code) => EMOJI.test(String.fromCodePoint(code))))).toStrictEqual(SHARED.emoji);
        expect(JOINER_SCRIPT_RANGES).toStrictEqual(SHARED.joinerScripts);
        expect(IDEOGRAPH_RANGES).toStrictEqual(SHARED.ideographs);
        expect(SPACE_SCRIPT_RANGES).toStrictEqual(SHARED.spaceScripts);
        expect(RTL_SCRIPT_RANGES).toStrictEqual(SHARED.rtlScripts);
    });
});

describe("a text shown with its hidden characters spelled", () => {
    it.each(SHARED.cases)("$name", ({ hasAlarm, hasMarks, plain, text }) => {
        const result = markUnseen(text);

        expect(result.plain).toBe(plain);
        expect(result.hasMarks).toBe(hasMarks);
        expect(result.hasAlarm).toBe(hasAlarm);
    });

    it.each(SHARED.file)("a file: $name", ({ hasAlarm, hasMarks, plain, text }) => {
        const result = markUnseen(text, { kind: "file" });

        expect(result.plain).toBe(plain);
        expect(result.hasMarks).toBe(hasMarks);
        expect(result.hasAlarm).toBe(hasAlarm);
    });

    it.each(SHARED.prose)("prose: $name", ({ hasAlarm, hasMarks, plain, text }) => {
        const result = markUnseen(text, { kind: "prose" });

        expect(result.plain).toBe(plain);
        expect(result.hasMarks).toBe(hasMarks);
        expect(result.hasAlarm).toBe(hasAlarm);
    });

    it("keeps every character: the pieces put back together are the text, with marks as the character they stand for", () => {
        const text = "ls \u{202E}evil\u{200B}\r\n\u{1F468}\u{200D}\u{1F469}";
        const { pieces } = markUnseen(text);
        const back = pieces.map((piece) => (piece.kind === "text" ? piece.text : piece.character)).join("");

        expect(back).toBe(text);
    });

    it("tells a typed `<U+202E>` from a real mark: only a mark is a piece of its own", () => {
        const typed = markUnseen("<U+202E>");
        const real = markUnseen("\u{202E}");

        expect(typed.pieces.every((piece) => piece.kind === "text")).toBe(true);
        expect(real.pieces).toStrictEqual([{ alarm: true, character: "\u{202E}", codePoint: 0x20_2e, kind: "mark", label: "U+202E" }]);
        expect(typed.plain).not.toBe(real.plain);
    });

    it("names the characters people have heard of", () => {
        expect(unseenName(0x20_2e)).toBe("right-to-left override");
        expect(unseenName(0xfe_ff)).toBe("byte order mark");
        expect(unseenName(0xe_00_41)).toBe("tag character");
        expect(unseenName(0x07)).toBe("control character");
    });
});

describe("when the engine refuses the Unicode property escapes", () => {
    const refusing = (source: string, flags: string): RegExp => {
        if (source.includes(String.raw`\p{`)) {
            throw new SyntaxError("Invalid property name");
        }

        return new RegExp(source, flags);
    };

    it("falls back to explicit ranges, and says so", () => {
        expect(buildUnseenPatterns().source).toBe("properties");
        expect(buildUnseenPatterns(refusing).source).toBe("fallback");
    });

    it.each([
        ["a bidirectional override", "ls \u{202E}evil", true],
        ["a bidirectional isolate", "a\u{2066}b", true],
        ["a zero width space", "a\u{200B}b", true],
        ["a byte order mark", "\u{FEFF}ls", true],
        ["a control character", "a\u{1B}b", true],
        ["a line separator", "a\u{2028}b", true],
        ["a tag character", "a\u{E0041}b", true],
        ["an emoji sequence", "\u{1F468}\u{200D}\u{1F469}", false],
        ["an accent and a Hebrew word", "caf\u{E9} \u{5E9}\u{5DC}\u{5D5}\u{5DD}", false],
    ])("still reads %s the same way", (_name, text, hasAlarm) => {
        const patterns = buildUnseenPatterns(refusing);

        expect(markUnseen(text, { patterns }).hasAlarm).toBe(hasAlarm);
        expect(markUnseen(text, { patterns }).plain).toBe(markUnseen(text).plain);
    });

    it("covers every character the fixture marks, and every emoji it lets a joiner join", () => {
        const patterns = buildUnseenPatterns(refusing);
        const inside = (ranges: Range[], code: number): boolean => ranges.some(([low, high]) => code >= low && code <= high);
        const unmarked: number[] = [];
        const notEmoji: number[] = [];

        for (const [low, high] of SHARED.hidden) {
            for (let code = low; code <= high; code += 1) {
                if (!inside(SHARED.spaces, code) && !patterns.hidden.test(String.fromCodePoint(code))) {
                    unmarked.push(code);
                }
            }
        }

        for (const [low, high] of SHARED.emoji) {
            for (let code = low; code <= high; code += 1) {
                if (!patterns.emoji.test(String.fromCodePoint(code))) {
                    notEmoji.push(code);
                }
            }
        }

        expect(unmarked.map((code) => code.toString(16))).toStrictEqual([]);
        expect(notEmoji.map((code) => code.toString(16))).toStrictEqual([]);
    });

    it("keeps a joiner between Persian letters quiet", () => {
        const result = markUnseen("\u{645}\u{6CC}\u{200C}\u{62E}", { patterns: buildUnseenPatterns(refusing) });

        expect(result.hasMarks).toBe(true);
        expect(result.hasAlarm).toBe(false);
    });
});

describe("a text of very many marks", () => {
    const marks = (text: string) => markUnseen(text).pieces.filter((piece) => piece.kind === "mark");
    const rest = (text: string): string => {
        const last = markUnseen(text).pieces.at(-1);

        return last?.kind === "text" ? last.text : "";
    };

    it("draws a bounded number of pieces, whatever the text, and warns when a folded mark is an alarm", () => {
        // A hundred times as many marks as pieces, and the same in pairs.
        for (const text of [`a${"\u{200B}".repeat(MAX_UNSEEN_PIECES * 100)}b`, "a\u{200B}".repeat(MAX_UNSEEN_PIECES * 50)]) {
            const result = markUnseen(text);

            expect(result.pieces.length).toBeLessThanOrEqual(MAX_UNSEEN_PIECES + 1);
            expect(result.hasAlarm).toBe(true);
            // Nothing is lost: the text is still whole in `plain`.
            expect(result.plain.replaceAll(/<U\+[0-9A-F]{4,6}>/gu, "")).toBe(text.replaceAll("\u{200B}", ""));
        }
    });

    it("does not warn for quiet marks, however many are folded", () => {
        // Persian prose with a non-joiner between letters, a file of private use glyphs, a command with no-break spaces: all explained.
        const persian = `\u{645}${"\u{200C}\u{645}".repeat(600)}`;
        const glyphs = "\u{E000}".repeat(1100);
        const spaces = "\u{A0}".repeat(100_000);

        for (const [text, kind] of [
            [persian, "prose"],
            [persian, "command"],
            [glyphs, "file"],
            [spaces, "command"],
        ] as const) {
            const result = markUnseen(text, { kind });

            expect(result.pieces.length).toBeGreaterThan(MAX_UNSEEN_PIECES - 1);
            expect(result.pieces.length).toBeLessThanOrEqual(MAX_UNSEEN_PIECES + 1);
            expect(result.hasMarks).toBe(true);
            expect(result.hasAlarm).toBe(false);
        }

        // Under the cap the answer is the same.
        expect(markUnseen(`\u{645}${"\u{200C}\u{645}".repeat(10)}`).hasAlarm).toBe(false);
    });

    it("never hides a mark behind the cap: past it they are written as text, in one piece, where they stand", () => {
        // Quiet marks first, so the cap is spent, then a command that hides a zero-width space between its words.
        const text = `${"\u{A0}".repeat(MAX_UNSEEN_PIECES * 2)}; rm a\u{200B}b\u{200B}c`;

        expect(rest(text).endsWith("; rm a<U+200B>b<U+200B>c")).toBe(true);
        expect(markUnseen(text).hasAlarm).toBe(true);
        expect(marks(text)).toHaveLength(MAX_UNSEEN_PIECES);
    });

    it("keeps an alarm that comes after many quiet marks, written where it stands, and warns", () => {
        const text = `${"\u{E000}".repeat(MAX_UNSEEN_PIECES * 2)}ls \u{202E}evil`;

        expect(rest(text)).toContain("ls <U+202E>evil");
        expect(markUnseen(text).hasAlarm).toBe(true);
    });

    it("keeps a typed `<U+` in the folded part from passing for a mark", () => {
        const text = `${"\u{200B}".repeat(MAX_UNSEEN_PIECES * 2)}<U+202E>`;

        expect(rest(text)).toContain("<U+003C>U+202E>");
    });

    it("draws a text under the cap whole, with no alarm of its own", () => {
        const result = markUnseen("a\u{E000}b\u{A0}c");

        expect(result.pieces).toHaveLength(5);
        expect(result.hasAlarm).toBe(false);
    });
});

describe("the strings of a call's arguments", () => {
    it("takes the keys and the strings at any depth as prose", () => {
        expect(inputTexts({ list: ["a", { deep: "b" }], note: "c" })).toStrictEqual([
            { kind: "prose", text: "list" },
            { kind: "prose", text: "a" },
            { kind: "prose", text: "deep" },
            { kind: "prose", text: "b" },
            { kind: "prose", text: "note" },
            { kind: "prose", text: "c" },
        ]);
    });

    it("takes the top-level `content` as a file only for a file write", () => {
        const input = { content: "\u{FEFF}text", nested: { content: "x" } };

        expect(inputTexts(input, "fs_write")).toContainEqual({ kind: "file", text: "\u{FEFF}text" });
        expect(inputTexts(input, "fs_write")).toContainEqual({ kind: "prose", text: "x" });
        expect(inputTexts(input)).toContainEqual({ kind: "prose", text: "\u{FEFF}text" });
        expect(inputTexts(input, "some_server_tool")).toContainEqual({ kind: "prose", text: "\u{FEFF}text" });
    });

    it("knows the file write by the name a run gives it, and no other tool", () => {
        for (const name of ["fs_write", "device_ab12cd__fs_write", "device_ab12cd__fs_write_2", "device___fs_write"]) {
            expect(isFileWrite(name), name).toBe(true);
        }

        for (const name of [undefined, "", "fs_read", "mcp_files__fs_write", "device_ab12cd__fs_write_x", "my_fs_write", "device_ab12cd__fs_writer"]) {
            expect(isFileWrite(name), String(name)).toBe(false);
        }
    });

    it("does not mark the Arabic marks above a number, which draw something", () => {
        expect(markUnseen("\u{627}\u{890} 1\u{891}", { kind: "prose" }).hasMarks).toBe(false);
    });
});

/** `levels` arrays, one inside the next, around one string. */
const nestedArrays = (levels: number): unknown => {
    let value: unknown = "x";

    for (let level = 0; level < levels; level += 1) {
        value = [value];
    }

    return value;
};

describe("arguments nested too deep to read", () => {
    it("are read whole up to the limit, and past it end in one mark instead of running out of stack", () => {
        // The outer object is the first level, so `MAX_INPUT_DEPTH - 1` arrays inside it reach the limit exactly, and one more passes it.
        expect(inputTexts({ a: nestedArrays(MAX_INPUT_DEPTH - 1) })).toStrictEqual([
            { kind: "prose", text: "a" },
            { kind: "prose", text: "x" },
        ]);
        expect(inputTexts({ a: nestedArrays(MAX_INPUT_DEPTH) })).toStrictEqual([
            { kind: "prose", text: "a" },
            { kind: "prose", text: "", tooDeep: true },
        ]);
        expect(inputTexts(nestedArrays(MAX_INPUT_DEPTH))).toStrictEqual([{ kind: "prose", text: "x" }]);
        expect(inputTexts(nestedArrays(MAX_INPUT_DEPTH + 1))).toStrictEqual([{ kind: "prose", text: "", tooDeep: true }]);

        const deep = inputTexts({ a: nestedArrays(100_000) });

        expect(deep).toContainEqual({ kind: "prose", text: "", tooDeep: true });
        expect(deep.filter((entry) => entry.tooDeep)).toHaveLength(1);
    });
});

describe("the narrower line of characters that hide or reorder text", () => {
    // Each row: a class that hides or reorders text and one on the other side of the line, then an example of each. The card warns for the first.
    const rows: [string, string, string, string][] = [
        ["a right-to-left override", "a soft hyphen", "invoice\u{202E}fdp.exe", "Be\u{AD}richt"],
        ["a direction isolate", "a line separator", "a\u{2066}b\u{2069}c", "one\u{2028}two"],
        ["tag characters", "a paragraph separator", "hello\u{E0069}\u{E0067}", "one\u{2029}two"],
        ["a zero-width space inside a word", "a zero-width space at a word's edge", "pass\u{200B}word", "notes\u{200B}.txt"],
        ["a joiner between Latin letters", "a lone carriage return", "ad\u{200D}min", "one\rtwo"],
        ["a byte order mark inside a word", "a byte order mark at the very start", "he\u{FEFF}llo", "\u{FEFF}hello"],
        ["a zero-width space between digits", "a form feed", "100\u{200B}0", "one\ftwo"],
        ["a misplaced variation selector", "an escape character", "a\u{FE0F}b", "one\u{1B}[0mtwo"],
        ["an ideographic selector after a Latin letter", "an Arabic letter mark beside Arabic", "a\u{E0100}", "مرحبا\u{61C} ok"],
        ["an Arabic letter mark between digits", "a right-to-left mark beside Hebrew", "12\u{61C}34", "שלום\u{200F} ok"],
        ["a left-to-right mark among Latin letters", "a Hangul filler before a space", "ab\u{200E}cd", "a\u{3164} b"],
        ["an invisible operator inside a number", "a word joiner after a word", "10\u{2062}00", "end\u{2060} next"],
        ["a run of blanks inside a word", "a combining grapheme joiner at a word's edge", "pa\u{200B}\u{2060}ss", "word\u{34F}."],
    ];

    it.each(rows)("counts %s, and not %s", (_hidesLabel, _shownLabel, hides, shown) => {
        expect(concealsText(hides, { kind: "prose" })).toBe(true);
        expect(concealsText(shown, { kind: "prose" })).toBe(false);
        expect(markUnseen(hides, { kind: "prose" }).hasAlarm).toBe(true);
    });

    it("still has the card warn for the characters it no longer counts", () => {
        for (const text of [
            "Be\u{AD}richt",
            "one\u{2028}two",
            "one\rtwo",
            "one\ftwo",
            "one\u{1B}[0mtwo",
            "\u{FEFF}hello",
            "notes\u{200B}.txt",
            "مرحبا\u{61C} ok",
        ]) {
            expect(markUnseen(text, { kind: "prose" }).hasAlarm).toBe(true);
        }
    });

    it.each([
        ["two Arabic letter marks between digits", "12\u{61C}\u{61C}34", "command"],
        ["a right-to-left mark after a digit with an Arabic mark", "1\u{651}\u{200F}2", "command"],
        ["a zero-width space beside a soft hyphen", "pass\u{200B}\u{AD}word", "prose"],
        ["a joiner beside a control character", "ad\u{200D}\u{1}min", "prose"],
        ["an unassigned character that draws nothing, inside a word", "pass\u{FFF0}word", "prose"],
        ["a reserved tag-block character inside a word", "pass\u{E0080}word", "prose"],
        ["a musical format control inside a word", "pass\u{1D173}word", "prose"],
        ["a hieroglyph format control inside a word", "pass\u{13430}word", "prose"],
        ["a combining grapheme joiner inside a word", "pa\u{34F}ss", "prose"],
        ["a Mongolian vowel separator between Latin letters", "pa\u{180E}ss", "prose"],
        ["a Khmer blank inside a word", "pa\u{17B4}ss", "prose"],
        ["a Hangul filler inside a word", "pa\u{1160}ss", "prose"],
        ["a half-width Hangul filler inside a word", "pa\u{FFA0}ss", "prose"],
        ["an interlinear annotation inside a word", "pa\u{FFF9}ss", "prose"],
        ["a deprecated format character inside a word", "pa\u{206C}ss", "prose"],
        ["a shorthand format control inside a word", "pa\u{1BCA0}ss", "prose"],
        ["a blank after a decomposed accent", "re\u{301}\u{200B}sume", "prose"],
        ["a right-to-left mark opening a paragraph after Hebrew", "\u{5D0}\u{2029}\u{200F}1 - 2", "prose"],
        ["a right-to-left mark after Hebrew and a lone carriage return", "\u{5D0}\r\u{200F}1 - 2", "prose"],
        ["a right-to-left mark closing a paragraph before Hebrew", "1 - 2\u{200F}\u{2029}\u{5D0}", "prose"],
        ["a right-to-left mark cut off from Hebrew by a Hangul filler", "\u{200F}\u{3164}\u{5D0} x y", "prose"],
        ["a right-to-left mark cut off from Hebrew by a spacing mark", "\u{5D0}\u{903}\u{200F}1 - 2", "prose"],
        ["a left-to-right mark cut off from Arabic by a spacing mark", "\u{628}\u{903}\u{200E}1 - 2", "prose"],
        ["an Arabic letter mark cut off from Hebrew by a spacing vowel sign", "\u{5D0}\u{93E}\u{61C}1 - 2", "prose"],
        ["a right-to-left mark cut off from Hebrew by a musical spacing mark", "\u{5D0}\u{1D165}\u{200F}1 - 2", "prose"],
        ["a right-to-left mark cut off from Hebrew by a left-to-right Kannada vowel sign", "\u{5D0}\u{CBF}\u{200F}1 - 2", "prose"],
        ["an Arabic letter mark cut off from Arabic by a left-to-right Kannada vowel sign", "\u{628}\u{CC6}\u{61C}1 - 2", "file"],
        ["a right-to-left mark cut off from Hebrew by the Bhaiksuki virama", "1 - 2\u{200F}\u{11C3F}\u{5D0}", "command"],
        ["a right-to-left mark cut off from Hebrew by a Zanabazar Square vowel sign", "\u{5D0}\u{11A07}\u{200F}1 - 2", "prose"],
    ] as const)("counts %s", (_name, text, kind) => {
        expect(concealsText(text, { kind })).toBe(true);
        expect(markUnseen(text, { kind }).hasAlarm).toBe(true);
    });

    it("reads a long run of hidden characters in linear time", () => {
        const run = "\u{200B}\u{AD}\u{FFF0}".repeat(100_000);

        expect(concealsText(`a${run}`, { kind: "prose" })).toBe(false);
        expect(concealsText(`a${run}b`, { kind: "prose" })).toBe(true);
    });

    it("counts a right-to-left mark as ordinary by Hebrew across a soft hyphen and combining marks", () => {
        expect(concealsText("\u{5D0}\u{AD}\u{301}\u{200F} ok", { kind: "command" })).toBe(false);
    });

    it("draws the same line with the fallback expressions, letters past the basic planes and decomposed accents included", () => {
        const patterns = buildUnseenPatterns((source, flags) => {
            if (source.includes(String.raw`\p{`)) {
                throw new SyntaxError("Invalid property name");
            }

            return new RegExp(source, flags);
        });

        for (const text of [
            "pass\u{200B}word",
            "re\u{301}\u{200B}sume",
            "\u{FF50}\u{FF41}\u{200B}\u{FF53}\u{FF53}",
            "\u{1D41A}\u{200B}\u{1D41B}",
            "12\u{61C}\u{61C}34",
        ]) {
            expect(concealsText(text, { kind: "prose", patterns })).toBe(true);
        }

        // A symbol of an Arabic block is no letter: in a command, where the card does not quiet it, a right-to-left mark by it still counts.
        expect(concealsText("12\u{200F}\u{FDCF}", { kind: "command", patterns })).toBe(true);

        for (const text of ["Be\u{AD}richt", "notes\u{200B}.txt", "مرحبا\u{61C} ok", "كتابٌ\u{61C} ok"]) {
            expect(concealsText(text, { kind: "prose", patterns })).toBe(false);
        }
    });

    it("leaves what is ordinary unmarked or quiet: emoji, flags, joiners of their scripts, ideograph selectors", () => {
        for (const text of [
            "\u{2764}\u{FE0F}",
            "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}",
            "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}",
            "می\u{200C}خواهم",
            "葛\u{E0100}",
            "كتابٌ\u{61C} ok",
            "plain text",
        ]) {
            expect(concealsText(text, { kind: "prose" })).toBe(false);
        }
    });
});
