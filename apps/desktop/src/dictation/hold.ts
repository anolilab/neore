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

const MODIFIERS = new Set(["alt", "altgraph", "capslock", "control", "fn", "meta", "shift"]);

/** The person types: not a modifier alone, and not a key held since before, both of which can be left over from the shortcut. */
export const isTyping = (input: InputLike): boolean => input.type === "keyDown" && input.isAutoRepeat !== true && !MODIFIERS.has(input.key.toLowerCase());

/** Keys that come up sooner than this may be the first of two taps. */
export const TAP_MS = 500;
/** How long the recording goes on after such a tap, waiting for the second one: all the keys have to be pressed again. */
export const SECOND_TAP_MS = 600;
/** The longest wait before a held shortcut fires again: about a second on Windows. Without a measured pause between repeats, and at most, this is what counts. */
export const FIRST_REPEAT_MS = 1100;
/** A press this long after a quick repeat is the person's. Slower repeats get twice the pause that was measured between them. */
export const NEXT_REPEAT_MS = 600;
/** Nobody presses the whole chord twice within this: two presses closer together had queued up while the process stood still. */
const FASTEST_TAPS_MS = 50;
/** The pause after a press is counted in steps of this length, and a step counts for no more than twice of it, however long the process stood still. */
const STEP_MS = 100;

/**
 * What a press of the shortcut is: `repeat`, the keyboard may be repeating keys that are still down; `again`, the person let go and pressed again
 * at once; `new`, any other press.
 */
export type Press = "again" | "new" | "repeat";

export interface ShortcutKeys {
    /** How long ago the person pressed the keys, as far as can be told. */
    heldFor: () => number;
    press: () => Press;
    /** The keys were up at some time since the last press. */
    wereUp: () => void;
}

/**
 * Tells the person's presses from the keyboard's. The system reports presses only, and a held shortcut fires again and again on Windows and Linux.
 * Without a release that was seen, a press is a repeat for as long as repeats can follow each other. So a key held past the end of a dictation starts
 * no new one, and a real press works again after a short pause.
 */
export const createShortcutKeys = ({ now, repeatDelayMs }: { now: () => number; repeatDelayMs: number }): ShortcutKeys => {
    let pressedAt = -Infinity;
    /** The time since the last press in which this process ran. */
    let pause = Infinity;
    let countedAt = 0;
    let counter: ReturnType<typeof setInterval> | undefined;
    /** The longest pause after which the next press may still be a repeat. */
    let longestPause = FIRST_REPEAT_MS;
    let isRepeating = false;
    let isReleased = false;

    const count = (): void => {
        const time = now();

        pause += Math.min(time - countedAt, 2 * STEP_MS);
        countedAt = time;
    };

    const startPause = (): void => {
        pause = 0;
        countedAt = now();
        clearInterval(counter);
        counter = setInterval(() => {
            count();

            // Long enough for any answer: no timer runs while nobody uses the shortcut.
            if (pause > FIRST_REPEAT_MS) {
                clearInterval(counter);
                pause = Infinity;
            }
        }, STEP_MS);
    };

    /** The keyboard could not have fired again yet. */
    const isTooSoonForRepeat = (): boolean => {
        const sincePress = now() - pressedAt;

        return repeatDelayMs === Infinity || (sincePress >= FASTEST_TAPS_MS && sincePress < repeatDelayMs);
    };

    return {
        heldFor: () => now() - pressedAt,
        press: () => {
            count();

            const lastPause = pause;
            const wereUp = isReleased || isTooSoonForRepeat();

            startPause();
            isReleased = false;

            if (!wereUp && lastPause <= longestPause) {
                // The first repeat comes after the keyboard's delay; only the second one shows how fast it repeats.
                longestPause = isRepeating ? Math.min(Math.max(NEXT_REPEAT_MS, 2 * lastPause), FIRST_REPEAT_MS) : FIRST_REPEAT_MS;
                isRepeating = true;

                return "repeat";
            }

            pressedAt = now();
            longestPause = FIRST_REPEAT_MS;
            isRepeating = false;

            return wereUp && lastPause <= TAP_MS + SECOND_TAP_MS ? "again" : "new";
        },
        wereUp: () => {
            isReleased = true;
        },
    };
};
