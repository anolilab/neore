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

/**
 * How soon after a press the system can fire a shortcut that is still held again, in milliseconds: a second press before that shows that the
 * keys were up in between. A macOS hot key fires once however long it is held. The shortest repeat delay Windows has is "approximately 250 ms"
 * and varies with the hardware (`SPI_GETKEYBOARDDELAY`), so a fifth is taken off. On Linux the delay can be set to anything.
 */
export const shortestRepeatDelay = (platform: NodeJS.Platform): number => {
    if (platform === "darwin") {
        return Infinity;
    }

    return platform === "win32" ? 200 : 0;
};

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

/** Keys that come up sooner than this may be the first of two taps. */
export const TAP_MS = 500;
/** How long the recording goes on after such a tap, waiting for the second one: all the keys have to be pressed again. */
export const SECOND_TAP_MS = 600;
/** The longest wait before a held shortcut fires again for the first time: about a second on Windows. */
export const FIRST_REPEAT_MS = 1100;
/** The longest pause between two repeats after that: 400 ms at the slowest setting of Windows. */
export const NEXT_REPEAT_MS = 600;

/**
 * What a press of the shortcut is: `repeat`, the keyboard may be repeating keys that are still down; `again`, the person let go and pressed again
 * at once; `new`, any other press.
 */
export type Press = "again" | "new" | "repeat";

export interface ShortcutKeys {
    /** How long ago the person pressed the keys, as far as can be told. */
    heldFor: (now: number) => number;
    press: (now: number) => Press;
    /** The keys were up at some time since the last press. */
    wereUp: () => void;
}

/**
 * Tells the person's presses from the keyboard's. The system reports presses only, and a held shortcut fires again and again on Windows and Linux.
 * Without a release that was seen, a press is a repeat for as long as repeats can follow each other: so a key held past the end of a dictation
 * starts no new one, while a real press works again after a pause of `NEXT_REPEAT_MS`, or `FIRST_REPEAT_MS` when nothing has repeated yet.
 */
export const createShortcutKeys = (repeatDelayMs: number): ShortcutKeys => {
    let pressedAt = -Infinity;
    let lastFiredAt = -Infinity;
    let isRepeating = false;
    let isReleased = false;

    return {
        heldFor: (now) => now - pressedAt,
        press: (now) => {
            const pause = now - lastFiredAt;
            const wereUp = isReleased || now - pressedAt < repeatDelayMs;

            lastFiredAt = now;
            isReleased = false;

            if (!wereUp && pause <= (isRepeating ? NEXT_REPEAT_MS : FIRST_REPEAT_MS)) {
                isRepeating = true;

                return "repeat";
            }

            pressedAt = now;
            isRepeating = false;

            return wereUp && pause <= TAP_MS + SECOND_TAP_MS ? "again" : "new";
        },
        wereUp: () => {
            isReleased = true;
        },
    };
};
