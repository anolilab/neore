import type { TurnPosition } from "@neore/chat-ui/utils/turn-target";
import { placeIn } from "@neore/chat-ui/utils/turn-target";
import { useEffect, useState } from "react";

/** Whether a scrollable element is at its end, within a pixel for rounding. */
export const isScrolledToEnd = (scroller: { clientHeight: number; scrollHeight: number; scrollTop: number }): boolean =>
    scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;

/** The element that scrolls the message list: its nearest scrollable ancestor, or the page when there is none. */
const findScroller = (list: HTMLElement | null): HTMLElement => {
    for (let node = list?.parentElement ?? null; node; node = node.parentElement) {
        const { overflowY } = getComputedStyle(node);

        if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) {
            return node;
        }
    }

    return document.documentElement;
};

/** Rows are tagged by the message list; the rail reads the same tag. */
const ROW_SELECTOR = "[data-list-message-id]";
const LIST_SELECTOR = ".message-list";

/** Where the reader is among the prompts in `order`, measured now. A prompt that is not in the DOM (not loaded yet) is not picked. */
export const placeOfReader = (order: ReadonlyArray<string>): TurnPosition => {
    const wanted = new Set(order);
    const tops = new Map<string, number>();
    let list: HTMLElement | null = null;

    for (const element of document.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
        const id = element.dataset.listMessageId;

        if (id !== undefined && wanted.has(id)) {
            tops.set(id, element.getBoundingClientRect().top);
            // The list these rows are in: with split panes there are several.
            list ??= element.closest<HTMLElement>(LIST_SELECTOR);
        }
    }

    const scroller = findScroller(list ?? document.querySelector<HTMLElement>(LIST_SELECTOR));

    return placeIn(order, {
        height: window.innerHeight,
        isAtEnd: isScrolledToEnd(scroller),
        topOf: (id) => tops.get(id),
        viewTop: scroller === document.documentElement ? 0 : scroller.getBoundingClientRect().top,
    });
};

/**
 * Returns the id of the prompt being read. It is measured from the rows themselves on every
 * scroll, resize and list change, rather than from observer entries, so a row that jumps past
 * the line without crossing an observed edge cannot leave a stale highlight.
 */
export const useActivePromptId = (ids: ReadonlyArray<string>): string | undefined => {
    const [active, setActive] = useState<string | undefined>(undefined);
    // A string key, so a new array with the same ids does not restart the measuring.
    const key = ids.join("\u{0}");

    useEffect(() => {
        const order = key === "" ? [] : key.split("\u{0}");

        if (order.length === 0) {
            setActive(undefined);

            return undefined;
        }

        let frame = 0;

        const measure = () => {
            frame = 0;

            setActive(placeOfReader(order).id);
        };

        // At most one measure per frame: scroll events arrive far faster than the screen repaints.
        const schedule = () => {
            if (frame === 0) {
                frame = requestAnimationFrame(measure);
            }
        };

        schedule();
        // Scroll events do not bubble, so the scrolling chat container is caught in the capture phase.
        window.addEventListener("scroll", schedule, { capture: true, passive: true });
        window.addEventListener("resize", schedule);

        const list = document.querySelector(LIST_SELECTOR);
        const mutations = list ? new MutationObserver(schedule) : undefined;

        if (list && mutations) {
            mutations.observe(list, { childList: true, subtree: true });
        }

        // Images and other late content change row heights without a child-list mutation or scroll.
        const growth = list && typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : undefined;

        if (list && growth) {
            growth.observe(list);
        }

        return () => {
            if (frame !== 0) {
                cancelAnimationFrame(frame);
            }

            window.removeEventListener("scroll", schedule, { capture: true });
            window.removeEventListener("resize", schedule);
            mutations?.disconnect();
            growth?.disconnect();
        };
    }, [key]);

    return active;
};
