/**
 * Dictation (Windows voice typing) shortens the text in the page before ProseMirror has read the edit, and a send focuses the REAL
 * composer in that moment: ProseMirror then sets the caret by its own, longer text. The browser refuses a caret past the end of a node
 * (`IndexSizeError`), which took the whole app down (pingdotgg/t3code#65817). `patches/prosemirror-view@1.44.4.patch` keeps it inside.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { Selection, TextSelection } from "@tiptap/pm/state";
import { createRef } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { ComposerTiptapEditorRef } from "./composer-tiptap-editor";

const kit = await vi.hoisted(async () => await import("./composer-tiptap-editor-test-kit"));

vi.mock("@lingui/react/macro", () => kit.lingui);
vi.mock("@/features/auth/hooks/use-user-settings", () => kit.noUserSettings);
vi.mock("@/features/chat/core/hooks/use-favorite-models", () => kit.noFavoriteModels);
vi.mock("@/hooks/use-feature-flagged-models", () => kit.noFlaggedModels);
vi.mock("@lingui/core/macro", () => kit.linguiCore);
vi.mock("./slash-command-popup", () => kit.noPopup);
vi.mock("./file-mention-popup", () => kit.noPopup);
vi.mock("./use-mention-prefetch", () => kit.noMentionPrefetch);
vi.mock("./variable-autocomplete-popup", () => kit.noPopup);

const { ComposerTiptapEditor } = await import("./composer-tiptap-editor");

const requestCompletion = async () => null;

describe("ComposerTiptapEditor while a dictated edit is unread", () => {
    beforeAll(() => {
        Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
        Range.prototype.getBoundingClientRect = () => new DOMRect();
    });

    const mount = async (value: string) => {
        const ref = createRef<ComposerTiptapEditorRef>();

        render(<ComposerTiptapEditor onChange={() => {}} onSubmit={() => {}} ref={ref} requestCompletion={requestCompletion} value={value} />);
        await waitFor(() => {
            expect(ref.current?.getEditor()).toBeTruthy();
        });

        const editor = ref.current?.getEditor();

        if (!editor) {
            throw new Error("the composer editor did not mount");
        }

        // eslint-disable-next-line testing-library/no-node-access -- the text node itself is what the browser shortens
        const text = editor.view.dom.querySelector("p")?.firstChild;

        if (!(text instanceof Text)) {
            throw new TypeError("the composer holds no text");
        }

        act(() => {
            screen.getByRole("textbox").focus();
            editor.view.dispatch(editor.state.tr.setSelection(Selection.atStart(editor.state.doc)));
        });

        return { editor, text };
    };

    it("keeps the caret in the shorter text when it is focused at the end, and then reads the edit", async () => {
        const { editor, text } = await mount("hello send");

        act(() => {
            // The spoken command is taken back out of the page; ProseMirror hears of it only after this task.
            text.data = "hello";

            expect(() => editor.commands.focus("end")).not.toThrow();
        });

        expect(globalThis.getSelection()?.focusOffset).toBeLessThanOrEqual(5);

        await waitFor(() => {
            expect(editor.state.doc.textContent).toBe("hello");
        });
    });

    it("does the same for a selection that reaches past the shorter text", async () => {
        const { editor, text } = await mount("hello send");

        act(() => {
            text.data = "hello";

            expect(() => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 8, 11)))).not.toThrow();
        });
        // What ProseMirror makes of a deletion under a selection is its own; the page and the document have to agree on it.
        await waitFor(() => {
            expect(editor.state.doc.textContent).not.toBe("hello send");
        });
        expect(editor.view.dom.textContent).toBe(editor.state.doc.textContent);
    });

    it("scrolls to a caret in text that was taken out whole", async () => {
        const { editor, text } = await mount("send");

        act(() => {
            text.data = "";

            expect(() => editor.view.dispatch(editor.state.tr.setSelection(Selection.atEnd(editor.state.doc)).scrollIntoView())).not.toThrow();
            expect(() => editor.view.coordsAtPos(3)).not.toThrow();
        });
        await waitFor(() => {
            expect(editor.state.doc.textContent).toBe("");
        });
    });

    it("still puts the caret where it was asked to in text that is as long as it reads", async () => {
        const { editor } = await mount("hello send");

        act(() => {
            editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4)));
        });

        expect(globalThis.getSelection()?.focusOffset).toBe(3);
    });
});
