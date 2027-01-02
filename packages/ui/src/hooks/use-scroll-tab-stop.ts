import type { RefObject } from "react";
import { useEffect } from "react";

import { tabbablesIn } from "./use-focus-trap";

/**
 * Lets the keyboard reach an area that scrolls, so the arrow keys move it: a Tab stop while its content does not fit and nothing in it
 * takes the focus, and none otherwise, as a stop that does nothing is in the way. Some browsers do this by themselves, Safari does not.
 */
const useScrollTabStop = (area: RefObject<HTMLElement | null>): void => {
    useEffect(() => {
        const element = area.current;

        if (!element) {
            return undefined;
        }

        const update = () => {
            const isScrolled = element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth;

            if (isScrolled && tabbablesIn(element).length === 0) {
                // Set once: it is among the attributes watched below.
                if (element.tabIndex !== 0) {
                    element.tabIndex = 0;
                }
            } else if (document.activeElement !== element) {
                element.removeAttribute("tabindex");
            }
        };
        const sizes = new ResizeObserver(update);
        const watch = () => {
            sizes.observe(element);

            for (const child of element.children) {
                sizes.observe(child);
            }
        };
        // What is loaded later is watched as well, and a control inside that comes, goes or is turned off changes whether the area is a stop.
        const content = new MutationObserver(() => {
            watch();
            update();
        });

        watch();
        content.observe(element, { attributeFilter: ["disabled", "hidden", "tabindex"], childList: true, subtree: true });

        return () => {
            sizes.disconnect();
            content.disconnect();
        };
    }, [area]);
};

export default useScrollTabStop;
