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

    const columns = [box.left + 1, box.left + box.width / 2, box.right - 1];
    const rows = [box.top + 1, box.top + box.height / 2, box.bottom - 1];

    return columns.every((x) => rows.every((y) => element.contains(document.elementFromPoint(x, y))));
};
