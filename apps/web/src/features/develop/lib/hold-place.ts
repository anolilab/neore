/** What scrolls an element: the nearest parent that can, else the page. */
export const scrollerOf = (element: Element): Element => {
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
        if (parent.scrollHeight > parent.clientHeight && ["auto", "scroll"].includes(getComputedStyle(parent).overflowY)) {
            return parent;
        }
    }

    return document.documentElement;
};

/** Whether any of the element is in view in what scrolls it. */
export const isInView = (element: Element, scroller: Element = scrollerOf(element)): boolean => {
    const view = scroller.getBoundingClientRect();
    const { bottom, top } = element.getBoundingClientRect();

    return bottom > Math.max(view.top, 0) && top < Math.min(view.bottom, document.documentElement.clientHeight);
};

/**
 * Notes where an element is on the screen, and answers what puts it back there once rows have come in above it. Browsers do this themselves
 * only for some insertions, and Safari for none.
 */
export const holdPlace = (element: Element): (() => void) => {
    const { top } = element.getBoundingClientRect();
    const restore = (): void => {
        const moved = element.getBoundingClientRect().top - top;

        if (element.isConnected && Math.abs(moved) >= 1) {
            scrollerOf(element).scrollTop += moved;
        }
    };

    return () => {
        restore();
        // The browser's own correction, where it makes one, comes with the next frame.
        requestAnimationFrame(restore);
    };
};
