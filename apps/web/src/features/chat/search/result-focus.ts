import type { KeyboardEvent } from "react";

/** Every result of a search: the links the arrow keys walk. Apart from the results themselves, which load only once somebody searches. */
const RESULT_SELECTOR = "[data-search-result]";

/** Moves the focus to a result, the first one by default. */
export const focusResult = (root: HTMLElement | null, index = 0): void => {
    root?.querySelectorAll<HTMLElement>(RESULT_SELECTOR)[index]?.focus();
};

/**
 * The key is this widget's alone. The app's own shortcuts listen on the document and take no notice of `preventDefault`: they would move the
 * focus a second time.
 */
export const claimKey = (event: KeyboardEvent): void => {
    event.preventDefault();
    event.nativeEvent.stopImmediatePropagation();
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

    claimKey(event);

    if (event.key === "ArrowUp" && at === 0) {
        onLeaveUp();
    } else {
        results[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
    }
};
