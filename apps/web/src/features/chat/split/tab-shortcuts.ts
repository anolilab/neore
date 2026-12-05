const DIGIT = /^Digit([1-9])$/;

/**
 * Keys for the tabs of the focused pane. A browser keeps Ctrl+Tab, Ctrl+W, Ctrl+1 to 9 and (on Windows and Linux) Alt+1 to 9 for its
 * own tabs, and a page never sees them, so the chords here are Ctrl+Alt+PageDown and PageUp (next and previous), Ctrl+Alt+W and
 * Ctrl+Alt+1 to 9 with the literal Control key (not Command on a Mac), which no browser takes. The arrows are not used: GNOME takes
 * Ctrl+Alt+Left and Right to switch workspace. They are matched on `code`, since Option changes `key` on a Mac.
 */
export type TabShortcut = { delta: -1 | 1; type: "step" } | { number: number; type: "jump" } | { type: "close" };

type ShortcutEvent = Pick<KeyboardEvent, "altKey" | "code" | "ctrlKey" | "getModifierState" | "key" | "metaKey" | "repeat" | "shiftKey">;

/** What `key` is when the chord is pressed on its own: on Windows, AltGr is Control and Alt together and types the layout's character. */
const typesItsOwnKey = (event: ShortcutEvent, expected: string): boolean => event.key.toLowerCase() === expected.toLowerCase();

export const tabShortcutFor = (event: ShortcutEvent, isMac = false): TabShortcut | undefined => {
    // AltGr reports Control and Alt together on Windows: it types characters (`{`, `[`, `]`) on many layouts and is never a chord.
    if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey || event.getModifierState("AltGraph")) {
        return undefined;
    }

    // On a Mac Option rewrites `key` (Option+W is a symbol), so there the code alone decides; elsewhere the key must be the chord's own,
    // which a layout that types something else on AltGr+7 does not give.
    const isKey = (expected: string): boolean => isMac || typesItsOwnKey(event, expected);

    if ((event.code === "PageDown" || event.code === "PageUp") && isKey(event.code)) {
        return { delta: event.code === "PageDown" ? 1 : -1, type: "step" };
    }

    // A held key repeats its keydown: a repeat is never a second close.
    if (event.code === "KeyW" && isKey("w")) {
        return event.repeat ? undefined : { type: "close" };
    }

    const digit = DIGIT.exec(event.code);

    return digit !== null && isKey(digit[1] as string) ? { number: Number(digit[1]), type: "jump" } : undefined;
};

/** A modal layer that takes the keyboard: the settings, the command palette, a confirmation. */
// A popup that is closed but kept mounted (Base UI keeps it in the page, `data-closed`) takes nothing: only an open one does, a menu too.
const MODAL_LAYER =
    '[role="dialog"]:not([aria-modal="false"]):not([data-closed]), [role="alertdialog"]:not([data-closed]), [role="menu"]:not([data-closed]), dialog[open]:modal';

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

/**
 * Whether the tab keys must stay out of the way of this keystroke: one that something else already handled, a held key, typing into
 * a field or an editor (Ctrl+Alt+1 to 6 is a heading in the canvas editor), and any keystroke while a modal is open (recording a
 * chord in the settings must not close a tab).
 */
export const isTabShortcutBlocked = (event: Pick<KeyboardEvent, "defaultPrevented" | "repeat" | "target">, root: ParentNode = document): boolean => {
    const target = event.target instanceof Element ? event.target : undefined;

    return event.defaultPrevented || event.repeat || target?.closest(EDITABLE) != null || root.querySelector(MODAL_LAYER) !== null;
};
