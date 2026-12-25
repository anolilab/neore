const DIGIT = /^Digit([1-9])$/;

/**
 * Keys for the tabs of the focused pane. A browser keeps Ctrl+Tab, Ctrl+W, Ctrl+1 to 9 and (on Windows and Linux) Alt+1 to 9 for its
 * own tabs, and a page never sees them, so the chords here are Ctrl+Alt+PageDown and PageUp (next and previous), Ctrl+Alt+W and
 * Ctrl+Alt+1 to 9 with the literal Control key (not Command on a Mac). The arrows are not used: GNOME takes Ctrl+Alt+Left and Right
 * to switch workspace.
 *
 * Every chord is matched on `code`, so it is the same key on any layout. The one thing to rule out is AltGr: on Windows it is Ctrl and
 * Alt together, and Ctrl+Alt+7 on a German layout types `{`. PageUp and PageDown type nothing, so AltGr never blocks them. W and the
 * digits are refused only when the system says AltGr is held (`AltGraph`) and `key` is not what the key types on its own on this
 * layout (read from `navigator.keyboard.getLayoutMap()` where it exists, else the US key); with no AltGr, as on Linux with an AZERTY
 * layout where Ctrl+Alt+1 gives `key` "&", `key` is not asked.
 */
export type TabShortcut = { delta: -1 | 1; type: "step" } | { number: number; type: "jump" } | { type: "close" };

type ShortcutEvent = Pick<KeyboardEvent, "altKey" | "code" | "ctrlKey" | "getModifierState" | "key" | "metaKey" | "repeat" | "shiftKey">;

/** What each key types on its own on this keyboard, by `code`; read once. Undefined until read, and where the browser has no layout map. */
const layoutState: { isRead: boolean; map?: ReadonlyMap<string, string> } = { isRead: false };

/** Reads the keyboard layout once, so AltGr typing can be told from a chord on this layout. Safe to call again. */
export const primeKeyboardLayout = (): void => {
    if (layoutState.isRead) {
        return;
    }

    layoutState.isRead = true;

    const keyboard = (globalThis.navigator as { keyboard?: { getLayoutMap?: () => Promise<ReadonlyMap<string, string>> } } | undefined)?.keyboard;

    keyboard
        ?.getLayoutMap?.()
        .then((map) => {
            layoutState.map = map;

            return map;
        })
        .catch(() => undefined);
};

/** The character the key types unmodified: the layout's, or the US one (`KeyW` is w, `Digit7` is 7) where the layout is unknown. */
const typedUnmodified = (code: string, expected: string, layout: ReadonlyMap<string, string> | undefined): string => layout?.get(code) ?? expected;

export const tabShortcutFor = (
    event: ShortcutEvent,
    isMac = false,
    layout: ReadonlyMap<string, string> | undefined = layoutState.map,
): TabShortcut | undefined => {
    if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) {
        return undefined;
    }

    if (event.code === "PageDown" || event.code === "PageUp") {
        return { delta: event.code === "PageDown" ? 1 : -1, type: "step" };
    }

    const isAltGr = event.getModifierState("AltGraph");
    // On a Mac Option rewrites `key`, and there is no AltGr: the code alone decides. Elsewhere `key` matters only under AltGr.
    const isChord = (expected: string): boolean => isMac || !isAltGr || event.key.toLowerCase() === typedUnmodified(event.code, expected, layout).toLowerCase();

    // A held key repeats its keydown: a repeat is never a second close.
    if (event.code === "KeyW" && isChord("w")) {
        return event.repeat ? undefined : { type: "close" };
    }

    const digit = DIGIT.exec(event.code);

    return digit !== null && isChord(digit[1] as string) ? { number: Number(digit[1]), type: "jump" } : undefined;
};

/** A modal layer that takes the keyboard: the settings, the command palette, a confirmation. */
// A popup that is closed but kept mounted (Base UI keeps it in the page, `data-closed`) takes nothing: only an open one does, a menu too.
const MODAL_LAYER = '[role="dialog"]:not([aria-modal="false"]):not([data-closed]), [role="alertdialog"]:not([data-closed]), [role="menu"]:not([data-closed])';

/**
 * A native `<dialog>` that is open as a modal. Checked on its own, not in `MODAL_LAYER`: a browser without `:modal` (Chrome before 105,
 * Firefox before 103, Safari before 15.6) rejects a whole selector list that names it, which would make every chord throw. Where it
 * cannot be asked, an open dialog counts as modal.
 */
const hasModalDialog = (root: ParentNode): boolean =>
    [...root.querySelectorAll("dialog[open]")].some((dialog) => {
        try {
            return dialog.matches(":modal");
        } catch {
            return true;
        }
    });

/** Whether a dialog or menu that takes the keyboard is open. */
export const isModalOpen = (root: ParentNode = document): boolean => root.querySelector(MODAL_LAYER) !== null || hasModalDialog(root);

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

/**
 * Whether the tab keys must stay out of the way of this keystroke: one that something else already handled, a held key, typing into
 * a field or an editor (Ctrl+Alt+1 to 6 is a heading in the canvas editor), and any keystroke while a modal is open (recording a
 * chord in the settings must not close a tab).
 */
export const isTabShortcutBlocked = (event: Pick<KeyboardEvent, "defaultPrevented" | "repeat" | "target">, root: ParentNode = document): boolean => {
    const target = event.target instanceof Element ? event.target : undefined;

    return event.defaultPrevented || event.repeat || target?.closest(EDITABLE) != null || isModalOpen(root);
};
