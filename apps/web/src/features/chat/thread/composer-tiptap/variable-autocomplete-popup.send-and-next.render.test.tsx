/**
 * The variable list is open with items: it takes Cmd/Ctrl+Enter, as it takes Enter, on `window` in the capture phase, ahead of the
 * editor. The chord commits the highlighted variable and does not reach the editor's `sendAndNextThread` check; with the list closed
 * the key goes on to the editor.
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

    const press = () => {
        const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, key: "Enter" });

        act(() => {
            document.body.dispatchEvent(event);
        });

        return event;
    };

    it("an open list takes Ctrl+Enter to commit its variable, so the editor never sees the chord", () => {
        const onReplace = vi.fn();
        const { keyboardShortcuts, preferences } = useUIStateStore.getState();

        // The command must be bound, and Ctrl+Enter its chord: otherwise "the editor never sees it" would hold with no command at all.
        expect(activeSendAndNextChord(keyboardShortcuts.sendAndNextThread, preferences.sendBehavior)).toBe("ctrl+enter");

        globalThis.addEventListener("keydown", reachedEditor);
        render(
            <VariableAutocompletePopup editorRect={new DOMRect()} match={{ from: 1, query: "", to: 3 }} onDismiss={() => undefined} onReplace={onReplace} />,
        );

        const event = press();

        expect(onReplace).toHaveBeenCalledOnce();
        expect(event.defaultPrevented).toBe(true);
        expect(reachedEditor).not.toHaveBeenCalled();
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
