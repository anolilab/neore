import type { TurnPosition } from "@neore/chat-ui/utils/turn-target";

import { placeOfReader } from "./minimap-active";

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

    return placeOfReader(order);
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
