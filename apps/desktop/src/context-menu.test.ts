import type { EditFlags, MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import type { ContextMenuInput } from "./context-menu.js";
import { buildContextMenuTemplate } from "./context-menu.js";

const flags: EditFlags = { canCopy: true, canCut: true, canDelete: true, canEditRichly: true, canPaste: true, canRedo: false, canSelectAll: true, canUndo: true };

const params = (overrides: Partial<ContextMenuInput> = {}): ContextMenuInput => {
    return { canOpenLinks: true, dictionarySuggestions: [], editFlags: flags, isEditable: false, linkURL: "", misspelledWord: "", selectionText: "", ...overrides };
};

const actions = () => {
    return { addToDictionary: vi.fn(), copyText: vi.fn(), openLink: vi.fn(), openMail: vi.fn(), replaceMisspelling: vi.fn() };
};

const build = (overrides: Partial<ContextMenuInput> = {}, given = actions()): MenuItemConstructorOptions[] => buildContextMenuTemplate(params(overrides), given);

const labels = (items: MenuItemConstructorOptions[]): (string | undefined)[] => items.map((item) => item.role ?? item.label ?? item.type);

const click = (items: MenuItemConstructorOptions[], label: string): void => {
    items.find((item) => item.label === label)?.click?.(undefined as never, undefined, undefined as never);
};

describe(buildContextMenuTemplate, () => {
    it("returns nothing to show when the click is on plain page content", () => {
        expect(build()).toStrictEqual([]);
    });

    it("gives an editable field the edit items, enabled from what the renderer says it can do", () => {
        const items = build({ isEditable: true });

        expect(labels(items)).toStrictEqual(["undo", "redo", "separator", "cut", "copy", "paste", "selectAll"]);
        expect(items.map((item) => item.enabled)).toStrictEqual([true, false, undefined, true, true, true, true]);
    });

    it("offers spelling suggestions and Add to Dictionary for a misspelled word, ahead of the edit items", () => {
        const given = actions();
        const items = build({ dictionarySuggestions: ["their", "there"], isEditable: true, misspelledWord: "thier" }, given);

        expect(labels(items).slice(0, 5)).toStrictEqual(["their", "there", "separator", "Add to Dictionary", "separator"]);

        click(items, "there");
        click(items, "Add to Dictionary");
        expect(given.replaceMisspelling).toHaveBeenCalledExactlyOnceWith("there");
        expect(given.addToDictionary).toHaveBeenCalledExactlyOnceWith("thier");
    });

    it("shows a disabled note when a misspelled word has no suggestion, and caps the list at five", () => {
        expect(build({ isEditable: true, misspelledWord: "zzq" })[0]).toStrictEqual({ enabled: false, label: "No Spelling Suggestions" });

        const many = build({ dictionarySuggestions: ["a", "b", "c", "d", "e", "f", "g"], isEditable: true, misspelledWord: "x" });

        expect(labels(many).slice(0, 6)).toStrictEqual(["a", "b", "c", "d", "e", "separator"]);
    });

    it("offers no spelling items outside an editable field", () => {
        expect(labels(build({ dictionarySuggestions: ["their"], misspelledWord: "thier" }))).toStrictEqual([]);
    });

    it("gives selected text outside a field Copy only", () => {
        expect(build({ selectionText: "hello" })).toStrictEqual([{ role: "copy" }]);
    });

    it("gives an http(s) link Open Link in Browser and Copy Link Address, which pass on the normalised URL", () => {
        const given = actions();
        const items = build({ linkURL: "https://example.org/a b" }, given);

        expect(labels(items)).toStrictEqual(["Open Link in Browser", "Copy Link Address"]);

        click(items, "Open Link in Browser");
        click(items, "Copy Link Address");
        expect(given.openLink).toHaveBeenCalledExactlyOnceWith(new URL("https://example.org/a%20b"));
        expect(given.copyText).toHaveBeenCalledExactlyOnceWith("https://example.org/a%20b");
    });

    it("gives a mailto: link Open in Mail App and Copy Email Address, which copies the recipients and not the query", () => {
        const given = actions();
        const items = build({ linkURL: "mailto:a%2Bb@example.org,c@example.org?subject=Hi%20there&body=x" }, given);

        expect(labels(items)).toStrictEqual(["Open in Mail App", "Copy Email Address"]);

        click(items, "Open in Mail App");
        click(items, "Copy Email Address");
        expect(given.openMail).toHaveBeenCalledExactlyOnceWith(new URL("mailto:a%2Bb@example.org,c@example.org?subject=Hi%20there&body=x"));
        expect(given.copyText).toHaveBeenCalledExactlyOnceWith("a+b@example.org,c@example.org");
        expect(given.openLink).not.toHaveBeenCalled();
    });

    it("copies a mailto: address as written when its percent-encoding is broken, and offers nothing for an empty one", () => {
        const given = actions();

        click(build({ linkURL: "mailto:a%E0%A4%A@example.org" }, given), "Copy Email Address");
        expect(given.copyText).toHaveBeenCalledExactlyOnceWith("a%E0%A4%A@example.org");
        expect(build({ linkURL: "mailto:" })).toStrictEqual([]);
        expect(build({ linkURL: "mailto:?subject=x" })).toStrictEqual([]);
    });

    // eslint-disable-next-line no-script-url -- the refused scheme is the point of the case
    it.each(["javascript:alert(1)", "file:///etc/hosts", "neore://auth/callback", "tel:+4915112345678", "not a url"])("offers nothing for the link %s", (linkURL) => {
        expect(build({ linkURL })).toStrictEqual([]);
    });

    it("offers only the copy items for a link when the click was in a frame the site does not own", () => {
        expect(labels(build({ canOpenLinks: false, linkURL: "https://example.org/" }))).toStrictEqual(["Copy Link Address"]);
        expect(labels(build({ canOpenLinks: false, linkURL: "mailto:a@example.org" }))).toStrictEqual(["Copy Email Address"]);
        expect(labels(build({ canOpenLinks: false, isEditable: true, selectionText: "x" }))).toStrictEqual(["undo", "redo", "separator", "cut", "copy", "paste", "selectAll"]);
    });

    it("separates a link, a selection and the edit items into sections", () => {
        expect(labels(build({ linkURL: "https://example.org/", selectionText: "x" }))).toStrictEqual(["Open Link in Browser", "Copy Link Address", "separator", "copy"]);
        expect(labels(build({ isEditable: true, linkURL: "https://example.org/" }))).toStrictEqual([
            "Open Link in Browser",
            "Copy Link Address",
            "separator",
            "undo",
            "redo",
            "separator",
            "cut",
            "copy",
            "paste",
            "selectAll",
        ]);
    });
});
