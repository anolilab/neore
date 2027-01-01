import { isUserTypingInInput } from "@/features/keyboard/lib/text-entry";
import isImeKey from "@/lib/is-ime-key";

/** Where a letter belongs to a field, a menu, a dialog, or to a diff (where N is "next file"). */
export const KEEPS_KEYS =
    'input, textarea, select, dialog, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="menu"], [role="dialog"], [role="alertdialog"], [role="radiogroup"], [data-review-file], [data-copy-rows]';

/**
 * The letter of a key press that nobody else wants: bare (no modifier, not held down, not part of an input method), not typed into anything
 * and not inside a menu, a dialog or a diff (where the review keys keep their meaning). Lower case; `null` for any other press.
 */
export const bareLetter = (event: KeyboardEvent): string | null => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || event.defaultPrevented || isImeKey(event)) {
        return null;
    }

    const target = event.target instanceof Element ? event.target : null;

    return isUserTypingInInput(event) || target?.closest(KEEPS_KEYS) !== null ? null : event.key.toLowerCase();
};

/** Whether a key press asks for the next pull request of the queue: a bare N, not typed into anything and not inside a diff. */
export const isNextKey = (event: KeyboardEvent): boolean => bareLetter(event) === "n";

/**
 * Moves focus to the element with this id as soon as it is on the page (a pull request's title is drawn when its read has come back).
 * `done` runs once it took focus. Returns what stops the wait.
 */
export const focusWhenPresent = (id: string, done: () => void): (() => void) => {
    const take = (): boolean => {
        const element = document.querySelector<HTMLElement>(`#${CSS.escape(id)}`);

        if (element === null) {
            return false;
        }

        element.focus({ preventScroll: true });
        done();

        return true;
    };

    if (take()) {
        return () => undefined;
    }

    const observer = new MutationObserver(() => {
        if (take()) {
            observer.disconnect();
        }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    const giveUp = setTimeout(() => observer.disconnect(), 15_000);

    return () => {
        clearTimeout(giveUp);
        observer.disconnect();
    };
};
