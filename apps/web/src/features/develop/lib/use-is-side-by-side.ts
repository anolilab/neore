import { useLayoutEffect, useState } from "react";

import { useDiffViewStore } from "./diff-view-store";

/** About 37 characters on each side. */
const MIN_WIDTH = 640;

/**
 * Whether the diffs of a list are shown side by side: the person's choice, where the list is wide enough. Asked of the list, which has its
 * width before a file is opened, so a large diff is not drawn in one column first.
 */
export const useIsSideBySide = (list: HTMLElement | null): boolean => {
    const sideBySide = useDiffViewStore((state) => state.sideBySide);
    const [isWide, setIsWide] = useState(false);

    useLayoutEffect(() => {
        if (list === null) {
            return undefined;
        }

        const measure = (): void => setIsWide(list.clientWidth >= MIN_WIDTH);
        const observer = new ResizeObserver(measure);

        measure();
        observer.observe(list);

        return () => observer.disconnect();
    }, [list]);

    return sideBySide && isWide;
};
