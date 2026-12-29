import { describe, expect, it } from "vitest";

import { DICTATION_LETTER, isCancel, isChordPressedAgain, isChordRelease } from "./hold.js";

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
