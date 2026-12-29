/**
 * The letter of the chord. Windows on arm64 uses Y: there Windows refused Ctrl+Shift+D (another process held it), so the
 * switch was on and the helper present, yet nothing was registered. x64 Windows keeps D.
 */
export const DICTATION_LETTER = process.platform === "win32" && process.arch === "arm64" ? "Y" : "D";

/** The shortcut that starts a dictation, registered only while the switch in settings is on. It is held down while speaking, or tapped twice to speak without holding. */
// eslint-disable-next-line no-secrets/no-secrets -- a keyboard accelerator, not a credential
export const DICTATION_SHORTCUT = `CommandOrControl+Shift+${DICTATION_LETTER}`;

/** The same shortcut as the settings page words it for a person. */
export const DICTATION_SHORTCUT_LABEL = process.platform === "darwin" ? `⌘ Shift ${DICTATION_LETTER}` : `Ctrl Shift ${DICTATION_LETTER}`;

/** The keys of the chord, as `KeyboardEvent.key` values lower-cased. Letting go of any of them is the release. */
const CHORD_KEYS = new Set(["control", DICTATION_LETTER.toLowerCase(), "meta", "shift"]);

export interface InputLike {
    isAutoRepeat?: boolean;
    key: string;
    type: string;
}

/** Called for every key the focused dictation window sees (`before-input-event`). */
export const isChordRelease = (input: InputLike): boolean => input.type === "keyUp" && CHORD_KEYS.has(input.key.toLowerCase());

/**
 * A key of the chord goes down anew, so it was up since the shortcut fired. It shows a release that came before the window had the focus:
 * the system keeps the shortcut's letter from the window, but not Ctrl and Shift.
 */
export const isChordPressedAgain = (input: InputLike): boolean => input.type === "keyDown" && input.isAutoRepeat !== true && CHORD_KEYS.has(input.key.toLowerCase());

export const isCancel = (input: InputLike): boolean => input.type === "keyDown" && input.key === "Escape";
