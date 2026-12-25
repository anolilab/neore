import { activePromptId, scrollerOf } from "./minimap-active";

/** Where the next jump starts from, and whether that prompt's own start is scrolled out of view above. */
interface TurnPosition {
    id: string | undefined;
    isStartAbove: boolean;
}

/** A row this little above the view's edge still counts as at its start: a scroll lands on whole pixels. */
const EDGE_PX = 8;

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
 * Where the reader is. `lastTarget` is where the last jump went, while the reader has not scrolled since (`onReaderScroll`): it counts as
 * long as any of it is on screen, since near the end of a chat the list cannot scroll it to the top, and a short turn after it would be
 * measured in its place.
 */
export const measureTurnPosition = (order: ReadonlyArray<string>, lastTarget: string | undefined): TurnPosition => {
    const lastRow = lastTarget === undefined ? null : rowOf(lastTarget);

    if (lastTarget !== undefined && lastRow !== null && order.includes(lastTarget)) {
        const { bottom, top } = lastRow.getBoundingClientRect();

        if (bottom > 0 && top < window.innerHeight) {
            return { id: lastTarget, isStartAbove: false };
        }
    }

    const id = activePromptId(order);
    const row = id === undefined ? null : rowOf(id);

    if (row === null) {
        return { id, isStartAbove: false };
    }

    const scroller = scrollerOf(row);
    const viewTop = scroller === document.documentElement ? 0 : scroller.getBoundingClientRect().top;

    return { id, isStartAbove: row.getBoundingClientRect().top < viewTop - EDGE_PX };
};

const SCROLL_KEYS: ReadonlySet<string> = new Set(["ArrowDown", "ArrowUp", "End", "Home", "PageDown", "PageUp"]);

/** Calls `onScroll` once the reader scrolls on their own: a wheel, a touch, a press (the scrollbar, another jump) or a scroll key. Returns a stop. */
export const onReaderScroll = (onScroll: () => void): (() => void) => {
    const controller = new AbortController();
    const options = { capture: true, passive: true, signal: controller.signal };

    for (const type of ["pointerdown", "touchmove", "wheel"] as const) {
        document.addEventListener(type, onScroll, options);
    }

    document.addEventListener(
        "keydown",
        (event) => {
            // With a modifier it can be the jump's own key.
            if (SCROLL_KEYS.has(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
                onScroll();
            }
        },
        options,
    );

    return () => controller.abort();
};
