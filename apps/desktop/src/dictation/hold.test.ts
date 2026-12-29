import { describe, expect, it } from "vitest";

import { createShortcutKeys, DICTATION_LETTER, FIRST_REPEAT_MS, isCancel, isChordPressedAgain, isChordRelease, NEXT_REPEAT_MS, SECOND_TAP_MS, shortestRepeatDelay, TAP_MS } from "./hold.js";

const CHORD_KEY = DICTATION_LETTER.toLowerCase();

describe("hold detection", () => {
    it.each([CHORD_KEY, DICTATION_LETTER, "Shift", "Meta", "Control"])("ends on the key-up of %s", (key) => {
        expect(isChordRelease({ key, type: "keyUp" })).toBe(true);
    });

    it("does not end on a key-down, on the repeat of a held key, or on another key", () => {
        expect(isChordRelease({ key: CHORD_KEY, type: "keyDown" })).toBe(false);
        expect(isChordRelease({ key: "a", type: "keyUp" })).toBe(false);
        expect(isChordRelease({ key: "Escape", type: "keyUp" })).toBe(false);
    });

    it("knows a key of the chord that goes down anew from one that is held", () => {
        expect(isChordPressedAgain({ isAutoRepeat: false, key: "Control", type: "keyDown" })).toBe(true);
        expect(isChordPressedAgain({ isAutoRepeat: true, key: "Control", type: "keyDown" })).toBe(false);
        expect(isChordPressedAgain({ isAutoRepeat: false, key: "Control", type: "keyUp" })).toBe(false);
        expect(isChordPressedAgain({ isAutoRepeat: false, key: "a", type: "keyDown" })).toBe(false);
    });

    it("cancels on Escape", () => {
        expect(isCancel({ key: "Escape", type: "keyDown" })).toBe(true);
        expect(isCancel({ key: "Escape", type: "keyUp" })).toBe(false);
        expect(isCancel({ key: CHORD_KEY, type: "keyDown" })).toBe(false);
    });
});

describe("what a press of the shortcut is", () => {
    const MAC = shortestRepeatDelay("darwin");
    const WINDOWS = shortestRepeatDelay("win32");
    const LINUX = shortestRepeatDelay("linux");
    const AT_ONCE = TAP_MS + SECOND_TAP_MS;
    /** The keys were seen up. */
    const UP = "up";

    // Each number is the wait in milliseconds before the next press; the first press of all is always a new one.
    it.each([
        ["macOS fires once: the next press at once is the person's", MAC, [AT_ONCE], ["again"]],
        ["macOS: a later press", MAC, [AT_ONCE + 1], ["new"]],
        ["Windows: sooner than any repeat", WINDOWS, [WINDOWS - 1], ["again"]],
        ["Windows: from then on it may be a repeat", WINDOWS, [WINDOWS], ["repeat"]],
        ["Windows: a repeat that follows another is not a quick press", WINDOWS, [250, 33, 33], ["repeat", "repeat", "repeat"]],
        ["Linux: no wait is too short for a repeat", LINUX, [1], ["repeat"]],
        ["a release that was seen, however short the wait", LINUX, [UP, 1], ["again"]],
        ["a release that was seen, and a later press", LINUX, [UP, AT_ONCE + 1], ["new"]],
        ["a release counts for one press only", LINUX, [UP, 100, 500], ["again", "repeat"]],
        ["the longest wait for the first repeat", LINUX, [FIRST_REPEAT_MS], ["repeat"]],
        ["longer than any wait for the first repeat", LINUX, [FIRST_REPEAT_MS + 1], ["new"]],
        ["the longest pause between repeats", LINUX, [500, NEXT_REPEAT_MS], ["repeat", "repeat"]],
        ["longer than any pause between repeats: the keys had come up unseen", LINUX, [500, 33, NEXT_REPEAT_MS + 1], ["repeat", "repeat", "new"]],
    ] as const)("%s", (_name, repeatDelayMs, steps, expected) => {
        const keys = createShortcutKeys(repeatDelayMs);
        const presses: string[] = [];
        let now = 1_000_000;

        expect(keys.press(now)).toBe("new");

        for (const step of steps) {
            if (step === UP) {
                keys.wereUp();
            } else {
                now += step;
                presses.push(keys.press(now));
            }
        }

        expect(presses).toStrictEqual(expected);
    });

    it("measures a hold from the person's press, not from a repeat", () => {
        const keys = createShortcutKeys(LINUX);

        keys.press(1000);
        keys.press(1500);
        keys.press(1533);

        expect(keys.heldFor(1600)).toBe(600);
    });
});
