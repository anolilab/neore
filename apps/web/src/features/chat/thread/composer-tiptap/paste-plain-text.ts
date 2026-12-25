import { secretTokenParts } from "@neore/ai/utils";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Node, Schema } from "@tiptap/pm/model";
import { Fragment, Slice } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import { TextSelection } from "@tiptap/pm/state";

const LINE_BREAK = /\r\n?|\n/;

/** A line of a paste as the editor's nodes: text, with a chip for each token of a held secret (`extensions/secret-chip.ts`). */
const lineNodes = (schema: Schema, line: string): Node[] => {
    const chip = schema.nodes.secretChip;

    if (!chip) {
        return line === "" ? [] : [schema.text(line)];
    }

    // In the order they stand in the line; a secret named twice is two chips.
    return secretTokenParts(line).flatMap(([text, id]) => [...(text === "" ? [] : [schema.text(text)]), ...(id === undefined ? [] : [chip.create({ id })])]);
};

/** `text` as a paste of it: a paragraph a line, open at both ends, so it joins the text around the caret. Every line is kept. */
export const linesSlice = (schema: Schema, text: string): Slice => {
    const paragraphs = text.split(LINE_BREAK).map((line) => schema.nodes.paragraph?.create(null, lineNodes(schema, line)));

    return new Slice(Fragment.from(paragraphs.filter((paragraph) => paragraph !== undefined)), 1, 1);
};

/**
 * A copy from the composer puts one line break between its lines in `text/plain`, as the draft has them. With the
 * editor's default blank line, a cut and paste inside the draft (pasted line by line) would add an empty line each time.
 */
export const composerCoreExtensionOptions = { clipboardTextSerializer: { blockSeparator: "\n" } };

/**
 * The paste the editor would make of `text/plain`, but with every line kept: its own parser merges blank lines. With
 * `at` (a paste that waited for its conversion) it replaces the selection of `at`, and only while the text is unchanged
 * since: after an edit that selection is gone and the current one is the user's newer choice, so it returns false and
 * the caller places the text itself.
 */
export const pastePlainText = (editor: Editor, text: string, at?: EditorState): boolean => {
    const { schema, tr } = editor.state;

    // A disabled composer takes no paste, as the editor's own paste path refuses a view that is not editable.
    if (!editor.isEditable) {
        return false;
    }

    if (at) {
        if (at.doc !== tr.doc) {
            return false;
        }

        tr.setSelection(at.selection);
    }

    const slice = linesSlice(schema, text);

    // Its own undo step: a paste that finishes right after typing next to it would otherwise undo with that typing.
    editor.view.dispatch(closeHistory(tr).replaceSelection(slice).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));

    return true;
};

/**
 * `text` at the document's end as if typed there: its first line ends the last block, each line after it is a paragraph
 * of its own, and the blocks before are untouched, so a quote chip stays a chip where rebuilding the draft from its text
 * would turn it into plain text. After a block that is not text (a quote chip, whose text ends its line) the block's end
 * is the first line's break, and a first line with text is a paragraph of its own. False when the editor cannot take it.
 * Its own undo step, with the caret after the pasted text.
 */
export const appendPlainText = (editor: Editor, text: string): boolean => {
    const { schema, tr } = editor.state;
    const { paragraph } = schema.nodes;

    if (!paragraph || !editor.isEditable) {
        return false;
    }

    const [first = "", ...rest] = text.split(LINE_BREAK);

    if (tr.doc.lastChild?.isTextblock) {
        if (first !== "") {
            tr.insert(tr.doc.content.size - 1, lineNodes(schema, first));
        }
    } else if (first !== "") {
        rest.unshift(first);
    }

    const paragraphs = rest.map((line: string) => paragraph.create(null, lineNodes(schema, line)));

    tr.insert(tr.doc.content.size, paragraphs);

    // The caret follows the paste, as after one at the caret: the next keystroke goes after the pasted text.
    editor.view.dispatch(closeHistory(tr).setSelection(TextSelection.atEnd(tr.doc)).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));

    return true;
};
