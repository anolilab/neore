import type { RouterHistory } from "@tanstack/react-router";

import { focusIsLost } from "@/lib/focus-loss";

const FIELD = "input, textarea, select, [contenteditable='true']";
const POPUP = "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']";
const MODIFIERS: ReadonlySet<string> = new Set(["Alt", "AltGraph", "CapsLock", "Control", "Meta", "Shift"]);

const person = {
    /** Their last key or press was work in a field: typing, or a click into it. */
    isInField: false,
    /** They opened the page or the chat on show, and have pressed nothing since. */
    isUntouched: false,
};

const isIn = (target: EventTarget | null, selector: string): boolean => target instanceof Element && target.closest(selector) !== null;

const onKeyDown = (event: KeyboardEvent): void => {
    // The repeats of a held key belong to the press that may have opened the page.
    if (event.repeat || MODIFIERS.has(event.key)) {
        return;
    }

    person.isUntouched = false;
    person.isInField = event.key !== "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && isIn(event.target, FIELD);
};

const onPointerDown = (event: PointerEvent): void => {
    person.isUntouched = false;
    person.isInField = isIn(event.target, FIELD);
};

/**
 * Follows what the person does, for `mayComposerTakeFocus`. A page or chat they open starts afresh. One that opens by itself does not:
 * a redirect replaces the entry (the last chat that `/chat` resumes), and a push that comes while they work in a field is the late end
 * of something they asked for before.
 */
export const watchComposerAutofocus = (history: RouterHistory): (() => void) => {
    let path = history.location.pathname;

    const unsubscribe = history.subscribe(({ action, location }) => {
        if (location.pathname === path) {
            return;
        }

        path = location.pathname;

        if (action.type !== "REPLACE") {
            person.isUntouched = action.type !== "PUSH" || !person.isInField;
        }
    });

    document.addEventListener("keydown", onKeyDown, { capture: true });
    document.addEventListener("pointerdown", onPointerDown, { capture: true });

    return () => {
        unsubscribe();
        document.removeEventListener("keydown", onKeyDown, { capture: true });
        document.removeEventListener("pointerdown", onPointerDown, { capture: true });
        person.isInField = false;
        person.isUntouched = false;
    };
};

/**
 * What the person just did opens another chat although it replaces the entry, as closing a tab or deleting the chat on show does: the
 * focus is then where the app put it, not where they did.
 */
export const noteChatOpened = (): void => {
    person.isUntouched = true;
};

/**
 * Whether a message box that has just loaded may take the focus: when nothing holds it, or when it is where opening the page left it. It
 * loads after the page, so by then the person can be typing in the search, or be in a menu.
 */
export const mayComposerTakeFocus = (): boolean => {
    if (focusIsLost()) {
        return true;
    }

    const popup = document.activeElement?.closest(POPUP);

    // A dialog or menu that is closing gives the focus back by itself.
    return person.isUntouched && (!popup || popup.matches("[data-closed], [data-ending-style]"));
};
