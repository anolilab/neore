// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";

import { isTabShortcutBlocked, tabShortcutFor } from "./tab-shortcuts";

const KEYS: Record<string, string> = { KeyW: "w", PageDown: "PageDown", PageUp: "PageUp" };

const press = (code: string, extra: Partial<Parameters<typeof tabShortcutFor>[0]> = {}, isMac = false) =>
    tabShortcutFor(
        {
            altKey: true,
            code,
            ctrlKey: true,
            getModifierState: () => false,
            key: KEYS[code] ?? code.replace("Digit", ""),
            metaKey: false,
            repeat: false,
            shiftKey: false,
            ...extra,
        },
        isMac,
    );

describe(tabShortcutFor, () => {
    it("steps with PageDown and PageUp, closes with W and jumps with the digits", () => {
        expect(press("PageDown")).toEqual({ delta: 1, type: "step" });
        expect(press("PageUp")).toEqual({ delta: -1, type: "step" });
        expect(press("KeyW")).toEqual({ type: "close" });
        expect(press("Digit3")).toEqual({ number: 3, type: "jump" });
        expect(press("Digit0")).toBeUndefined();
    });

    it("needs Control and Alt together and nothing else, so no browser chord is taken", () => {
        expect(press("KeyW", { altKey: false })).toBeUndefined();
        expect(press("KeyW", { ctrlKey: false })).toBeUndefined();
        expect(press("KeyW", { metaKey: true })).toBeUndefined();
        expect(press("PageDown", { shiftKey: true })).toBeUndefined();
    });

    it("ignores AltGr, which types characters on many layouts", () => {
        expect(press("Digit7", { getModifierState: (key: string) => key === "AltGraph" })).toBeUndefined();
    });

    it("does not take Ctrl+Alt+7 on a layout where it types a character", () => {
        expect(press("Digit7", { key: "{" })).toBeUndefined();
        expect(press("KeyW", { key: "ł" })).toBeUndefined();
        expect(press("PageUp", { key: "Unidentified" })).toBeUndefined();
    });

    it("trusts the code alone on a Mac, where Option rewrites the key", () => {
        expect(press("KeyW", { key: "∑" }, true)).toEqual({ type: "close" });
        expect(press("Digit3", { key: "£" }, true)).toEqual({ number: 3, type: "jump" });
    });

    it("never closes twice for a held key", () => {
        expect(press("KeyW", { repeat: true })).toBeUndefined();
    });
});

describe(isTabShortcutBlocked, () => {
    const on = (selector: string): Element | null => document.body.querySelector(selector);
    const event = (target: Element | null, extra: Partial<KeyboardEvent> = {}) => {
        return { defaultPrevented: false, repeat: false, target, ...extra };
    };

    const blocked = (target: Element | null, extra: Partial<KeyboardEvent> = {}): boolean => isTabShortcutBlocked(event(target, extra));

    afterEach(() => {
        document.body.replaceChildren();
    });

    it("lets a keystroke on the page through", () => {
        expect(blocked(document.body)).toBe(false);
    });

    it.each([
        ["an input", "<input />"],
        ["a textarea", "<textarea></textarea>"],
        ["a select", "<select></select>"],
        ["a contenteditable editor (the canvas, the composer)", '<div contenteditable="true"><p>text</p></div>'],
    ])("stays out of %s", (_name, html) => {
        document.body.innerHTML = html;

        expect(blocked(on("input, textarea, select, p, div"))).toBe(true);
    });

    it("stays out of a keystroke something already handled, and of a held key", () => {
        expect(blocked(document.body, { defaultPrevented: true })).toBe(true);
        expect(blocked(document.body, { repeat: true })).toBe(true);
    });

    it("lets a keystroke through while only a closed popup that stays mounted is in the page", () => {
        // What Base UI leaves in the page for a popover (the chat header's overflow) and a menu that are closed.
        document.body.innerHTML = '<div role="dialog" data-closed=""></div><div role="menu" data-closed=""></div><button>Page</button>';

        expect(blocked(on("button"))).toBe(false);
    });

    it("stays out of the way while a menu or a popover is open", () => {
        document.body.innerHTML = '<div role="menu" data-open=""><button>Item</button></div>';
        expect(blocked(on("button"))).toBe(true);

        document.body.innerHTML = '<div role="dialog" data-open=""><button>Inside</button></div>';
        expect(blocked(on("button"))).toBe(true);
    });

    it("stays out of the way while a modal is open", () => {
        document.body.innerHTML = '<div role="dialog" aria-modal="true"><button>Record</button></div>';

        expect(blocked(on("button"))).toBe(true);

        document.body.innerHTML = '<div role="alertdialog"></div>';
        expect(blocked(document.body)).toBe(true);
    });
});
