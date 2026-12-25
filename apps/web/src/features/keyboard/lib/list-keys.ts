import { eventToShortcut } from "@neore/ui/utils/keyboard-shortcuts";

import type { KeyboardShortcuts } from "@/features/layout/stores/ui-state-store";

import { editorChordIdentity } from "./shortcut-identity";
import { isTextEntryKeystroke } from "./text-entry";

/** An open menu or list with the focus inside it. */
const LIST = '[role="menu"], [role="menubar"], [role="listbox"]';

/** A field that can steer a list. A button with `aria-expanded` cannot: its arrows move nothing. */
const FIELD = 'input, textarea, [contenteditable], [role="combobox"]';

/**
 * Whether the arrow keys move a highlight where the key was pressed: inside an open menu or list, or in a field that steers one (a
 * combobox, the command palette, the composer while its suggestions are open).
 */
export const isListTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) {
        return false;
    }

    if (target.closest(LIST) !== null) {
        return true;
    }

    const field = target.closest<HTMLElement>(FIELD);

    return (
        field !== null &&
        (field.getAttribute("aria-expanded") === "true" || field.hasAttribute("aria-activedescendant") || Object.hasOwn(field.dataset, "steersList"))
    );
};

/** Ctrl+N and Ctrl+P with the literal Control key, as in Emacs, Vim and shells. */
const fixedArrow = (event: KeyboardEvent): "ArrowDown" | "ArrowUp" | undefined => {
    if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
        return undefined;
    }

    return ({ n: "ArrowDown", p: "ArrowUp" } as const)[event.key.toLowerCase()];
};

type ListKeys = Pick<KeyboardShortcuts, "listNext" | "listPrevious">;

/** The arrow key a press stands for in a list: Ctrl+N and Ctrl+P, and whatever the person recorded. */
export const listArrowOf = (event: KeyboardEvent, { listNext, listPrevious }: ListKeys): "ArrowDown" | "ArrowUp" | undefined => {
    if (event.isComposing || isTextEntryKeystroke(event)) {
        return undefined;
    }

    const pressed = editorChordIdentity(eventToShortcut(event));

    if (listNext && editorChordIdentity(listNext) === pressed) {
        return "ArrowDown";
    }

    if (listPrevious && editorChordIdentity(listPrevious) === pressed) {
        return "ArrowUp";
    }

    return fixedArrow(event);
};

/**
 * Sends the list the arrow key it already handles in place of the pressed one, so every menu and combobox takes these keys without
 * knowing them. Outside a list the press is left alone, so Ctrl+N still starts a new chat there.
 */
export const replayAsListArrow = (event: KeyboardEvent, keys: ListKeys): boolean => {
    if (event.defaultPrevented || !isListTarget(event.target)) {
        return false;
    }

    const key = listArrowOf(event, keys);

    if (key === undefined) {
        return false;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    event.target?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: key, composed: true, key, repeat: event.repeat }));

    return true;
};
