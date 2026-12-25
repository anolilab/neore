import { activePromptId } from "./minimap-active";

/** Where the next jump starts from, and whether that prompt's own start is scrolled out of view above. */
interface TurnPosition {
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

const rowOf = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-list-message-id="${CSS.escape(id)}"]`);

/**
 * Where the reader is. The last jump's target counts while it is still on screen: near the end of a chat the list cannot scroll it to the
 * reading line, and measuring would then find the same prompt again and the keys would be stuck there.
 */
export const measureTurnPosition = (order: ReadonlyArray<string>, lastTarget: string | undefined): TurnPosition => {
    const lastTop = lastTarget === undefined ? undefined : rowOf(lastTarget)?.getBoundingClientRect().top;

    if (lastTarget !== undefined && lastTop !== undefined && order.includes(lastTarget) && lastTop >= 0 && lastTop < window.innerHeight) {
        return { id: lastTarget, isStartAbove: false };
    }

    const id = activePromptId(order);

    return { id, isStartAbove: id !== undefined && (rowOf(id)?.getBoundingClientRect().top ?? 0) < 0 };
};
