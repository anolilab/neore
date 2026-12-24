/**
 * What a Markdown renderer can be made to spend on a text a stranger wrote. Each limit is far above what people write and far
 * below what hurts: the parser recurses once per nested quote or list, it compares emphasis marks with each other, and one short
 * table row can stand for hundreds of empty cells.
 */
/** A longer text is nearly always a pasted log. */
const MAX_CHARS = 30_000;
const MAX_INLINE_MARKS = 1500;
const MAX_TABLE_CELLS = 10_000;

/** Twelve quote or list markers in a row at the start of a line. A rule (`------`) is none: a list marker needs its space. */
const DEEP_NESTING = /^[ \t]*(?:(?:>|[*+-][ \t]|\d{1,9}[).][ \t])[ \t]*){12}/mu;
const INLINE_MARK = /[*<[\]_`~]/gu;
const PIPE = /\|/gu;

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/** Whether `text` could stall or break the renderer, so it is shown as the plain text it is. */
export const isCostlyMarkdown = (text: string): boolean => {
    if (text.length > MAX_CHARS || DEEP_NESTING.test(text) || count(text, INLINE_MARK) > MAX_INLINE_MARKS) {
        return true;
    }

    const lines = text.split("\n");
    // A table is as wide as its widest row, and a row with fewer cells is filled up to that.
    const columns = Math.max(...lines.map((line) => count(line, PIPE)));

    return columns * lines.length > MAX_TABLE_CELLS;
};
