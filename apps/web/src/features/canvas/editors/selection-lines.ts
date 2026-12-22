import type { EditorState } from "@uiw/react-codemirror";

/** The lines a selection touches, whole: `startLine` and `endLine` are 1-based, as the editor's gutter numbers them. */
export interface LineSelection {
    endLine: number;
    startLine: number;

    /**
     * The text of those lines, joined by line breaks. Absent when it is longer than `maxChars`: such a selection is read no further,
     * so selecting a whole large file costs nothing.
     */
    text: string | undefined;
}

/**
 * The lines the main selection touches, or null for a caret. A selection that ends at the very start of a line does not take that
 * line in: dragging down to the next line's edge selects the lines above it, as the person sees it. The first and last lines are taken
 * whole even when the selection starts or ends inside them, so a quote of "lines 12-18" is those lines and no fragment of them.
 */
export const selectedLines = (state: EditorState, maxChars: number): LineSelection | null => {
    const { from, to } = state.selection.main;

    if (from === to) {
        return null;
    }

    const { doc } = state;
    const first = doc.lineAt(from);
    const last = doc.lineAt(to > from && doc.lineAt(to).from === to ? to - 1 : to);

    return {
        endLine: last.number,
        startLine: first.number,
        text: last.to - first.from > maxChars ? undefined : doc.sliceString(first.from, last.to),
    };
};
