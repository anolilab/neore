/** The rows of a diff on screen, in one list for every view. Whatever is known of a line (its colours, marks, links, comments) is known by its place in the patch. */
import type { DiffLineKind, DiffPair } from "./pull-request-diff";

/**
 * One row, from top to bottom. A number is always a line's position in the patch, never the row's own place in the list: a row that stands
 * for no line of the patch has none, and moves no other.
 */
export type DiffRow
    /** A line across the whole width. */
    = | { at: number; kind: "hunk" | "line" }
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

/** The lines of the patch in a row, in the order they are read. */
export const linesOfRow = (row: DiffRow): number[] => {
    if (row.kind !== "pair") {
        return [row.at];
    }

    // An unchanged line is one line, though it is drawn on both sides.
    return (row.old === row.new ? [row.new] : [row.old, row.new]).filter((at) => at !== null);
};

/** Names a row by its lines, so it stays the same row when others come in above it. */
export const diffRowKey = (row: DiffRow): string => (row.kind === "pair" ? `${String(row.old)}:${String(row.new)}` : String(row.at));
