import { isValidShortcut } from "@neore/backend/auth/shortcut";
import { eventToShortcut } from "@neore/ui/utils/keyboard-shortcuts";

import type { SendBehavior } from "@/features/chat/thread/composer-tiptap/send-behavior";
import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { editorChordIdentity as chordIdentity } from "./shortcut-identity";
import { SHORTCUT_ENTRIES, TAB_SHORTCUT_CHORDS } from "./shortcut-sheet";

/** Cmd/Ctrl+Enter, the chord that sends in every send mode (`send-behavior.ts`). The command is unbound by default; this chord is free for it only while Enter sends. */
const MOD_ENTER = "ctrl+enter";

/**
 * Chords another command answers to by default, the fixed ones (Ctrl+R prompt search, the list's keys, the split view's tabs) included.
 * The composer asks for this command's chord first, so one of these would be taken from its owner.
 */
const reservedChords = (): Set<string> =>
    new Set(
        [
            ...Object.entries(defaultKeyboardShortcuts)
                .filter(([key]) => key !== "sendAndNextThread")
                .map(([, chord]) => chord),
            ...SHORTCUT_ENTRIES.flatMap((entry) => ("fixed" in entry ? [entry.fixed] : [])),
            ...TAB_SHORTCUT_CHORDS,
        ]
            .filter((chord) => chord !== "")
            .map((chord) => chordIdentity(chord)),
    );

/**
 * Chords a browser takes for its own tabs, windows, printing, saving, finding and address bar before a page sees them (Cmd counts as Ctrl here, as everywhere in this file):
 * the key press switches or closes the tab, so a binding on one could be saved and listed but never ran.
 */
const BROWSER_RESERVED_CHORDS = new Set(
    [
        "ctrl+tab",
        "ctrl+shift+tab",
        "ctrl+w",
        "ctrl+pageup",
        "ctrl+pagedown",
        "ctrl+t",
        "ctrl+n",
        "ctrl+shift+n",
        "ctrl+shift+t",
        // Print, save, open, find and the address bar.
        "ctrl+p",
        "ctrl+shift+p",
        "ctrl+s",
        "ctrl+o",
        "ctrl+f",
        "ctrl+shift+f",
        "ctrl+g",
        "ctrl+l",
        // The macOS window and app keys (Cmd+W is above; Cmd is read as Ctrl here): quit, minimise, hide (in the editing chords below),
        // settings, cycle windows.
        "ctrl+q",
        "ctrl+shift+q",
        "ctrl+m",
        "ctrl+,",
        "ctrl+`",
        // The window manager's own: Windows takes these before any page sees them.
        "alt+tab",
        "alt+shift+tab",
        "alt+f4",
        "alt+space",
        "alt+escape",
        "alt+esc",
    ].map((chord) => chordIdentity(chord)),
);

/**
 * The desktop shell's dictation accelerator (Cmd/Ctrl+Shift+D, or Y on Windows on arm64), registered system-wide while dictation is on: the
 * shell starts dictation and the composer never sees the key. Both letters are reserved, since the binding is stored once for every device.
 */
const DICTATION_CHORDS = new Set(["ctrl+shift+d", "ctrl+shift+y"].map((chord) => chordIdentity(chord)));

/**
 * The macOS editing keys the editor's keymap binds (tiptap core and ProseMirror's `macBaseKeymap`): Control+D and Control+H delete forward
 * and back, Control+E moves to the end of the block, Alt+D deletes a word. Control+A (to the start) is another action's chord already.
 * Cmd and Ctrl are one key in this file's identity, so both spellings are refused. The composer takes its chord before the editor acts,
 * so binding one would send the draft instead of editing it.
 */
const MAC_EDITING_CHORDS = new Set(["ctrl+d", "ctrl+h", "ctrl+e", "alt+d"].map((chord) => chordIdentity(chord)));

/**
 * Whether the chord pastes, cuts or copies in the editor or the browser: Cmd/Ctrl with V, X or C (plain paste, Cmd/Ctrl+Shift+V, included),
 * Shift with V, X, C, Insert or Delete, and Cmd/Ctrl+Insert. The composer takes its chord before the editor acts on it, so binding one of
 * these would send the draft on a paste, cut or copy. `parts` are the modifiers of the chord and `key` its last part.
 */
const isClipboardChord = (parts: ReadonlyArray<string>, key: string): boolean => {
    const shift = parts.includes("shift");
    const ctrl = parts.includes("ctrl");

    if (["c", "insert", "v", "x"].includes(key)) {
        return shift || ctrl;
    }

    return key === "delete" && shift;
};

/** Whether the chord undoes or redoes in the editor: Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z and Ctrl+Y. */
const isUndoRedoChord = (parts: ReadonlyArray<string>, key: string): boolean => parts.includes("ctrl") && (key === "z" || key === "y");

/** Keys the editor edits or moves by with Ctrl, Alt or Cmd held (delete a word, move by word, line or document): never a send. */
const EDITING_KEYS = new Set(["arrowdown", "arrowleft", "arrowright", "arrowup", "backspace", "delete", "end", "home"]);

/**
 * Whether a chord may be bound to this command. The composer takes the chord before the editor inserts text, so it needs Cmd/Ctrl or
 * Alt (a bare letter, Space or Shift+letter would send the draft as it is typed), it must not be a paste, cut, copy, undo or redo chord or a word,
 * line or document editing chord (Ctrl+Backspace, Alt+Left, Cmd+Right ...), it must not hold Ctrl and Alt together (Windows reports AltGr
 * that way, so `isAltGraphPress` would never let the chord run; Cmd counts as Ctrl), and it must not be a chord the browser takes for its tabs (Ctrl+Tab, Ctrl+W, Ctrl+PageUp ...), and it must not be one another command uses by default.
 */
export const isAllowedSendAndNextChord = (value: string): boolean => {
    if (!isValidShortcut(value)) {
        return false;
    }

    const parts = chordIdentity(value).split("+");
    const key = parts.pop() ?? "";

    return (
        (parts.includes("ctrl") || parts.includes("alt")) &&
        key !== "" &&
        key !== "space" &&
        !(parts.includes("ctrl") && parts.includes("alt")) &&
        !EDITING_KEYS.has(key) &&
        !isClipboardChord(parts, key) &&
        !isUndoRedoChord(parts, key) &&
        !BROWSER_RESERVED_CHORDS.has(chordIdentity(value)) &&
        !DICTATION_CHORDS.has(chordIdentity(value)) &&
        !MAC_EDITING_CHORDS.has(chordIdentity(value)) &&
        !reservedChords().has(chordIdentity(value))
    );
};

/** Whether the binding is Cmd/Ctrl+Enter, the chord that sends from any send mode. */
export const isCommandOrCtrlEnter = (binding: string | undefined): boolean => binding !== undefined && chordIdentity(binding) === MOD_ENTER;

/**
 * The chord `composer.sendAndNextThread` answers to, or undefined while it is unbound (it is by default). Cmd/Ctrl+Enter, if the person records it,
 * is only free while Enter sends: when Cmd/Ctrl+Enter is itself the send chord (the Ctrl/Cmd+Enter mode), or the way to send from
 * a mode that sends elsewhere, the command leaves it alone and stays unbound until the person records another chord. It is also unbound
 * while another action's shortcut (`shortcuts`, the saved map by default) is on the same chord.
 */
export const activeSendAndNextChord = (
    binding: string | undefined,
    sendBehavior: SendBehavior,
    shortcuts: Readonly<Record<string, string | undefined>> = useUIStateStore.getState().keyboardShortcuts,
): string | undefined => {
    if (!binding?.trim() || !isAllowedSendAndNextChord(binding)) {
        return undefined;
    }

    if (sendBehavior !== "enter" && isCommandOrCtrlEnter(binding)) {
        return undefined;
    }

    // Another action the person has since put on this chord owns it: the command stays unbound rather than also firing there.
    const identity = chordIdentity(binding);
    const ownedByAnother = Object.entries(shortcuts).some(
        ([key, chord]) => key !== "sendAndNextThread" && Boolean(chord) && chordIdentity(chord ?? "") === identity,
    );

    return ownedByAnother ? undefined : binding;
};

const WINDOWS_PLATFORM = /Win/i;

/**
 * Whether AltGr is held: the key press types a character on a layout that has one there, so it is no chord. Windows reports AltGr
 * as Ctrl and Alt together, and `getModifierState("AltGraph")` is not set by every browser.
 * The editor's key handler is also called by ProseMirror with a plain `Event` (a Backspace it read back from the DOM): that has no
 * `getModifierState`, and a handler that throws makes ProseMirror drop the edit and paint the old text back.
 */
const isAltGraphPress = (event: KeyboardEvent): boolean =>
    event.getModifierState?.("AltGraph") === true || (event.ctrlKey && event.altKey && WINDOWS_PLATFORM.test(navigator.platform));

/**
 * The physical keys that paste, cut, copy, undo, redo and select all with Cmd/Ctrl held. The editor reads them by position (`code`), so on a
 * layout where that position types another letter (Dvorak: KeyV types K) a chord recorded for that letter is still the editor's paste, not
 * the command's.
 */
const EDITING_CODES = new Set(["KeyA", "KeyC", "KeyV", "KeyX", "KeyY", "KeyZ"]);

export const isPhysicalEditingKey = (event: KeyboardEvent): boolean => (event.ctrlKey || event.metaKey) && EDITING_CODES.has(event.code);

/**
 * Whether the settings recorder may take this key press for the command: the rule `isSendAndNextChord` applies to a press, so a chord that is
 * recorded is a chord that fires. A press the matcher refuses on its own terms (AltGr, or a physical paste or undo position) is not recordable.
 */
export const isRecordableSendAndNextPress = (event: KeyboardEvent): boolean =>
    isAllowedSendAndNextChord(eventToShortcut(event)) && !isAltGraphPress(event) && !isPhysicalEditingKey(event);

/** Whether this key press is the command's chord, for the send setting as it is now. */
export const isSendAndNextChord = (event: KeyboardEvent, binding: string | undefined, sendBehavior: SendBehavior): boolean => {
    // The key is compared first, so a keystroke that is not the binding never builds the reserved-chord set `activeSendAndNextChord` checks.
    if (!binding?.trim() || isAltGraphPress(event) || isPhysicalEditingKey(event) || chordIdentity(eventToShortcut(event)) !== chordIdentity(binding)) {
        return false;
    }

    return activeSendAndNextChord(binding, sendBehavior) !== undefined;
};

/** The physical key a press came from: `code` is the same on every layout and modifier state, `key` is the fallback. */
const triggerKeyOf = (event: KeyboardEvent): string => event.code || event.key;

/**
 * The key whose press ran the command and is still down, and what ends the watch for its release. It is module state, not a composer's:
 * the first press moves to another thread, whose composer is a new mount that never saw it, and the held key goes on repeating into that one.
 */
const heldTrigger: { key: string | undefined; unwatch: () => void } = { key: undefined, unwatch: () => {} };

/** Forgets the held key. Called when it is released, when the window loses focus, or when it is pressed afresh. */
export const releaseSendAndNextKey = (): void => {
    heldTrigger.key = undefined;
    heldTrigger.unwatch();
    heldTrigger.unwatch = () => {};
};

/** Remembers the key of the press that ran the command, until that key is released or the window loses focus. */
export const holdSendAndNextKey = (event: KeyboardEvent): void => {
    releaseSendAndNextKey();

    const key = triggerKeyOf(event);
    const onKeyUp = (up: KeyboardEvent): void => {
        if (triggerKeyOf(up) === key) {
            releaseSendAndNextKey();
        }
    };

    heldTrigger.key = key;
    globalThis.addEventListener("keyup", onKeyUp, { capture: true });
    globalThis.addEventListener("blur", releaseSendAndNextKey);
    heldTrigger.unwatch = () => {
        globalThis.removeEventListener("keyup", onKeyUp, { capture: true });
        globalThis.removeEventListener("blur", releaseSendAndNextKey);
    };
};

/**
 * Whether the press is the held trigger key repeating, whatever modifiers are down now: releasing Ctrl or Cmd before Enter leaves a
 * plain Enter that would send the draft the next thread restored. A fresh press of that key is not a repeat: it ends the hold.
 */
export const isHeldSendAndNextKeyRepeat = (event: KeyboardEvent): boolean => {
    if (heldTrigger.key === undefined || triggerKeyOf(event) !== heldTrigger.key) {
        return false;
    }

    if (event.repeat) {
        return true;
    }

    releaseSendAndNextKey();

    return false;
};

/**
 * Whether the key press belongs to the editor, not to a suggestion list: the key that ran the command is still down and repeating (so a
 * list never picks on it, whatever modifiers are held now and whether or not this editor offers the command), or the editor offers the
 * command (`offered`) and the press is the chord it answers to now. Any other key press stays the list's own.
 */
export const isSendAndNextKeyPress = (event: KeyboardEvent, offered: boolean | undefined): boolean => {
    if (isHeldSendAndNextKeyRepeat(event)) {
        return true;
    }

    // A popup's own search field is not the editor: the chord cannot reach the editor's send handler from there, so the list keeps its key.
    if (!offered || !(event.target instanceof Element && event.target.closest(".ProseMirror"))) {
        return false;
    }

    const { keyboardShortcuts, preferences } = useUIStateStore.getState();

    return isSendAndNextChord(event, keyboardShortcuts.sendAndNextThread, preferences.sendBehavior);
};

/** How many send-and-next handoffs are opening a thread: while any is, the composer that mounts there must not take focus on its own. */
const autofocus = { holds: 0 };

/**
 * Makes a handoff's guarded focus request the only owner of focus: a composer mounting while a hold is out does not autofocus, so a person
 * who tabbed to another control while the route changed is not pulled back into the next thread's draft. Returns that handoff's release,
 * which counts once however often it is called: with the split view, handoffs overlap, and autofocus comes back only when none is left.
 */
export const holdComposerAutofocusOff = (): (() => void) => {
    let released = false;

    autofocus.holds += 1;

    return () => {
        if (released) {
            return;
        }

        released = true;
        autofocus.holds = Math.max(0, autofocus.holds - 1);
    };
};

/** Drops every hold (`true` takes one that is never released). For tests that need a known state. */
export const setComposerAutofocusSuppressed = (suppressed: boolean): void => {
    autofocus.holds = suppressed ? 1 : 0;
};

/** Whether a composer that mounts now must leave focus alone (see `holdComposerAutofocusOff`). */
export const isComposerAutofocusSuppressed = (): boolean => autofocus.holds > 0;
