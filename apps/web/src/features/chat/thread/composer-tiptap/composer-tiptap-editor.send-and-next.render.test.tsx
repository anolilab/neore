/**
 * The `sendAndNextThread` binding through the REAL composer editor: while Enter sends, Ctrl/Cmd+Enter runs the command
 * and the send key does not also fire; where the chord is the send chord, or no handler is given, it sends as before.
 */
import { createMemoryHistory } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { activeSendAndNextChord, releaseSendAndNextKey, setComposerAutofocusSuppressed } from "@/features/keyboard/lib/send-and-next-binding";
import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { watchComposerAutofocus } from "../composer-autofocus";
import type { ComposerTiptapEditorRef } from "./composer-tiptap-editor";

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
        plural: (value: number, forms: { one: string; other: string }) => forms.other.split("#").join(String(value)),
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { messages: [] };
        },
    };
});

// The slash list reports itself open as the real one does; a test sets whether it is.
const lists = vi.hoisted(() => {
    return { slash: false };
});

vi.mock("./slash-command-popup", async () => {
    const { useEffect } = await import("react");

    const SlashListStub = ({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) => {
        useEffect(() => {
            onOpenChange?.(lists.slash);
        }, [onOpenChange]);

        return null;
    };

    return { default: SlashListStub };
});

vi.mock("./file-mention-popup", () => {
    return { default: () => null };
});

vi.mock("./use-mention-prefetch", () => {
    return { default: () => false };
});

const { ComposerTiptapEditor } = await import("./composer-tiptap-editor");

/** The scroll area under a list needs a constructible observer; the setup's mock is an arrow function. */
class StubResizeObserver {
    disconnect = vi.fn();

    observe = vi.fn();

    unobserve = vi.fn();
}

const OPEN_VARIABLE = /\{\{\w+/;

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
        // The `:shortcode` list keeps its highlighted row in view; jsdom has no layout to scroll.
        Element.prototype.scrollIntoView = () => {};
        // The variable list's popup motion asks for running animations; jsdom has none.
        Element.prototype.getAnimations = () => [];
    });

    beforeEach(() => {
        // Unbound by default: these tests are for a person who bound the command to Cmd/Ctrl+Enter.
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "ctrl+enter" });
    });

    afterEach(() => {
        lists.slash = false;
        releaseSendAndNextKey();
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

        return { editor, element, onSubmit, view };
    };

    /* eslint-disable testing-library/no-node-access -- where focus went is what is under test */
    it("autofocuses on mount, except while a send-and-next handoff is opening the next thread", () => {
        const mountFresh = () => {
            // The editor focuses from a timer it starts when it is created, and the focus command from a frame: advance the fake clock past both.
            vi.useFakeTimers();

            try {
                const view = render(<ComposerTiptapEditor onChange={() => undefined} onSubmit={vi.fn()} value="" />);

                act(() => {
                    vi.advanceTimersByTime(50);
                });

                // eslint-disable-next-line testing-library/no-container -- the editor has no role to query by
                return { editable: view.container.querySelector(".ProseMirror"), view };
            } finally {
                vi.useRealTimers();
            }
        };

        const ordinary = mountFresh();

        expect(document.activeElement).toBe(ordinary.editable);
        ordinary.view.unmount();

        setComposerAutofocusSuppressed(true);

        try {
            const handoff = mountFresh();

            expect(document.activeElement).not.toBe(handoff.editable);
            handoff.view.unmount();
        } finally {
            setComposerAutofocusSuppressed(false);
        }
    });

    describe("while the person is on the page it loads into", () => {
        const Page = ({ chat }: { chat?: string }) => (
            <>
                <input aria-label="Search chats" />
                <a href="#b">Chat b</a>
                {chat !== undefined && <ComposerTiptapEditor key={chat} onChange={() => undefined} onSubmit={vi.fn()} value="" />}
            </>
        );
        const message = () => screen.getByRole("textbox", { name: "Message" });
        let history = createMemoryHistory();
        let stop = () => {};

        beforeEach(() => {
            history = createMemoryHistory({ initialEntries: ["/chat/a"] });
            stop = watchComposerAutofocus(history);
        });

        afterEach(() => stop());

        it("leaves every letter in the search they type in", async () => {
            const { rerender } = render(<Page />);
            const search = screen.getByRole<HTMLInputElement>("textbox", { name: "Search chats" });

            await userEvent.type(search, "pla");
            // The editor starts from a timer, and would focus from a frame.
            vi.useFakeTimers();

            try {
                rerender(<Page chat="a" />);
                act(() => {
                    vi.advanceTimersByTime(50);
                });
            } finally {
                vi.useRealTimers();
            }

            await userEvent.keyboard("n");

            expect(document.activeElement).toBe(search);
            expect(search.value).toBe("plan");
        });

        it("never takes the focus back from where they went right after it loaded", () => {
            vi.useFakeTimers();

            try {
                render(<Page chat="a" />);
                // The editor has loaded, and no frame has been drawn since.
                act(() => {
                    vi.advanceTimersByTime(1);
                });
                expect(document.activeElement).toBe(message());

                const search = screen.getByRole("textbox", { name: "Search chats" });

                act(() => search.focus());
                act(() => {
                    vi.advanceTimersByTime(50);
                });
                expect(document.activeElement).toBe(search);
            } finally {
                vi.useRealTimers();
            }
        });

        it("takes the focus in a chat they opened from a link, which keeps it until then", async () => {
            const { rerender } = render(<Page chat="a" />);

            await userEvent.click(screen.getByRole("link", { name: "Chat b" }));
            history.push("/chat/b");
            rerender(<Page chat="b" />);

            await waitFor(() => expect(document.activeElement).toBe(message()));
        });
    });
    /* eslint-enable testing-library/no-node-access */

    it("enter: Ctrl+Enter runs the command once and does not also send, and a held chord's repeats do nothing", async () => {
        const onSendAndNext = vi.fn();
        const { element, onSubmit } = await mount({ onSendAndNext });

        press(element, { ctrlKey: true, key: "Enter" });
        press(element, { ctrlKey: true, key: "Enter", repeat: true });
        press(element, { ctrlKey: true, key: "Enter", repeat: true });

        expect(onSendAndNext).toHaveBeenCalledOnce();
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it("enter: a held Enter does not send the draft the next thread restored once Ctrl is released, until the key is up", async () => {
        const first = await mount({ onSendAndNext: vi.fn() });

        press(first.element, { code: "Enter", ctrlKey: true, key: "Enter" });
        // The command moved on: the next thread's composer is a new mount with a draft of its own.
        first.view.unmount();

        const second = await mount({});

        // Ctrl is up, Enter is still down: the repeat is a plain Enter, which would send.
        press(second.element, { code: "Enter", key: "Enter", repeat: true });
        press(second.element, { code: "Enter", key: "Enter", repeat: true });

        expect(second.onSubmit).not.toHaveBeenCalled();

        act(() => {
            globalThis.dispatchEvent(new KeyboardEvent("keyup", { code: "Enter", key: "Enter" }));
        });
        press(second.element, { code: "Enter", key: "Enter" });

        expect(second.onSubmit).toHaveBeenCalledOnce();
    });

    it("enter: the held key is forgotten when the window loses focus, and a fresh press of it sends", async () => {
        const first = await mount({ onSendAndNext: vi.fn() });

        press(first.element, { code: "Enter", ctrlKey: true, key: "Enter" });
        act(() => {
            globalThis.dispatchEvent(new Event("blur"));
        });

        const second = await mount({});

        press(second.element, { code: "Enter", key: "Enter", repeat: true });

        expect(second.onSubmit).toHaveBeenCalledOnce();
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

    it.each(["enter", "modEnter"] as const)(
        "%s: a chord the person recorded runs the command, with no list open, and never the ordinary send",
        async (sendBehavior) => {
            useUIStateStore.getState().setUserPreferences({ sendBehavior });
            useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "ctrl+shift+enter" });
            const onSendAndNext = vi.fn();
            const { element, onSubmit } = await mount({ onSendAndNext });

            press(element, { ctrlKey: true, key: "Enter", shiftKey: true });

            expect(onSendAndNext).toHaveBeenCalledOnce();
            expect(onSubmit).not.toHaveBeenCalled();
        },
    );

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

    it("an open :shortcode list: the chord runs the command and the list keeps its own keys", async () => {
        vi.stubGlobal("ResizeObserver", StubResizeObserver);
        const { preferences, keyboardShortcuts } = useUIStateStore.getState();

        // Without this the test would pass with the command missing.
        expect(activeSendAndNextChord(keyboardShortcuts.sendAndNextThread, preferences.sendBehavior)).toBeDefined();

        const onSendAndNext = vi.fn();
        const { editor, element, onSubmit } = await mount({ onSendAndNext });

        press(element, { ctrlKey: true, key: "Enter" });

        expect(onSendAndNext).toHaveBeenCalledOnce();

        act(() => {
            editor.commands.insertContent(" :dog");
        });
        await screen.findByRole("listbox", { name: "Emoji suggestions" });

        press(element, { ctrlKey: true, key: "Enter" });

        expect(onSendAndNext).toHaveBeenCalledTimes(2);
        expect(onSubmit).not.toHaveBeenCalled();
        expect(screen.getByRole("listbox", { name: "Emoji suggestions" })).toBeTruthy();

        press(element, { key: "Enter" });

        expect(screen.queryByRole("listbox", { name: "Emoji suggestions" })).toBeNull();
        expect(editor.getText()).not.toContain(":dog");
        expect(onSubmit).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
    });

    it.each([
        [
            "slash",
            () => {
                lists.slash = true;
            },
            "",
        ],
        ["@ mention", () => undefined, " @"],
    ])("a recorded Ctrl+Shift+Enter runs the command while the %s list is open", async (_name, openList, typed) => {
        useUIStateStore.getState().setKeyboardShortcuts({ sendAndNextThread: "ctrl+shift+enter" });
        openList();
        const onSendAndNext = vi.fn();
        const { editor, element, onSubmit } = await mount({ onSendAndNext });

        if (typed) {
            act(() => {
                editor.commands.insertContent(typed);
            });
        }

        press(element, { ctrlKey: true, key: "Enter", shiftKey: true });

        expect(onSendAndNext).toHaveBeenCalledOnce();
        expect(onSubmit).not.toHaveBeenCalled();
    });

    describe("with the real variable list open", () => {
        const openVariableList = async (props: { onSendAndNext?: () => void }) => {
            vi.stubGlobal("ResizeObserver", StubResizeObserver);

            const mounted = await mount(props);

            act(() => {
                mounted.editor.commands.insertContent(" {{");
            });
            await screen.findByRole("listbox");

            return mounted;
        };

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        it("an editor without the command: Ctrl+Enter commits the highlighted variable and does not send the draft", async () => {
            const { editor, element, onSubmit } = await openVariableList({});

            press(element, { ctrlKey: true, key: "Enter" });

            expect(onSubmit).not.toHaveBeenCalled();
            expect(editor.getText()).toMatch(OPEN_VARIABLE);
            expect(editor.getText()).toContain("}}");
        });

        it("an editor with the command: Ctrl+Enter runs it and the variable stays unfinished", async () => {
            const onSendAndNext = vi.fn();
            const { editor, element, onSubmit } = await openVariableList({ onSendAndNext });

            press(element, { ctrlKey: true, key: "Enter" });

            expect(onSendAndNext).toHaveBeenCalledOnce();
            expect(onSubmit).not.toHaveBeenCalled();
            expect(editor.getText()).not.toContain("}}");
        });
    });
});
