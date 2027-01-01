import { NEW_THREAD_ATTRIBUTE } from "@/features/chat/shared/focus-handoff";

/**
 * The thread list's search, as the Focus Search shortcut reaches it. The one search field lives in the window's top bar, so it is
 * there whether or not the sidebar is. A phone's sidebar sheet has a button that opens the search screen instead. With neither on the
 * page (a phone with the sheet shut) there is nothing to focus and the shortcut must leave the keystroke to the browser's find.
 */
export const SEARCH_INPUT_SELECTOR = "[data-search-input]";
/** The button that opens a phone's search screen, whose field takes the focus. */
const SEARCH_OPENER_SELECTOR = "[data-search-opener]";

/** The "New chat" buttons (`NEW_THREAD_ATTRIBUTE`): the place focus lands when the thread row that had it goes. */
export const THREAD_LIST_ENTRY_SELECTOR = `[${NEW_THREAD_ATTRIBUTE}]`;

// A collapsed sidebar stays mounted and slides off-canvas, which `checkVisibility` still calls visible.
const COLLAPSED_SIDEBAR_SELECTOR = '[data-slot="sidebar"][data-state="collapsed"]';

/**
 * Whether the element is drawn. `checkVisibility` is absent in older engines, where the layout answers instead: a box inside a
 * `display: none` or `hidden` ancestor has no client rects (a phone's rail button is hidden that way, and the first match for a
 * selector is often such a button).
 */
const isRendered = (element: HTMLElement): boolean => {
    if (typeof element.checkVisibility === "function") {
        return element.checkVisibility({ visibilityProperty: true });
    }

    return element.getClientRects().length > 0 && !element.closest("[hidden]") && getComputedStyle(element).visibility !== "hidden";
};

const findVisible = <T extends HTMLElement>(selector: string): T | undefined => {
    for (const element of document.querySelectorAll<T>(selector)) {
        if (isRendered(element) && !element.closest(COLLAPSED_SIDEBAR_SELECTOR)) {
            return element;
        }
    }

    return undefined;
};

export const hasThreadSearchTarget = (): boolean => findVisible(`${SEARCH_INPUT_SELECTOR}, ${SEARCH_OPENER_SELECTOR}`) !== undefined;

/** Focuses the search input and selects what it holds, or opens the search on a phone. False when the page has no thread search. */
export const focusThreadSearch = (): boolean => {
    const input = findVisible<HTMLInputElement>(SEARCH_INPUT_SELECTOR);

    if (!input) {
        const opener = findVisible<HTMLButtonElement>(SEARCH_OPENER_SELECTOR);

        opener?.click();

        return opener !== undefined;
    }

    input.focus();
    input.select();

    return true;
};

/**
 * Moves focus to a "New chat" button, a control that stays on the page while the thread list is there, so it is a place for
 * focus to land when the row that had it goes. A button, not the search field: a key typed after a delete must not land in a
 * text field. False when there is none on the page (a phone with the sheet shut).
 */
export const focusThreadListEntry = (): boolean => {
    const entry = findVisible<HTMLButtonElement>(THREAD_LIST_ENTRY_SELECTOR);

    if (!entry) {
        return false;
    }

    entry.focus();

    return true;
};
