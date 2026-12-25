// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import dialogInitialFocus from "../utils/dialog-initial-focus";
import type { DialogActionShortcut } from "./dialog-action";
import { DialogAction } from "./dialog-action";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

/** Cmd on a Mac, Ctrl elsewhere. */
const MODIFIER_HINT = /^(⌘|Ctrl)↵$/;

const cleanups: (() => void)[] = [];

const mount = async (ui: React.ReactElement): Promise<HTMLDivElement> => {
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.append(container);
    cleanups.push(() => {
        act(() => root.unmount());
        container.remove();
    });
    await act(async () => root.render(ui));

    return container;
};

const press = (target: Element | null, init: KeyboardEventInit = {}): KeyboardEvent => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ...init });

    target?.dispatchEvent(event);

    return event;
};

const dialog = async (shortcut: DialogActionShortcut | undefined, variant?: "destructive", disabled = false) => {
    const onClick = vi.fn();
    const container = await mount(
        <div role="dialog" tabIndex={-1}>
            <p>Text</p>
            <input aria-label="Free" />
            <input aria-controls="list" aria-expanded="false" aria-label="Combo" role="combobox" />
            <form>
                <input aria-label="In a form" />
            </form>
            <textarea aria-label="Long" />
            <input
                aria-label="Handles Enter"
                onKeyDown={(event) => {
                    event.preventDefault();
                }}
            />
            <button type="button">Cancel</button>
            <DialogAction disabled={disabled} onClick={onClick} shortcut={shortcut} variant={variant}>
                Save
            </DialogAction>
            <div role="dialog">
                <p id="nested">Nested</p>
            </div>
        </div>,
    );

    return { get: (selector: string) => container.querySelector(selector), onClick };
};

describe(DialogAction, () => {
    afterEach(() => {
        for (const cleanup of cleanups) {
            cleanup();
        }

        cleanups.length = 0;
    });

    it("runs on Enter only where Enter has no other use", async () => {
        const { get, onClick } = await dialog(undefined);

        for (const used of ['[role="combobox"]', "form input", "textarea", '[aria-label="Handles Enter"]', "button"]) {
            press(get(used));
        }

        expect(onClick).not.toHaveBeenCalled();

        press(get("[role=dialog]"));
        press(get('[aria-label="Free"]'));

        expect(onClick).toHaveBeenCalledTimes(2);
    });

    it("runs on Cmd or Ctrl+Enter from any field, but not from a dialog above it", async () => {
        const { get, onClick } = await dialog(undefined);

        press(get("textarea"), { ctrlKey: true });
        press(get("form input"), { metaKey: true });
        expect(onClick).toHaveBeenCalledTimes(2);

        press(get("#nested"), { metaKey: true });
        press(get("#nested"));
        expect(onClick).toHaveBeenCalledTimes(2);
    });

    it("never runs on a held key, while composing, or when disabled", async () => {
        const { get, onClick } = await dialog(undefined);

        press(get("p"), { repeat: true });
        press(get("p"), { isComposing: true });
        // The key that opened the dialog, still down once the action has the focus: the browser would click it.
        expect(press(get('[data-slot="dialog-action"]'), { repeat: true }).defaultPrevented).toBe(true);
        expect(onClick).not.toHaveBeenCalled();

        const off = await dialog(undefined, undefined, true);

        press(off.get("p"));
        expect(off.onClick).not.toHaveBeenCalled();
    });

    it("asks for the modifier on a destructive action, and says so", async () => {
        const { get, onClick } = await dialog(undefined, "destructive");
        const action = get('[data-slot="dialog-action"]');

        press(get("p"));
        expect(onClick).not.toHaveBeenCalled();

        press(get("p"), { ctrlKey: true });
        expect(onClick).toHaveBeenCalledOnce();
        expect(action?.getAttribute("aria-keyshortcuts")).toBe("Meta+Enter Control+Enter");
        expect(action?.querySelector("kbd")?.textContent).toMatch(MODIFIER_HINT);
    });

    it("has no key and no hint with `none`", async () => {
        const { get, onClick } = await dialog("none");

        press(get("p"));
        press(get("p"), { metaKey: true });

        expect(onClick).not.toHaveBeenCalled();
        expect(get("kbd")).toBeNull();
    });
});

describe(dialogInitialFocus, () => {
    const popup = (html: string): HTMLElement => {
        const element = document.createElement("div");

        element.innerHTML = html;

        return element;
    };
    const ACTION = '<button data-dialog-action="enter">Save</button>';

    it("picks an `enter` action when there is nothing to fill in", () => {
        const element = popup(`<button>Cancel</button>${ACTION}`);

        expect(dialogInitialFocus(element, "mouse")).toBe(element.querySelector("[data-dialog-action]"));
        expect(dialogInitialFocus(element, "touch")).toBe(true);
    });

    it.each([
        ["a field", `<input>${ACTION}`],
        ["a destructive action", '<button data-dialog-action="mod-enter">Delete</button>'],
        ["a disabled action", '<button data-dialog-action="enter" disabled>Save</button>'],
    ])("keeps the default for %s", (_name, html) => {
        expect(dialogInitialFocus(popup(html), "mouse")).toBe(true);
    });
});
