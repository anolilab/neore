/**
 * The variable list is open with items: it takes Enter on `window` in the capture phase, ahead of the editor, but leaves a Ctrl, Cmd or
 * Alt chord to the editor, so the `sendAndNextThread` chord is not spent committing the highlighted variable.
 */
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { activeSendAndNextChord } from "@/features/keyboard/lib/send-and-next-binding";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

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

    beforeEach(() => {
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
        vi.unstubAllGlobals();
        globalThis.removeEventListener("keydown", reachedEditor);
        reachedEditor.mockReset();
    });

    const press = (init: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, key: "Enter", ...init });

        act(() => {
            document.body.dispatchEvent(event);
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
            <VariableAutocompletePopup editorRect={new DOMRect()} match={{ from: 1, query: "", to: 3 }} onDismiss={() => undefined} onReplace={onReplace} />,
        );

        const event = press();

        expect(onReplace).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(false);
        expect(reachedEditor).toHaveBeenCalledOnce();

        const plain = press({ ctrlKey: false });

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
});
