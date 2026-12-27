import { useLayoutEffect, useState } from "react";

import { useDiffViewStore } from "./diff-view-store";

/** About 37 characters on each side. */
const MIN_WIDTH = 640;

/**
 * Whether the diffs of a list are shown side by side: the person's choice, where the list is wide enough. Asked of the list, which has its
 * width before a file is opened, so a large diff is not drawn in one column first. `undefined` until the width is known, which is before
 * the first paint.
 */
export const useIsSideBySide = (list: HTMLElement | null): boolean | undefined => {
    const sideBySide = useDiffViewStore((state) => state.sideBySide);
    const [isWide, setIsWide] = useState<boolean>();

    useLayoutEffect(() => {
        if (list === null) {
            return undefined;
        }

        const observer = new ResizeObserver(() => {
            // Hidden (a closed part of a dialog): it stays as it was.
            if (list.clientWidth > 0) {
                setIsWide(list.clientWidth >= MIN_WIDTH);
            }
        });

        setIsWide(list.clientWidth >= MIN_WIDTH);
        observer.observe(list);

        return () => observer.disconnect();
    }, [list]);

    return sideBySide && isWide;
};
