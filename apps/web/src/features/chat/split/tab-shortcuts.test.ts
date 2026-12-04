import { describe, expect, it } from "vitest";

import { tabShortcutFor } from "./tab-shortcuts";

const press = (code: string, extra: Partial<Parameters<typeof tabShortcutFor>[0]> = {}) =>
    tabShortcutFor({ altKey: true, code, ctrlKey: true, getModifierState: () => false, metaKey: false, repeat: false, shiftKey: false, ...extra });

describe(tabShortcutFor, () => {
    it("steps with the arrows, closes with W and jumps with the digits", () => {
        expect(press("ArrowRight")).toEqual({ delta: 1, type: "step" });
        expect(press("ArrowLeft")).toEqual({ delta: -1, type: "step" });
        expect(press("KeyW")).toEqual({ type: "close" });
        expect(press("Digit3")).toEqual({ number: 3, type: "jump" });
        expect(press("Digit0")).toBeUndefined();
    });

    it("needs Control and Alt together and nothing else, so no browser chord is taken", () => {
        expect(press("KeyW", { altKey: false })).toBeUndefined();
        expect(press("KeyW", { ctrlKey: false })).toBeUndefined();
        expect(press("KeyW", { metaKey: true })).toBeUndefined();
        expect(press("ArrowRight", { shiftKey: true })).toBeUndefined();
    });

    it("ignores AltGr, which types characters on many layouts", () => {
        expect(press("Digit7", { getModifierState: (key: string) => key === "AltGraph" })).toBeUndefined();
    });

    it("never closes twice for a held key", () => {
        expect(press("KeyW", { repeat: true })).toBeUndefined();
    });
});
