import type { KeyboardEvent } from "react";

/** Every result of a search: the links the arrow keys walk. Apart from the results themselves, which load only once somebody searches. */
const RESULT_SELECTOR = "[data-search-result]";

/** Moves the focus to the first result. False when there is none. */
export const focusFirstResult = (root: Document | HTMLElement | null): boolean => {
    const first = root?.querySelector<HTMLElement>(RESULT_SELECTOR);

    first?.focus();

    return Boolean(first);
};

/** The arrow keys walk the results; up from the first one goes back to the field. */
export const walkResults = (event: KeyboardEvent<HTMLElement>, onLeaveUp: () => void): void => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
        return;
    }

    const results = [...event.currentTarget.querySelectorAll<HTMLElement>(RESULT_SELECTOR)];
    const at = results.indexOf(document.activeElement as HTMLElement);

    if (at === -1) {
        return;
    }

    event.preventDefault();

    if (event.key === "ArrowUp" && at === 0) {
        onLeaveUp();
    } else {
        results[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
    }
};
