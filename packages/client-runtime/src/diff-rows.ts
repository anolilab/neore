/** The rows of a diff on screen, in one list for every view. Whatever is known of a line (its colours, marks, links, comments) is known by its place in the patch. */
import type { DiffGap, FileLine } from "./diff-gaps";
import type { DiffLineKind, DiffPair } from "./pull-request-diff";
import type { FoldedHunk } from "./quiet-diff";

/**
 * One row, from top to bottom. A number is always a line's position in the patch, never the row's own place in the list: a row that stands
 * for no line of the patch has none, and moves no other.
 */
export type DiffRow =
    /** A line across the whole width. */
    | { at: number; kind: "hunk" | "line" }
    /** A line of the file the patch leaves out, on both sides. */
    | { kind: "file"; line: FileLine }
    /** What a gap still hides: `null` lines when nobody knows how many. */
    | { gap: DiffGap; hidden: number | null; kind: "gap" }
    /** In place of a hunk whose changes are all hidden, by the position of its header. */
    | { at: number; kind: "folded" }
    /** A line that only whitespace has changed in, drawn as the new one and unchanged. `old` is `null` for a blank line that is new. */
    | { kind: "same"; new: number; old: number | null }
    /** Side by side: a line on each side, or beside nothing. An unchanged line is on both. */
    | { kind: "pair"; new: number | null; old: number | null };

/** The rows of a patch: a line each, or side by side when its pairs are given. */
export const diffRows = (lines: ReadonlyArray<{ kind: DiffLineKind | "header" }>, pairs?: ReadonlyArray<DiffPair>): DiffRow[] => {
    const across = (at: number): DiffRow => {
        return { at, kind: lines[at]?.kind === "hunk" ? "hunk" : "line" };
    };

    if (pairs === undefined) {
        return lines.map((_, at) => across(at));
    }

    return pairs.map((pair) => ("full" in pair ? across(pair.full) : { kind: "pair", new: pair.new, old: pair.old }));
};

/** The rows of a patch from the pairs that `quietDiff` leaves: side by side, or in one column with the removed lines of a change before the added. */
export const quietRows = (
    lines: ReadonlyArray<{ kind: DiffLineKind | "header" }>,
    pairs: ReadonlyArray<DiffPair | FoldedHunk>,
    isSideBySide: boolean,
): DiffRow[] => {
    const rows: DiffRow[] = [];
    let added: DiffRow[] = [];
    const finishChange = (): void => {
        for (const row of added) {
            rows.push(row);
        }

        added = [];
    };

    for (const pair of pairs) {
        if (!isSideBySide && "old" in pair && pair.old !== pair.new && pair.same !== true) {
            if (pair.old !== null) {
                rows.push({ at: pair.old, kind: "line" });
            }

            if (pair.new !== null) {
                added.push({ at: pair.new, kind: "line" });
            }

            continue;
        }

        finishChange();

        if ("folded" in pair) {
            rows.push({ at: pair.folded, kind: "folded" });
        } else if ("full" in pair) {
            rows.push({ at: pair.full, kind: lines[pair.full]?.kind === "hunk" ? "hunk" : "line" });
        } else if (pair.same === true && pair.new !== null) {
            rows.push({ kind: "same", new: pair.new, old: pair.old });
        } else if (isSideBySide || pair.new === null) {
            rows.push({ kind: "pair", new: pair.new, old: pair.old });
        } else {
            rows.push({ at: pair.new, kind: "line" });
        }
    }

    finishChange();

    return rows;
};

/** The lines of the patch in a row, in the order they are read. */
export const linesOfRow = (row: DiffRow): number[] => {
    switch (row.kind) {
        case "file":
        case "folded":
        case "gap": {
            return [];
        }
        case "pair": {
            // An unchanged line is one line, though it is drawn on both sides.
            return (row.old === row.new ? [row.new] : [row.old, row.new]).filter((at) => at !== null);
        }
        case "same": {
            return [row.new];
        }
        default: {
            return [row.at];
        }
    }
};

/** Names a row by its lines, so it stays the same row when others come in above it. */
export const diffRowKey = (row: DiffRow): string => {
    switch (row.kind) {
        case "file": {
            return `file:${String(row.line.new)}`;
        }
        case "folded": {
            return `folded:${String(row.at)}`;
        }
        case "gap": {
            return `gap:${String(row.gap.hunk)}`;
        }
        case "pair":
        case "same": {
            return `${String(row.old)}:${String(row.new)}`;
        }
        default: {
            return String(row.at);
        }
    }
};
