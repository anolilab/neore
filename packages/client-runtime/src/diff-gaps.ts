/**
 * The lines of a file that a diff leaves out: where they are, how many, and which of them are shown. Nothing here reads a file: the text is
 * the caller's, at the commit the patch is of, and it counts only once it says the same as the patch wherever both have a line.
 */
import type { DiffRow } from "./diff-rows";
import type { NumberedDiffLine } from "./pull-request-diff";

export interface DiffGap {
    /** How many lines are left out; `null` for the end of the file, whose length the patch does not tell. */
    count: number | null;
    /** Position in the patch of the hunk header below the gap, which names it; `null` for the gap after the last hunk. */
    hunk: number | null;
    /** The gap's first line in each file. */
    newStart: number;
    oldStart: number;
}

/** How many lines are shown at each end of a gap: under the change above it, and over the change below it. */
export interface ShownLines {
    bottom: number;
    top: number;
}

/** A line of the file that is not in the patch, with its number in each file. */
export interface FileLine {
    new: number;
    old: number;
    text: string;
}

export const NONE_SHOWN: ShownLines = { bottom: 0, top: 0 };

/** Unchanged lines a host puts around a change. */
const CONTEXT_LINES = 3;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

interface Hunk {
    at: number;
    isWhole: boolean;
    newEnd: number;
    newStart: number;
    oldEnd: number;
    oldStart: number;
    /** Whether the file ends with the hunk. */
    reachesEnd: boolean;
}

/** A side with no line in the hunk is numbered by the line before it. */
const firstLine = (start: number, count: number): number => (count === 0 ? start + 1 : start);

const hunkAt = (lines: ReadonlyArray<NumberedDiffLine>, at: number, end: number): Hunk | undefined => {
    const header = HUNK_HEADER.exec(lines[at]?.text ?? "");

    if (header === null) {
        return undefined;
    }

    const [oldFrom, oldCount, newFrom, newCount] = [header[1], header[2] ?? "1", header[3], header[4] ?? "1"].map(Number) as [number, number, number, number];
    const own = lines.slice(at + 1, end);
    const content = own.filter((line) => line.place !== null);
    const lastChange = content.findLastIndex((line) => line.kind !== "context");

    return {
        at,
        isWhole: content.filter((line) => line.newLine !== null).length === newCount && content.filter((line) => line.oldLine !== null).length === oldCount,
        newEnd: firstLine(newFrom, newCount) + newCount,
        newStart: firstLine(newFrom, newCount),
        oldEnd: firstLine(oldFrom, oldCount) + oldCount,
        oldStart: firstLine(oldFrom, oldCount),
        reachesEnd: newCount === 0 || content.length - 1 - lastChange < CONTEXT_LINES || own.some((line) => line.kind === "meta"),
    };
};

/**
 * The gaps of a patch, from top to bottom. A patch whose hunks do not fit together (the lines between two are not as many in both files)
 * has none. After a hunk that was cut short nothing is known, so there is none there either.
 */
export const diffGaps = (lines: ReadonlyArray<NumberedDiffLine>): DiffGap[] => {
    const starts = lines.flatMap((line, at) => (line.kind === "hunk" ? [at] : []));
    const gaps: DiffGap[] = [];
    let newStart = 1;
    let oldStart = 1;
    let last: Hunk | undefined;

    for (const [index, at] of starts.entries()) {
        const hunk = hunkAt(lines, at, starts[index + 1] ?? lines.length);
        const count = hunk === undefined ? -1 : hunk.newStart - newStart;

        if (hunk === undefined || count < 0 || count !== hunk.oldStart - oldStart || (last !== undefined && !last.isWhole)) {
            return [];
        }

        if (count > 0) {
            gaps.push({ count, hunk: at, newStart, oldStart });
        }

        ({ newEnd: newStart, oldEnd: oldStart } = hunk);
        last = hunk;
    }

    if (last !== undefined && last.isWhole && !last.reachesEnd) {
        gaps.push({ count: null, hunk: null, newStart, oldStart });
    }

    return gaps;
};

const BYTE_ORDER_MARK = "\u{FEFF}";

/** The lines of a file, each without its line end. */
export const linesOfText = (text: string): string[] => {
    const lines = (text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text).split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));

    if (lines.at(-1) === "") {
        lines.pop();
    }

    return lines;
};

/** Whether the file says what the patch says, on every line of the new file the patch has. A last line that was cut in the patch is let go. */
export const agreesWithPatch = (lines: ReadonlyArray<NumberedDiffLine>, file: ReadonlyArray<string>): boolean => {
    const content = lines.filter((line) => line.newLine !== null);
    const start = lines.findLastIndex((line) => line.kind === "hunk");
    const isCut = hunkAt(lines, start, lines.length)?.isWhole === false;

    return content.every(({ newLine, text }, index) => {
        const own = file[(newLine ?? 0) - 1];
        const [shown = ""] = linesOfText(text.slice(1));

        return own === shown || (isCut && index === content.length - 1 && own?.startsWith(shown) === true);
    });
};

/** How many lines a gap leaves out, once the length of the file is known. */
export const gapCount = (gap: DiffGap, file: ReadonlyArray<string> | undefined): number | null =>
    gap.count ?? (file === undefined ? null : Math.max(0, file.length - gap.newStart + 1));

/** The rows of a diff with the lines shown of its gaps, and a row for what each still hides. Without `file` no line is shown. */
export const withGaps = (
    rows: ReadonlyArray<DiffRow>,
    gaps: ReadonlyArray<DiffGap>,
    shownOf: (gap: DiffGap) => ShownLines,
    file: ReadonlyArray<string> | undefined,
): DiffRow[] => {
    const rowsOf = (gap: DiffGap): DiffRow[] => {
        const count = gapCount(gap, file);

        if (count === null || file === undefined) {
            return [{ gap, hidden: count, kind: "gap" }];
        }

        const wanted = shownOf(gap);
        const top = Math.min(wanted.top, count);
        const bottom = Math.min(wanted.bottom, count - top);
        const line = (offset: number): DiffRow => {
            const position = gap.newStart + offset;

            return { kind: "file", line: { new: position, old: gap.oldStart + offset, text: file[position - 1] ?? "" } };
        };
        const hidden = count - top - bottom;

        return [
            ...Array.from({ length: top }, (_, offset) => line(offset)),
            ...(hidden === 0 ? [] : [{ gap, hidden, kind: "gap" } as const]),
            ...Array.from({ length: bottom }, (_, offset) => line(count - bottom + offset)),
        ];
    };
    const above = new Map(gaps.map((gap) => [gap.hunk, gap]));
    const atEnd = above.get(null);

    return [
        ...rows.flatMap((row) => {
            const gap = row.kind === "hunk" || row.kind === "folded" ? above.get(row.at) : undefined;

            return gap === undefined ? [row] : [...rowsOf(gap), row];
        }),
        ...(atEnd === undefined ? [] : rowsOf(atEnd)),
    ];
};
