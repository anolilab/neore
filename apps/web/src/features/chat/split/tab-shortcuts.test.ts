// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import { isTabShortcutBlocked, tabShortcutFor } from "./tab-shortcuts";

const KEYS: Record<string, string> = { KeyW: "w", PageDown: "PageDown", PageUp: "PageUp" };

const ALT_GRAPH = (key: string): boolean => key === "AltGraph";

/** What the keys type on their own on a German keyboard, as `navigator.keyboard.getLayoutMap()` answers. */
const GERMAN: ReadonlyMap<string, string> = new Map([
    ["Digit7", "7"],
    ["KeyW", "w"],
]);

/** The same on a French AZERTY keyboard: the digit row types symbols, and the key where Q sits on a US one types a. */
const AZERTY: ReadonlyMap<string, string> = new Map([
    ["Digit1", "&"],
    ["Digit7", "è"],
    ["KeyW", "z"],
]);

const press = (code: string, extra: Partial<Parameters<typeof tabShortcutFor>[0]> = {}, isMac = false, layout?: ReadonlyMap<string, string>) =>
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
        layout,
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

    it("takes Ctrl+Alt+1 on an AZERTY keyboard under Linux, where `key` is the symbol and no AltGr is held", () => {
        expect(press("Digit1", { key: "&" }, false, AZERTY)).toEqual({ number: 1, type: "jump" });
        expect(press("KeyW", { key: "z" }, false, AZERTY)).toEqual({ type: "close" });
    });

    it("refuses Ctrl+Alt+7 on a German keyboard under Windows, where it is AltGr typing `{`", () => {
        expect(press("Digit7", { getModifierState: ALT_GRAPH, key: "{" }, false, GERMAN)).toBeUndefined();
        expect(press("KeyW", { getModifierState: ALT_GRAPH, key: "ł" }, false, GERMAN)).toBeUndefined();
    });

    it("accepts a chord whose AltGr event still carries the key's own character", () => {
        expect(press("Digit1", { getModifierState: ALT_GRAPH, key: "&" }, false, AZERTY)).toEqual({ number: 1, type: "jump" });
    });

    it("never lets AltGr block PageDown and PageUp, which type nothing", () => {
        expect(press("PageDown", { getModifierState: ALT_GRAPH, key: "PageDown" })).toEqual({ delta: 1, type: "step" });
        expect(press("PageUp", { getModifierState: ALT_GRAPH, key: "Unidentified" })).toEqual({ delta: -1, type: "step" });
    });

    it("falls back to the US key under AltGr where the layout cannot be read", () => {
        expect(press("Digit7", { getModifierState: ALT_GRAPH, key: "{" })).toBeUndefined();
        expect(press("Digit7", { getModifierState: ALT_GRAPH, key: "7" })).toEqual({ number: 7, type: "jump" });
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

    it("still works where the browser has no :modal, and counts an open native dialog as modal there", () => {
        // None of the selectors for the page name `:modal`, so a browser without it never rejects them.
        document.body.innerHTML = "<button>Page</button>";
        expect(blocked(on("button"))).toBe(false);

        document.body.innerHTML = "<dialog open><button>Inside</button></dialog>";

        // Asking such a browser whether the dialog is modal throws a SyntaxError.
        vi.spyOn(document.querySelector("dialog") as HTMLDialogElement, "matches").mockImplementation(() => {
            throw new SyntaxError("not a valid selector");
        });

        try {
            expect(blocked(on("button"))).toBe(true);
        } finally {
            vi.restoreAllMocks();
        }
    });

    it("stays out of the way while a modal is open", () => {
        document.body.innerHTML = '<div role="dialog" aria-modal="true"><button>Record</button></div>';

        expect(blocked(on("button"))).toBe(true);

        document.body.innerHTML = '<div role="alertdialog"></div>';
        expect(blocked(document.body)).toBe(true);
    });
});
