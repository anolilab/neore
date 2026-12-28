import { describe, expect, it } from "vitest";

import { changedWords, changedWordsOfLines } from "./changed-words";
import { numberDiffLines, pairDiffLines } from "./pull-request-diff";

/** Both lines with their changed parts in brackets. */
const marked = (before: string, after: string): [string, string] | undefined => {
    const words = changedWords(before, after);
    const show = (text: string, ranges: ReadonlyArray<{ end: number; start: number }>): string => {
        let shown = text;

        for (const { end, start } of ranges.toReversed()) {
            shown = `${shown.slice(0, start)}[${shown.slice(start, end)}]${shown.slice(end)}`;
        }

        return shown;
    };

    return words && [show(before, words.before), show(after, words.after)];
};

describe("changedWords", () => {
    it.each([
        ["one word", "const total = round(sum);", "const total = floor(sum);", "const total = [round](sum);", "const total = [floor](sum);"],
        ["a whole word for one letter", "return item;", "return items;", "return [item];", "return [items];"],
        ["what only one of them has", 'end("s1");', 'end("s1", "closed");', 'end("s1");', 'end("s1"[, "closed"]);'],
        [
            "a phrase as one change",
            "please say the old words here again",
            "please say some new things here again",
            "please say [the old words] here again",
            "please say [some new things] here again",
        ],
        ["two places", "call(first, same, second);", "call(third, same, fourth);", "call([first], same, [second]);", "call([third], same, [fourth]);"],
        ["a word more, without the blank before it", "it was worked out", "it was not worked out", "it was worked out", "it was [not] worked out"],
        ["the depth of a line", "  return value;", "      return value;", "[  ]return value;", "[      ]return value;"],
    ])("marks %s", (_name, before, after, left, right) => {
        expect(marked(before, after)).toEqual([left, right]);
    });

    it("marks nothing in two lines that share little, though they stand beside each other", () => {
        expect(changedWords("if (readOnly && label !== undefined) {", "if (selectable) {")).toBeUndefined();
        expect(changedWords("const session =", "const placed =")).toBeUndefined();
        expect(changedWords("", "added")).toBeUndefined();
        expect(changedWords(" ".repeat(3), "\t")).toBeUndefined();
    });

    it.each([
        ["an accent written as a character of its own", "naïve café one", "naïve cafe\u{301}s one", "naïve [café] one", "naïve [cafe\u{301}s] one"],
        ["a skin tone", "👍🏽 yes ok", "👍🏿 yes ok", "[👍🏽] yes ok", "[👍🏿] yes ok"],
        ["joined figures", "the family 👨‍👩‍👧 went home", "the family 👨‍👩‍👦 went home", "the family [👨‍👩‍👧] went home", "the family [👨‍👩‍👦] went home"],
        ["a flag", "made in 🇩🇪 with love", "made in 🇫🇷 with love", "made in [🇩🇪] with love", "made in [🇫🇷] with love"],
        [
            "a region's flag",
            "made in 🏴󠁧󠁢󠁥󠁮󠁧󠁿 with love and care and more",
            "made in 🏴󠁧󠁢󠁳󠁣󠁴󠁿 with love and care and more",
            "made in [🏴󠁧󠁢󠁥󠁮󠁧󠁿] with love and care and more",
            "made in [🏴󠁧󠁢󠁳󠁣󠁴󠁿] with love and care and more",
        ],
        ["a word that is not Latin", "значение равно 日本語 тут", "значение равно 中文 тут", "значение равно [日本語] тут", "значение равно [中文] тут"],
    ])("never cuts %s", (_name, before, after, left, right) => {
        expect(marked(before, after)).toEqual([left, right]);
    });

    it("leaves a very long line alone, and one of 500 characters without a word in order is quick", () => {
        const long = "a ".repeat(251);

        expect(changedWords(long, `${long}b`)).toBeUndefined();

        const pieces = "+-".repeat(250);

        // Past the table's limit all between the first and the last difference would be one change, and that shares too little.
        expect(changedWords(pieces, pieces.replaceAll("+", "*"))).toBeUndefined();
    });
});

describe("changedWordsOfLines", () => {
    it("counts in the patch's own lines, past their sign, and gives a line without a partner none", () => {
        const lines = numberDiffLines("@@ -1,3 +1,4 @@\n same\n-let total = 1;\n-gone\n+let total = 2;\n+entirely different words\n+only added\n");
        const words = changedWordsOfLines(lines, pairDiffLines(lines));

        expect([...words.keys()]).toEqual([2, 4]);
        expect(words.get(2)?.map(({ end, start }) => lines[2]?.text.slice(start, end))).toEqual(["1"]);
        expect(words.get(4)?.map(({ end, start }) => lines[4]?.text.slice(start, end))).toEqual(["2"]);
    });

    it("spends a bounded number of comparisons on a diff, also where no line gets a mark", () => {
        const budget = { cells: 5000 };
        const [left, right] = ["a+b-".repeat(12), "c*d/".repeat(12)];

        expect(changedWords(left, right, budget)).toBeUndefined();
        expect(budget.cells).toBeLessThan(5000 - 48 * 48);

        const before = budget.cells;

        // Not enough for a third table: what the lines begin and end with still tells.
        changedWords(left, right, budget);
        changedWords(left, right, budget);

        expect(budget.cells).toBe(before - 49 * 49);
        expect(marked("return first;", "return second;")).toEqual(["return [first];", "return [second];"]);
    });

    it("stops at a number of marks: the rest of a huge diff is drawn as it was", () => {
        const count = 5000;
        const lines = [
            ...Array.from({ length: count }, () => {
                return { text: "-let total = 1;" };
            }),
            ...Array.from({ length: count }, () => {
                return { text: "+let total = 2;" };
            }),
        ];
        const pairs = Array.from({ length: count }, (_, index) => {
            return { new: index + count, old: index };
        });

        expect(changedWordsOfLines(lines, pairs).size).toBe(4000);
    });
});
