import { NEW_THREAD_ATTRIBUTE } from "@/features/chat/shared/focus-handoff";

/**
 * The thread list's search, as the Focus Search shortcut reaches it. The one search field lives in the window's top bar (a phone's
 * sidebar sheet carries its own while it is open), so it is there whether or not the sidebar is. With no field on the page (a
 * phone with the sheet shut) there is nothing to focus and the shortcut must leave the keystroke to the browser's find.
 */
export const SEARCH_INPUT_SELECTOR = "[data-search-input]";
/** The "New Thread" buttons (`NEW_THREAD_ATTRIBUTE`): the place focus lands when the thread row that had it goes. */
export const THREAD_LIST_ENTRY_SELECTOR = `[${NEW_THREAD_ATTRIBUTE}]`;

// A collapsed sidebar stays mounted and slides off-canvas, which `checkVisibility` still calls visible.
const COLLAPSED_SIDEBAR_SELECTOR = '[data-slot="sidebar"][data-state="collapsed"]';

const findVisible = <T extends HTMLElement>(selector: string): T | undefined => {
    for (const element of document.querySelectorAll<T>(selector)) {
        // `checkVisibility` is absent in older engines; assume visible there.
        if (element.checkVisibility?.({ visibilityProperty: true }) !== false && !element.closest(COLLAPSED_SIDEBAR_SELECTOR)) {
            return element;
        }
    }

    return undefined;
};

export const hasThreadSearchTarget = (): boolean => findVisible<HTMLInputElement>(SEARCH_INPUT_SELECTOR) !== undefined;

/** Focuses the search input and selects what it holds. False when the page has no thread search. */
export const focusThreadSearch = (): boolean => {
    const input = findVisible<HTMLInputElement>(SEARCH_INPUT_SELECTOR);

    if (!input) {
        return false;
    }

    input.focus();
    input.select();

    return true;
};

/**
 * Moves focus to a "New Thread" button, a control that stays on the page while the thread list is there, so it is a place for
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
