/** Closer than a line of the panel's text is high, so nothing that hides a line fits between two sampled points. */
const SAMPLE_EVERY_PX = 10;

/** Points from just inside one edge to just inside the other, no further apart than the sampling step. */
const samplesBetween = (from: number, to: number): number[] => {
    const first = from + 1;
    const last = to - 1;
    const steps = Math.ceil((last - first) / SAMPLE_EVERY_PX);

    return Array.from({ length: steps + 1 }, (_, index) => (steps === 0 ? first : first + ((last - first) * index) / steps));
};

/**
 * Whether all of `element` is in front of the person: inside the visual viewport, and nothing over it or clipping it at
 * any of the points sampled across its box (a scroll container that cuts it, a dialog, a toast, the on-screen keyboard).
 * Says no when in doubt.
 */
export const isWhollyVisible = (element: Element | null | undefined): boolean => {
    if (!element) {
        return false;
    }

    const box = element.getBoundingClientRect();
    const view = window.visualViewport;
    const left = view?.offsetLeft ?? 0;
    const top = view?.offsetTop ?? 0;
    const right = left + (view?.width ?? window.innerWidth);
    const bottom = top + (view?.height ?? window.innerHeight);

    if (box.width <= 2 || box.height <= 2 || box.left < left || box.top < top || box.right > right || box.bottom > bottom) {
        return false;
    }

    const rows = samplesBetween(box.top, box.bottom);

    return samplesBetween(box.left, box.right).every((x) => rows.every((y) => element.contains(document.elementFromPoint(x, y))));
};
