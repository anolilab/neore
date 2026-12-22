import { EditorSelection, EditorState } from "@uiw/react-codemirror";
import { describe, expect, it } from "vitest";

import { selectedLines } from "./selection-lines";

const DOC = ["one", "two", "three", "four"].join("\n");
const MAX = 8192;

/** The lines selected between two offsets of `DOC`. */
const select = (anchor: number, head: number, doc = DOC) => selectedLines(EditorState.create({ doc, selection: EditorSelection.single(anchor, head) }), MAX);

describe("selectedLines", () => {
    it("is null for a caret", () => {
        expect(select(5, 5)).toBeNull();
    });

    it("takes the first and last lines whole when the selection starts and ends inside them", () => {
        // From inside "two" to inside "three".
        expect(select(5, 11)).toEqual({ endLine: 3, startLine: 2, text: "two\nthree" });
    });

    it("reads a backward selection the same as a forward one", () => {
        expect(select(11, 5)).toEqual(select(5, 11));
    });

    it("is one line when the selection stays inside it", () => {
        expect(select(5, 7)).toEqual({ endLine: 2, startLine: 2, text: "two" });
    });

    it("does not take in a line the selection only reaches the start of", () => {
        // From the start of "two" to the start of "three": the line break after "two" is selected, "three" is not.
        expect(select(4, 8)).toEqual({ endLine: 2, startLine: 2, text: "two" });
    });

    it("leaves the text out of a selection longer than the cap, so a whole large file is not read", () => {
        const long = `${"x".repeat(MAX + 1)}\nnext`;

        expect(select(0, long.length, long)).toEqual({ endLine: 2, startLine: 1, text: undefined });
        expect(select(0, 3, long)?.text).toBeUndefined();
    });
});
