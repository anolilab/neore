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
