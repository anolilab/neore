import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createShortcutKeys, DICTATION_LETTER, FIRST_REPEAT_MS, isCancel, isChordPressedAgain, isChordRelease, isTyping, NEXT_REPEAT_MS, SECOND_TAP_MS, shortestRepeatDelay, TAP_MS } from "./hold.js";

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

    it("takes a key for typing unless the shortcut can have left it down", () => {
        expect(isTyping({ isAutoRepeat: false, key: "a", type: "keyDown" })).toBe(true);
        expect(isTyping({ isAutoRepeat: false, key: "Enter", type: "keyDown" })).toBe(true);
        expect(isTyping({ isAutoRepeat: true, key: CHORD_KEY, type: "keyDown" })).toBe(false);
        expect(isTyping({ isAutoRepeat: false, key: "Shift", type: "keyDown" })).toBe(false);
        expect(isTyping({ isAutoRepeat: false, key: "a", type: "keyUp" })).toBe(false);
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
    /** This process stands still for five seconds: its timers fire once after it, before or after the presses that waited. */
    const STALL = "stall";
    const STALL_AND_TIMERS = "stall, timers first";

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    // Each number is the wait in milliseconds before the next press; the first press of all is always a new one.
    it.each([
        ["macOS fires once: the next press at once is the person's", MAC, [AT_ONCE], ["again"]],
        ["macOS: a later press", MAC, [AT_ONCE + 1], ["new"]],
        ["Windows: sooner than any repeat", WINDOWS, [WINDOWS - 1], ["again"]],
        ["Windows: from then on it may be a repeat", WINDOWS, [WINDOWS], ["repeat"]],
        ["Windows: a repeat that follows another is not a quick press", WINDOWS, [250, 33, 33], ["repeat", "repeat", "repeat"]],
        ["Windows: a press and its repeats that waited for a stalled process", WINDOWS, [1, 1], ["repeat", "repeat"]],
        ["Linux: no wait is too short for a repeat", LINUX, [1], ["repeat"]],
        ["a release that was seen, however short the wait", LINUX, [UP, 1], ["again"]],
        ["a release that was seen, and a later press", LINUX, [UP, AT_ONCE + 1], ["new"]],
        ["a release counts for one press only", LINUX, [UP, 100, 500], ["again", "repeat"]],
        ["the longest wait for the first repeat", LINUX, [FIRST_REPEAT_MS], ["repeat"]],
        ["longer than any wait for the first repeat", LINUX, [FIRST_REPEAT_MS + 1], ["new"]],
        ["one repeat does not show yet how fast they come", LINUX, [300, FIRST_REPEAT_MS], ["repeat", "repeat"]],
        ["quick repeats, then a pause as long as any of theirs may be", LINUX, [500, 33, NEXT_REPEAT_MS], ["repeat", "repeat", "repeat"]],
        ["quick repeats, then a longer pause: the keys had come up unseen", LINUX, [500, 33, NEXT_REPEAT_MS + 1], ["repeat", "repeat", "new"]],
        ["the slowest rate of Windows, on its shortest delay", WINDOWS, [250, 400, 400, 400], ["repeat", "repeat", "repeat", "repeat"]],
        ["repeats every 0.7 seconds, one of them late", LINUX, [500, 700, 1000, 700], ["repeat", "repeat", "repeat", "repeat"]],
        ["repeats once a second, as Filter Keys can", WINDOWS, [1000, 1000, 1000, 1000], ["repeat", "repeat", "repeat", "repeat"]],
        ["slow repeats, then a pause longer than any", LINUX, [500, 700, FIRST_REPEAT_MS + 1], ["repeat", "repeat", "new"]],
        ["keys held through a stall before the first repeat", LINUX, [STALL, 1], ["repeat"]],
        ["keys held through a stall between quick repeats", LINUX, [500, 33, STALL, 1, 33], ["repeat", "repeat", "repeat", "repeat"]],
        ["the same when the timers come first", LINUX, [500, 33, STALL_AND_TIMERS, 1, 33], ["repeat", "repeat", "repeat", "repeat"]],
        ["a real press some time after a stall", LINUX, [500, 33, STALL, 1, FIRST_REPEAT_MS + 1], ["repeat", "repeat", "repeat", "new"]],
    ] as const)("%s", (_name, repeatDelayMs, steps, expected) => {
        const keys = createShortcutKeys({ now: () => Date.now(), repeatDelayMs });
        const presses: string[] = [];

        expect(keys.press()).toBe("new");

        for (const step of steps) {
            if (step === UP) {
                keys.wereUp();
            } else if (typeof step === "number") {
                vi.advanceTimersByTime(step);
                presses.push(keys.press());
            } else {
                vi.setSystemTime(Date.now() + 5000);

                if (step === STALL_AND_TIMERS) {
                    vi.advanceTimersToNextTimer();
                }
            }
        }

        expect(presses).toStrictEqual(expected);
    });

    it("measures a hold from the person's press, not from a repeat", () => {
        const keys = createShortcutKeys({ now: () => Date.now(), repeatDelayMs: LINUX });

        keys.press();
        vi.advanceTimersByTime(500);
        keys.press();
        vi.advanceTimersByTime(100);

        expect(keys.heldFor()).toBe(600);
    });

    it("runs no timer once a pause is long enough for every answer", () => {
        createShortcutKeys({ now: () => Date.now(), repeatDelayMs: LINUX }).press();
        vi.advanceTimersByTime(2 * FIRST_REPEAT_MS);

        expect(vi.getTimerCount()).toBe(0);
    });
});
