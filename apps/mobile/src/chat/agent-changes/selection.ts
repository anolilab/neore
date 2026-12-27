import type { DiffFileLine, DiffLineRange } from "@neore/client-runtime";
import { rangeOf } from "@neore/client-runtime";

/** The lines chosen in a file's diff, by position: from the one chosen first (`anchor`) to the one chosen last (`head`), either way. */
export interface LineSelection {
    anchor: number;
    head: number;
}

type Lines = ReadonlyArray<DiffFileLine>;

/** A line pressed: the choice goes up to it from the first line. A comment covers one hunk, so a line of another one starts anew. */
export const pickLine = (lines: Lines, current: LineSelection | undefined, index: number): LineSelection | undefined => {
    if (lines[index]?.selectable !== true) {
        return current;
    }

    const isExtending = current !== undefined && lines[current.anchor]?.hunk === lines[index]?.hunk;

    return { anchor: isExtending ? current.anchor : index, head: index };
};

/** The choice with its last line moved to the next one up or down, or `undefined` at the edge of the hunk. */
export const stepSelection = (lines: Lines, current: LineSelection, step: -1 | 1): LineSelection | undefined => {
    let head = current.head + step;

    // The "no newline" note is no line of the file.
    while (lines[head]?.selectable === false && lines[head]?.kind !== "hunk") {
        head += step;
    }

    return lines[head]?.selectable === true && lines[head]?.hunk === lines[current.anchor]?.hunk ? { anchor: current.anchor, head } : undefined;
};

export const isSelected = ({ anchor, head }: LineSelection, index: number): boolean => index >= Math.min(anchor, head) && index <= Math.max(anchor, head);

/** The chosen lines as a comment names and quotes them. */
export const selectedRange = (lines: Lines, { anchor, head }: LineSelection): DiffLineRange | undefined =>
    rangeOf(lines.slice(Math.min(anchor, head), Math.max(anchor, head) + 1).filter((line) => line.selectable));
