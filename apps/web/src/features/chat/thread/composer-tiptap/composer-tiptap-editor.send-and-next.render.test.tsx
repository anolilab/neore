/**
 * The `sendAndNextThread` binding through the REAL composer editor: while Enter sends, Ctrl/Cmd+Enter runs the command
 * and the send key does not also fire; where the chord is the send chord, or no handler is given, it sends as before.
 */
import { act, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import type { ComposerTiptapEditorRef } from "./composer-tiptap-editor";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: null };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-favorite-models", () => {
    return {
        default: () => {
            return { favoriteModelIds: [] };
        },
    };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { messages: [] };
        },
    };
});

vi.mock("./slash-command-popup", () => {
    return { default: () => null };
});

vi.mock("./file-mention-popup", () => {
    return { default: () => null };
});

vi.mock("./use-mention-prefetch", () => {
    return { default: () => false };
});

vi.mock("./variable-autocomplete-popup", () => {
    return { default: () => null };
});

const { ComposerTiptapEditor } = await import("./composer-tiptap-editor");

/** A key as the keyboard sends it: to whatever has the focus, which must still be the editor. */
const press = (element: HTMLElement, init: KeyboardEventInit) => {
    /* eslint-disable testing-library/no-node-access -- the focused element is what is under test: a key goes where focus is */
    expect(document.activeElement).toBe(element);
    act(() => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
    /* eslint-enable testing-library/no-node-access */
};

describe("ComposerTiptapEditor send and next thread key", () => {
    beforeAll(() => {
        // ProseMirror scrolls the selection into view on every edit; jsdom has no layout for ranges.
        Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
        Range.prototype.getBoundingClientRect = () => new DOMRect();
    });

    afterEach(() => {
        useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: defaultKeyboardShortcuts.sendAndNextThread });
    });

    const mount = async (props: { onSendAndNext?: () => void }) => {
        const ref = createRef<ComposerTiptapEditorRef>();
        const onSubmit = vi.fn();
        const view = render(<ComposerTiptapEditor onChange={() => undefined} onSubmit={onSubmit} ref={ref} value="" {...props} />);

        // The editor is built by the time render has flushed its effects.
        const editor = ref.current!.getEditor()!;
        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the editor has no role to query by
        const element = view.container.querySelector(".ProseMirror") as HTMLElement;

        act(() => {
            editor.commands.focus();
            element.focus();
            editor.commands.insertContent("hello");
        });

        return { element, onSubmit };
    };

    it("enter: Ctrl+Enter runs the command once and does not also send, and a held chord's repeats do nothing", async () => {
        const onSendAndNext = vi.fn();
        const { element, onSubmit } = await mount({ onSendAndNext });

        press(element, { ctrlKey: true, key: "Enter" });
        press(element, { ctrlKey: true, key: "Enter", repeat: true });
        press(element, { ctrlKey: true, key: "Enter", repeat: true });

        expect(onSendAndNext).toHaveBeenCalledOnce();
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it("enter: Cmd+Enter runs it too, and plain Enter still only sends", async () => {
        const onSendAndNext = vi.fn();
        const { element, onSubmit } = await mount({ onSendAndNext });

        press(element, { key: "Enter", metaKey: true });

        expect(onSendAndNext).toHaveBeenCalledOnce();

        press(element, { key: "Enter" });

        expect(onSendAndNext).toHaveBeenCalledOnce();
        expect(onSubmit).toHaveBeenCalledOnce();
    });

    it("modEnter: Ctrl+Enter stays the send chord and the command is not run", async () => {
        useUIStateStore.getState().setUserPreferences({ sendBehavior: "modEnter" });
        const onSendAndNext = vi.fn();
        const { element, onSubmit } = await mount({ onSendAndNext });

        press(element, { ctrlKey: true, key: "Enter" });

        expect(onSendAndNext).not.toHaveBeenCalled();
        expect(onSubmit).toHaveBeenCalledOnce();
    });

    it("modEnter: a chord the person recorded runs the command", async () => {
        useUIStateStore.getState().setUserPreferences({ sendBehavior: "modEnter" });
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "ctrl+shift+enter" });
        const onSendAndNext = vi.fn();
        const { element, onSubmit } = await mount({ onSendAndNext });

        press(element, { ctrlKey: true, key: "Enter", shiftKey: true });

        expect(onSendAndNext).toHaveBeenCalledOnce();
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it("unbound: Ctrl+Enter sends as before", async () => {
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "" });
        const onSendAndNext = vi.fn();
        const { element, onSubmit } = await mount({ onSendAndNext });

        press(element, { ctrlKey: true, key: "Enter" });

        expect(onSendAndNext).not.toHaveBeenCalled();
        expect(onSubmit).toHaveBeenCalledOnce();
    });

    it("an editor without the command keeps Ctrl+Enter as a plain send, and a held chord's repeats do not send the draft", async () => {
        const { element, onSubmit } = await mount({});

        press(element, { ctrlKey: true, key: "Enter", repeat: true });
        press(element, { ctrlKey: true, key: "Enter", repeat: true });

        expect(onSubmit).not.toHaveBeenCalled();

        press(element, { ctrlKey: true, key: "Enter" });

        expect(onSubmit).toHaveBeenCalledOnce();
    });

    it.each([
        ["ctrl+backspace", { ctrlKey: true, key: "Backspace" }],
        ["alt+arrowleft", { altKey: true, key: "ArrowLeft" }],
        ["ctrl+alt+j", { altKey: true, ctrlKey: true, key: "j" }],
    ])("a stored %s, which the command refuses, neither runs it nor sends the draft", async (chord, init) => {
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: chord });
        const onSendAndNext = vi.fn();
        const { element, onSubmit } = await mount({ onSendAndNext });

        press(element, init);

        expect(onSendAndNext).not.toHaveBeenCalled();
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it("a character typed with AltGr neither runs the command nor sends", async () => {
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "alt+q" });
        const onSendAndNext = vi.fn();
        const { element, onSubmit } = await mount({ onSendAndNext });

        press(element, { altKey: true, key: "q", modifierAltGraph: true });

        expect(onSendAndNext).not.toHaveBeenCalled();
        expect(onSubmit).not.toHaveBeenCalled();

        press(element, { altKey: true, key: "q" });

        expect(onSendAndNext).toHaveBeenCalledOnce();
    });
});
