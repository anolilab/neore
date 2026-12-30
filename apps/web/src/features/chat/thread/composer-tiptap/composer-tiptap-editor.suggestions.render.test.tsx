/**
 * The signed-out composer turns suggestions off (`suggestions={false}`): typing "/" or "@" in the REAL editor opens
 * no popup. The popups are what read the account's prompts, skills, files and chats, and they load only once they
 * are handed a match, so no match means no account request. The popups are stood in for to record what they are
 * handed; the editor, its extensions and the match logic are the real ones.
 */
import { act, render, waitFor } from "@testing-library/react";
import { closeHistory } from "@tiptap/pm/history";
import type { EditorProps } from "@tiptap/pm/view";
import { createRef } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposerTiptapEditorRef } from "./composer-tiptap-editor";

const handed = vi.hoisted(() => {
    return {
        file: [] as unknown[],
        /** The way in for the app's text, per popup. */
        onInsert: {} as Record<string, (from: number, to: number, text: string) => void>,
        onPrepend: (_text: string): void => {},
        onReplace: (_from: number, _to: number, _text: string): void => {},
        slash: [] as unknown[],
        variable: [] as unknown[],
    };
});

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

// The signed-out composer's chrome around the input row; the input row and editor stay real.
vi.mock("@/features/chat/thread/composer", () => {
    return { ComposerDisclaimer: () => null, ComposerModeSwitcher: () => null };
});

vi.mock("@/features/chat/thread/composer-search-mode", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/thread/thread-welcome-suggestions", () => {
    return { default: () => null };
});

vi.mock("@/features/layout/components/sidebar-shortcut", () => {
    return { NAV_LINK_DEFS: [] };
});

vi.mock("./slash-command-popup", () => {
    return {
        default: ({
            match,
            onInsert,
            onPrepend,
            onReplace,
        }: {
            match: unknown;
            onInsert: typeof handed.onReplace;
            onPrepend: (text: string) => void;
            onReplace: typeof handed.onReplace;
        }) => {
            handed.slash.push(match);
            handed.onInsert.slash = onInsert;
            handed.onPrepend = onPrepend;
            handed.onReplace = onReplace;

            return null;
        },
    };
});

vi.mock("./file-mention-popup", () => {
    return {
        default: ({ match, onInsert }: { match: unknown; onInsert: typeof handed.onReplace }) => {
            handed.file.push(match);
            handed.onInsert.file = onInsert;

            return null;
        },
    };
});

// Its reads are covered in `file-mention-popup.prefetch.render.test.tsx`; here it would need a query client and auth.
vi.mock("./use-mention-prefetch", () => {
    return { default: () => false };
});

vi.mock("./variable-autocomplete-popup", () => {
    return {
        default: ({ match, onInsert }: { match: unknown; onInsert: typeof handed.onReplace }) => {
            handed.variable.push(match);
            handed.onInsert.variable = onInsert;

            return null;
        },
    };
});

const { ComposerTiptapEditor } = await import("./composer-tiptap-editor");
const { SignedOutComposer } = await import("@/features/chat/signed-out/signed-out-chat");

const typeInto = async (ref: React.RefObject<ComposerTiptapEditorRef | null>, text: string) => {
    await waitFor(() => {
        expect(ref.current?.getEditor()).toBeTruthy();
    });
    act(() => {
        ref.current!.getEditor()!.commands.insertContent(text);
    });
};

const opened = (matches: unknown[]) => matches.some((match) => match !== null);

describe("ComposerTiptapEditor suggestions", () => {
    // ProseMirror scrolls the selection into view on every edit; jsdom has no layout for ranges.
    beforeAll(() => {
        const emptyRect = () => new DOMRect();

        Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
        Range.prototype.getBoundingClientRect = emptyRect;
    });

    beforeEach(() => {
        handed.file = [];
        handed.slash = [];
        handed.variable = [];
    });

    it.each(["/", "@", "{{"])("opens a popup for %o when suggestions are on (control)", async (text) => {
        const ref = createRef<ComposerTiptapEditorRef>();

        render(<ComposerTiptapEditor onChange={() => {}} onSubmit={() => {}} ref={ref} value="" />);
        await typeInto(ref, text);

        await waitFor(() => {
            expect(opened(handed.slash) || opened(handed.file) || opened(handed.variable)).toBe(true);
        });
    });

    it("opens the skill list for a $, and puts a command at the start with the caret left where the person types", async () => {
        const ref = createRef<ComposerTiptapEditorRef>();

        render(<ComposerTiptapEditor onChange={() => {}} onSubmit={() => {}} ref={ref} value="" />);
        await typeInto(ref, "check this $rev");
        await waitFor(() => expect(handed.slash.at(-1)).toMatchObject({ command: "skill", query: "rev", startOffset: 11, trigger: "$" }));

        const { from, to } = handed.slash.at(-1) as { from: number; to: number };

        act(() => {
            handed.onReplace(from, to, "");
            handed.onPrepend("/review ");
        });
        await typeInto(ref, "please");

        expect(ref.current!.getEditor()!.getText()).toBe("/review check this please");
    });

    it.each(["/", "@", "{{"])("opens no popup for %o when suggestions are off", async (text) => {
        const ref = createRef<ComposerTiptapEditorRef>();

        render(<ComposerTiptapEditor onChange={() => {}} onSubmit={() => {}} ref={ref} suggestions={false} value="" />);
        await typeInto(ref, text);
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 50);
            });
        });

        expect(opened(handed.slash) || opened(handed.file) || opened(handed.variable)).toBe(false);
    });

    it.each(["/", "@"])("opens no popup for %o in the signed-out composer", async (text) => {
        const view = render(<SignedOutComposer />);

        // Tiptap hangs its editor on the editable element.
        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the editor has no role to query by
        const element = view.container.querySelector(".ProseMirror") as
            | (HTMLElement & { editor?: { commands: { insertContent: (value: string) => boolean } } })
            | null;

        await waitFor(() => {
            expect(element?.editor).toBeTruthy();
        });
        act(() => {
            element!.editor!.commands.insertContent(text);
        });
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 50);
            });
        });

        expect(opened(handed.slash) || opened(handed.file) || opened(handed.variable)).toBe(false);
    });
});

describe("what a menu of the editor does to the claim that the person typed the draft", () => {
    beforeAll(() => {
        Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
        Range.prototype.getBoundingClientRect = () => new DOMRect();
    });

    const pick = async (choose: () => void) => {
        const { useChatUIStore } = await import("@/features/chat/core/stores/chat-ui-store");
        const { isComposerTyped } = await import("@/features/chat/core/utils/draft-origin");
        const ref = createRef<ComposerTiptapEditorRef>();

        useChatUIStore.getState().reset();
        render(<ComposerTiptapEditor onChange={useChatUIStore.getState().editComposerText} onSubmit={() => {}} ref={ref} value="" />);
        await typeInto(ref, "ask /x");
        expect(isComposerTyped()).toBe(true);
        act(choose);

        return { isTyped: isComposerTyped(), text: useChatUIStore.getState().composerText };
    };

    it.each([
        ["a saved prompt or a skill", () => handed.onInsert.slash!(5, 7, "Review the diff"), "ask Review the diff"],
        ["a skill put in front", () => handed.onPrepend("/review "), "/review ask /x"],
        ["a participant's handle", () => handed.onInsert.file!(5, 7, "@anna "), "ask @anna "],
        ["a variable", () => handed.onInsert.variable!(5, 7, "{{name}}"), "ask {{name}}"],
    ])("ends it with %s", async (_name, insert, text) => {
        await expect(pick(insert)).resolves.toEqual({ isTyped: false, text });
    });

    it.each([
        ["an emoji", "🐶"],
        ["the next step of a command", "/prompt "],
        ["nothing in place of the match", ""],
    ])("keeps it with %s", async (_name, replacement) => {
        await expect(pick(() => handed.onReplace(5, 7, replacement))).resolves.toEqual({ isTyped: true, text: `ask ${replacement}` });
    });
});

describe("ComposerTiptapEditor paste", () => {
    const pasteInto = (element: HTMLElement, text: string) => {
        const event = new Event("paste", { bubbles: true, cancelable: true });

        Object.defineProperty(event, "clipboardData", {
            value: { files: [], getData: (type: string) => (type === "text/plain" ? text : ""), items: [], types: ["text/plain"] },
        });
        act(() => {
            element.dispatchEvent(event);
        });
    };

    it.each([
        ["inserts a paste the composer leaves alone", () => {}, "pasted"],
        ["leaves out a paste the composer took (a long text it attaches)", (event: React.ClipboardEvent) => event.preventDefault(), ""],
    ])("%s", async (_label, onPaste, expected) => {
        const ref = createRef<ComposerTiptapEditorRef>();
        const view = render(<ComposerTiptapEditor onChange={() => {}} onPaste={onPaste} onSubmit={() => {}} ref={ref} value="" />);

        await waitFor(() => {
            expect(ref.current?.getEditor()).toBeTruthy();
        });
        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the editor has no role to query by
        pasteInto(view.container.querySelector(".ProseMirror") as HTMLElement, "pasted");

        expect(ref.current!.getEditor()!.getText()).toBe(expected);
    });

    it("no longer vouches for a draft that an undo brought back after a send cleared it", async () => {
        const { useChatUIStore } = await import("@/features/chat/core/stores/chat-ui-store");
        const { isComposerTyped } = await import("@/features/chat/core/utils/draft-origin");
        const ref = createRef<ComposerTiptapEditorRef>();
        const editor = (value: string) => (
            <ComposerTiptapEditor onChange={useChatUIStore.getState().editComposerText} onSubmit={() => {}} ref={ref} value={value} />
        );

        useChatUIStore.getState().setComposerText("from the app");

        const { rerender } = render(editor("from the app"));

        await waitFor(() => expect(ref.current?.getEditor()?.getText()).toBe("from the app"));
        act(() => useChatUIStore.getState().clearComposer());
        // Its own step, as a send some time later is.
        act(() => ref.current!.getEditor()!.view.dispatch(closeHistory(ref.current!.getEditor()!.state.tr)));
        rerender(editor(""));
        expect(isComposerTyped()).toBe(true);

        act(() => {
            ref.current!.getEditor()!.commands.undo();
        });

        expect(ref.current!.getEditor()!.getText()).toBe("from the app");
        expect(isComposerTyped()).toBe(false);
    });

    it("pastes converted text inside a line with its blank lines, as one undo step, and spots Ctrl+Shift+V", async () => {
        const ref = createRef<ComposerTiptapEditorRef>();
        const view = render(<ComposerTiptapEditor onChange={() => {}} onSubmit={() => {}} ref={ref} value="ab" />);

        await waitFor(() => {
            expect(ref.current?.getEditor()?.getText()).toBe("ab");
        });

        const editor = ref.current!.getEditor()!;

        act(() => {
            // The draft was set just before: without a boundary, undo would take it back with the paste.
            editor.view.dispatch(closeHistory(editor.state.tr));
            editor.commands.setTextSelection(2);
            ref.current!.pasteText("- **x**\n\n| a |");
        });

        expect(editor.getText({ blockSeparator: "\n" })).toBe("a- **x**\n\n| a |b");

        act(() => {
            editor.commands.undo();
        });

        expect(editor.getText()).toBe("ab");

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the editor has no role to query by
        const element = view.container.querySelector(".ProseMirror") as HTMLElement;
        const keydown = new KeyboardEvent("keydown", { bubbles: true, ctrlKey: true, key: "V", shiftKey: true });

        act(() => {
            element.dispatchEvent(keydown);
        });

        expect(ref.current!.isPlainPaste({ timeStamp: keydown.timeStamp + 10 })).toBe(true);
        // The next paste is a normal one.
        expect(ref.current!.isPlainPaste({ timeStamp: keydown.timeStamp + 20 })).toBe(false);

        act(() => {
            element.dispatchEvent(keydown);
        });

        expect(ref.current!.isPlainPaste({ timeStamp: keydown.timeStamp + 5000 })).toBe(false);

        // A Cyrillic layout: the same physical key reads as "м".
        const cyrillic = new KeyboardEvent("keydown", { bubbles: true, code: "KeyV", ctrlKey: true, key: "м", shiftKey: true });

        act(() => {
            element.dispatchEvent(cyrillic);
        });

        expect(ref.current!.isPlainPaste({ timeStamp: cyrillic.timeStamp + 10 })).toBe(true);
    });

    it("submits through the latest onSubmit on Enter, not the one the editor was built with", async () => {
        const ref = createRef<ComposerTiptapEditorRef>();
        const first = vi.fn();
        const latest = vi.fn();
        const view = render(<ComposerTiptapEditor onChange={() => {}} onSubmit={first} ref={ref} value="" />);

        view.rerender(<ComposerTiptapEditor onChange={() => {}} onSubmit={latest} ref={ref} value="" />);
        await typeInto(ref, "hello");
        act(() => {
            const editorView = ref.current!.getEditor()!.view;

            editorView.someProp("handleKeyDown", (handle: NonNullable<EditorProps["handleKeyDown"]>) =>
                handle(editorView, new KeyboardEvent("keydown", { key: "Enter" })),
            );
        });

        expect(latest).toHaveBeenCalledOnce();
        expect(first).not.toHaveBeenCalled();
    });
});
