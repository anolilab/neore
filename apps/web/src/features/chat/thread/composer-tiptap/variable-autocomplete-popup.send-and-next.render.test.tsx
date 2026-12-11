/**
 * The variable list is open with items: it takes Enter and Tab on `window` in the capture phase, ahead of the editor, but leaves the
 * editor's `sendAndNextThread` chord to the editor, so the chord is not spent committing the highlighted variable. Where the editor does
 * not offer the command, or the key press is not its active chord, the list keeps its own Enter.
 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { activeSendAndNextChord, holdSendAndNextKey, releaseSendAndNextKey } from "@/features/keyboard/lib/send-and-next-binding";
import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

const { default: VariableAutocompletePopup } = await import("./variable-autocomplete-popup");

describe("VariableAutocompletePopup and the send-and-next chord", () => {
    const reachedEditor = vi.fn();

    // Where a key press comes from: the editor (a `.ProseMirror` element) by default, or any element the test hands in.
    const editorElement = document.createElement("div");

    editorElement.className = "ProseMirror";

    beforeEach(() => {
        document.body.appendChild(editorElement);
        // The scroll area under the list needs a constructible observer; the setup's mock is an arrow function.
        vi.stubGlobal(
            "ResizeObserver",
            class {
                disconnect = vi.fn();

                observe = vi.fn();

                unobserve = vi.fn();
            },
        );
    });

    afterEach(() => {
        editorElement.remove();
        releaseSendAndNextKey();
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: defaultKeyboardShortcuts.sendAndNextThread });
        vi.unstubAllGlobals();
        globalThis.removeEventListener("keydown", reachedEditor);
        reachedEditor.mockReset();
    });

    const press = (init: KeyboardEventInit = {}, from: Element = editorElement) => {
        const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, key: "Enter", ...init });

        act(() => {
            from.dispatchEvent(event);
        });

        return event;
    };

    it("an open list leaves Ctrl+Enter to the editor and takes plain Enter", () => {
        const onReplace = vi.fn();
        const { keyboardShortcuts, preferences } = useUIStateStore.getState();

        // The command must be bound, and Ctrl+Enter its chord: otherwise "the editor never sees it" would hold with no command at all.
        expect(activeSendAndNextChord(keyboardShortcuts.sendAndNextThread, preferences.sendBehavior)).toBe("ctrl+enter");

        globalThis.addEventListener("keydown", reachedEditor);
        render(
            <VariableAutocompletePopup
                editorRect={new DOMRect()}
                match={{ from: 1, query: "", to: 3 }}
                onDismiss={() => undefined}
                onReplace={onReplace}
                sendAndNextOffered
            />,
        );

        const event = press();

        expect(onReplace).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(false);
        expect(reachedEditor).toHaveBeenCalledOnce();

        const plain = press({ ctrlKey: false });

        expect(onReplace).toHaveBeenCalledOnce();
        expect(plain.defaultPrevented).toBe(true);
    });

    const renderOpen = (onReplace: () => void, offered: boolean) =>
        render(
            <VariableAutocompletePopup
                editorRect={new DOMRect()}
                match={{ from: 1, query: "", to: 3 }}
                onDismiss={() => undefined}
                onReplace={onReplace}
                sendAndNextOffered={offered}
            />,
        );

    it("in a composer without the command, Ctrl+Enter commits the highlighted variable and never reaches the editor", () => {
        const onReplace = vi.fn();

        globalThis.addEventListener("keydown", reachedEditor);
        renderOpen(onReplace, false);

        const event = press();

        expect(onReplace).toHaveBeenCalledOnce();
        expect(event.defaultPrevented).toBe(true);
        expect(reachedEditor).not.toHaveBeenCalled();
    });

    it("with the command unbound, or rebound to another chord, Ctrl+Enter commits the highlighted variable", () => {
        const onReplace = vi.fn();

        globalThis.addEventListener("keydown", reachedEditor);
        renderOpen(onReplace, true);
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "" });
        press();
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "alt+enter" });
        press();

        expect(onReplace).toHaveBeenCalledTimes(2);
        expect(reachedEditor).not.toHaveBeenCalled();
    });

    it("a Tab chord the command is bound to reaches the editor, while a plain Tab still commits the variable", () => {
        const onReplace = vi.fn();

        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "alt+tab" });
        // Without this the test would pass with the command missing.
        expect(activeSendAndNextChord("alt+tab", "enter")).toBe("alt+tab");

        globalThis.addEventListener("keydown", reachedEditor);
        renderOpen(onReplace, true);

        const chord = press({ altKey: true, ctrlKey: false, key: "Tab" });

        expect(onReplace).not.toHaveBeenCalled();
        expect(chord.defaultPrevented).toBe(false);
        expect(reachedEditor).toHaveBeenCalledOnce();

        const plain = press({ ctrlKey: false, key: "Tab" });

        expect(onReplace).toHaveBeenCalledOnce();
        expect(plain.defaultPrevented).toBe(true);
    });

    it("a closed list leaves Ctrl+Enter to the editor", () => {
        const onReplace = vi.fn();

        globalThis.addEventListener("keydown", reachedEditor);
        render(<VariableAutocompletePopup editorRect={new DOMRect()} match={null} onDismiss={() => undefined} onReplace={onReplace} />);
        press();

        expect(onReplace).not.toHaveBeenCalled();
        expect(reachedEditor).toHaveBeenCalledOnce();
    });

    it("leaves the repeat of the held trigger key to the editor, even after Ctrl was released or where the command is not offered", () => {
        const onReplace = vi.fn();

        globalThis.addEventListener("keydown", reachedEditor);
        renderOpen(onReplace, false);
        holdSendAndNextKey(new KeyboardEvent("keydown", { code: "Enter", ctrlKey: true, key: "Enter" }));

        const repeat = press({ code: "Enter", ctrlKey: false, repeat: true });

        expect(onReplace).not.toHaveBeenCalled();
        expect(repeat.defaultPrevented).toBe(false);
        expect(reachedEditor).toHaveBeenCalledOnce();

        // A fresh press of the key selects as usual.
        const fresh = press({ code: "Enter", ctrlKey: false });

        expect(onReplace).toHaveBeenCalledOnce();
        expect(fresh.defaultPrevented).toBe(true);
    });

    it("keeps Ctrl+Enter for the list when it comes from the list's own search field, which the editor never sees", () => {
        const onReplace = vi.fn();

        globalThis.addEventListener("keydown", reachedEditor);
        renderOpen(onReplace, true);

        const search = screen.getByPlaceholderText("Search variables...");
        const event = press({}, search);

        expect(onReplace).toHaveBeenCalledOnce();
        expect(event.defaultPrevented).toBe(true);
        expect(reachedEditor).not.toHaveBeenCalled();
    });
});
