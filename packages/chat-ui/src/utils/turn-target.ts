/** Where the next jump starts from, and whether that prompt's own start is scrolled out of view above. */
export interface TurnPosition {
    id: string | undefined;
    isStartAbove: boolean;
}

/**
 * The prompt a jump goes to. "previous" from inside a long reply goes to the start of that turn first, then to the turn before it, as a
 * player's back key does. `undefined` when there is no turn that way.
 */
export const turnTarget = (order: ReadonlyArray<string>, position: TurnPosition, direction: "next" | "previous"): string | undefined => {
    const index = position.id === undefined ? -1 : order.indexOf(position.id);

    if (direction === "next") {
        return order[index + 1];
    }

    if (index === -1) {
        return undefined;
    }

    return order[position.isStartAbove ? index : index - 1];
};

/** The line that decides which prompt is being read, as a share of the view's height: the middle, so a prompt brought there is reached too. */
const READING_LINE_RATIO = 0.5;

/** A prompt this little above the view's edge still counts as at its start: a scroll lands on whole pixels. */
const EDGE = 8;

/** A list of prompts as it is scrolled now, in points or pixels. */
export interface TurnView {
    height: number;
    isAtEnd: boolean;
    /** Where a prompt starts, below the top of the view (negative above it); `undefined` for one that is not in the list. */
    topOf: (id: string) => number | undefined;
    /** Where the list itself begins in the view, when something else is above it. */
    viewTop?: number;
}

/**
 * The prompt being read: the last one, in order, that has reached the reading line. At the end of a list the newest prompt can sit below that
 * line, since the list cannot scroll it up there, so every one on screen counts.
 */
export const placeIn = (order: ReadonlyArray<string>, { height, isAtEnd, topOf, viewTop = 0 }: TurnView): TurnPosition => {
    const id = order.findLast((candidate) => {
        const top = topOf(candidate);

        return top !== undefined && (isAtEnd ? top < height : top <= height * READING_LINE_RATIO);
    });

    return { id, isStartAbove: id !== undefined && (topOf(id) ?? viewTop) < viewTop - EDGE };
};
