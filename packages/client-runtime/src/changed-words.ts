/** The words that changed in a changed line of a diff. Pure, and bounded: a patch is whatever somebody else wrote. Shared by the web and the phone. */
import type { DiffPair } from "./pull-request-diff";

/** A piece of a text, in UTF-16 units, as `slice` takes it. */
export interface TextRange {
    end: number;
    start: number;
}

/** A longer line gets no marks: it is a built file or data, where words say little. */
const MAX_LINE_CHARS = 500;
/** The most cells of one pair's matching table. Past it, all between the first and the last difference is one change. */
const MAX_TABLE_CELLS = 10_000;
/** The same for a whole diff, where a pair of real code takes a few hundred: lines that turn out to share little cost as much as any. */
const MAX_DIFF_CELLS = 2_000_000;

/** The least that two lines have in common to be one line changed, of all their characters but the blanks. */
export const MIN_SHARED = 0.5;

/**
 * A word, a run of blanks, or one symbol. A letter keeps its accents, and an emoji all it is made of (skin tone, joined figures, a flag's
 * two letters, or the tags of a region's), so nothing a person sees as one character is cut.
 */
const PIECE =
    /[\p{L}\p{N}_$][\p{L}\p{N}\p{M}_$\u{200C}\u{200D}]*|\s+|\p{Regional_Indicator}{2}|.(?:[\p{M}\p{Emoji_Modifier}\u{E0020}-\u{E007F}]|\u{200D}.)*/gsu;

const WORD_ASCII = /[\w$]/u;

/** What an ASCII character is: 0 a symbol, 1 of a word, 2 blank. */
const ASCII_KIND = Uint8Array.from({ length: 128 }, (_, code) => {
    const character = String.fromCodePoint(code);

    if (character.trim() === "") {
        return 2;
    }

    return WORD_ASCII.test(character) ? 1 : 0;
});

/** The pieces of a text. Nearly every line of code is ASCII, which a loop splits many times faster than the expression. */
const piecesOf = (text: string): string[] => {
    const pieces: string[] = [];
    let start = 0;
    let kind = 0;

    for (let index = 0; index < text.length; index += 1) {
        const next = ASCII_KIND[text.codePointAt(index) ?? 0];

        if (next === undefined) {
            return text.match(PIECE) ?? [];
        }

        if (index > start && (next === 0 || next !== kind)) {
            pieces.push(text.slice(start, index));
            start = index;
        }

        kind = next;
    }

    if (start < text.length) {
        pieces.push(text.slice(start));
    }

    return pieces;
};
/** Blanks are a piece of their own, so the first unit tells. */
const isBlank = (piece: string): boolean => (piece.codePointAt(0) ?? 0) <= 32 || piece.trim() === "";
const weightOf = (pieces: ReadonlyArray<string>): number => pieces.reduce((sum, piece) => sum + (isBlank(piece) ? 0 : piece.length), 0);

/** Which pieces of `a` and `b` are in their longest common sequence. Takes what its table has from `budget`, and matches nothing without enough. */
const matchMiddle = (a: ReadonlyArray<string>, b: ReadonlyArray<string>, budget: { cells: number }): { a: boolean[]; b: boolean[] } => {
    const kept = { a: a.map(() => false), b: b.map(() => false) };
    const width = b.length + 1;

    const cells = (a.length + 1) * width;

    if (cells > Math.min(MAX_TABLE_CELLS, budget.cells)) {
        return kept;
    }

    // eslint-disable-next-line no-param-reassign -- the budget is shared by every line of one diff, so its use is the point of the call
    budget.cells -= cells;

    const table = new Uint16Array(cells);
    const at = (row: number, column: number): number => table[row * width + column] ?? 0;

    for (let row = a.length - 1; row >= 0; row -= 1) {
        for (let column = b.length - 1; column >= 0; column -= 1) {
            table[row * width + column] = a[row] === b[column] ? at(row + 1, column + 1) + 1 : Math.max(at(row + 1, column), at(row, column + 1));
        }
    }

    let row = 0;
    let column = 0;

    while (row < a.length && column < b.length) {
        if (a[row] === b[column]) {
            kept.a[row] = true;
            kept.b[column] = true;
            row += 1;
            column += 1;
        } else if (at(row + 1, column) >= at(row, column + 1)) {
            row += 1;
        } else {
            column += 1;
        }
    }

    return kept;
};

/** The pieces that are not kept, as ranges. Blanks between two changes are part of the change: a phrase is one mark, not one a word. */
const rangesOf = (pieces: ReadonlyArray<string>, kept: ReadonlyArray<boolean>, offset: number): TextRange[] => {
    const ranges: TextRange[] = [];
    let start = offset;
    let hasOnlyBlanksSince = false;

    for (const [index, piece] of pieces.entries()) {
        const end = start + piece.length;
        const last = ranges.at(-1);

        if (kept[index] !== true) {
            if (last !== undefined && (last.end === start || hasOnlyBlanksSince)) {
                last.end = end;
            } else {
                ranges.push({ end, start });
            }

            hasOnlyBlanksSince = true;
        } else if (!isBlank(piece)) {
            hasOnlyBlanksSince = false;
        }

        start = end;
    }

    return ranges;
};

/** A change of words without the blanks around it; one of blanks alone stays as it is. */
const withoutBlankEdges = (text: string, { end, start }: TextRange): TextRange => {
    const changed = text.slice(start, end);

    return changed.trim() === "" ? { end, start } : { end: start + changed.trimEnd().length, start: end - changed.trimStart().length };
};

/**
 * What changed between a removed line and the added one beside it, or `undefined` when they have too little in common to be one line changed.
 * Lines compared for one diff share a `budget`.
 */
// eslint-disable-next-line unicorn/no-object-as-default-parameter -- the default is built on each call, so each call without a budget gets its own
export const changedWords = (before: string, after: string, budget = { cells: MAX_DIFF_CELLS }): { after: TextRange[]; before: TextRange[] } | undefined => {
    if (before === after || before.length > MAX_LINE_CHARS || after.length > MAX_LINE_CHARS) {
        return undefined;
    }

    const a = piecesOf(before);
    const b = piecesOf(after);
    let head = 0;
    let tail = 0;

    while (head < a.length && head < b.length && a[head] === b[head]) {
        head += 1;
    }

    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
        tail += 1;
    }

    const middleA = a.slice(head, a.length - tail);
    const middleB = b.slice(head, b.length - tail);
    const kept = matchMiddle(middleA, middleB, budget);
    const shared = weightOf([...a.slice(0, head), ...middleA.filter((_, index) => kept.a[index]), ...a.slice(a.length - tail)]);
    const all = weightOf(a) + weightOf(b);

    if (all === 0 || (2 * shared) / all < MIN_SHARED) {
        return undefined;
    }

    const offset = a.slice(0, head).join("").length;

    return {
        after: rangesOf(middleB, kept.b, offset).map((range) => withoutBlankEdges(after, range)),
        before: rangesOf(middleA, kept.a, offset).map((range) => withoutBlankEdges(before, range)),
    };
};

/** The most marks one diff gets: each is an element, and drawing them takes longer than finding them. */
const MAX_MARKS = 4000;

/**
 * The marks of a diff's lines, by the line's place in the patch and counted in its text with the leading `+` or `-`. A line without a partner,
 * or with one it shares little with, has none. Past `MAX_MARKS` the rest of the diff stays unmarked.
 */
export const changedWordsOfLines = (lines: ReadonlyArray<{ text: string }>, pairs: ReadonlyArray<DiffPair>): ReadonlyMap<number, ReadonlyArray<TextRange>> => {
    const marks = new Map<number, ReadonlyArray<TextRange>>();
    const afterSign = (ranges: ReadonlyArray<TextRange>): TextRange[] =>
        ranges.map(({ end, start }) => {
            return { end: end + 1, start: start + 1 };
        });
    const budget = { cells: MAX_DIFF_CELLS };
    let left = MAX_MARKS;

    for (const pair of pairs) {
        if (left <= 0) {
            break;
        }

        if ("full" in pair || pair.old === null || pair.new === null || pair.old === pair.new || pair.same === true) {
            continue;
        }

        const [before = "", after = ""] = [lines[pair.old]?.text, lines[pair.new]?.text];
        // "No newline at end of file" can stand beside a line, and is none.
        const words = before.startsWith("-") && after.startsWith("+") ? changedWords(before.slice(1), after.slice(1), budget) : undefined;

        if (words === undefined) {
            continue;
        }

        left -= words.before.length + words.after.length;

        if (words.before.length > 0) {
            marks.set(pair.old, afterSign(words.before));
        }

        if (words.after.length > 0) {
            marks.set(pair.new, afterSign(words.after));
        }
    }

    return marks;
};
