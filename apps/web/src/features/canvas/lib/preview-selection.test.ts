import { describe, expect, it } from "vitest";

import { acceptPreviewSelection, parsePreviewSelection } from "./preview-selection";
import { PREVIEW_MESSAGE_SOURCE, PREVIEW_SELECTION_MAX_LENGTH } from "./preview-srcdoc";

const selection = (text: unknown, overrides: Record<string, unknown> = {}) => {
    return { source: PREVIEW_MESSAGE_SOURCE, text, type: "selection", ...overrides };
};

describe(parsePreviewSelection, () => {
    it("takes plain text, without control and hidden characters", () => {
        expect(parsePreviewSelection(selection(" Total\u{0}: 4\u{200B}2\u{7} "))).toEqual({ isTooLong: false, text: "Total: 42" });
    });

    it("reads an empty selection, or one of hidden characters only, as nothing selected", () => {
        expect(parsePreviewSelection(selection(""))).toBeNull();
        expect(parsePreviewSelection(selection("\u{200B}\u{200B}"))).toBeNull();
    });

    it("refuses a selection over the limit without keeping any of it", () => {
        const longest = "a".repeat(PREVIEW_SELECTION_MAX_LENGTH);

        expect(parsePreviewSelection(selection(`${longest}a`))).toEqual({ isTooLong: true, text: "" });
        expect(parsePreviewSelection(selection(longest))?.isTooLong).toBe(false);
    });

    it.each([null, "selection", selection(42), selection({ toString: () => "x" }), selection("x", { source: "other" }), selection("x", { type: "reply" })])(
        "ignores a message that is not a selection (%j)",
        (data) => {
            expect(parsePreviewSelection(data)).toBeUndefined();
        },
    );
});

describe(acceptPreviewSelection, () => {
    const data = selection("Total");

    it("takes it only from the frame on screen while the focus is in it", () => {
        expect(acceptPreviewSelection({ data, frameKey: 1, isFocused: true, visibleKey: 1 })?.text).toBe("Total");
        expect(acceptPreviewSelection({ data, frameKey: 2, isFocused: true, visibleKey: 1 })).toBeUndefined();
        expect(acceptPreviewSelection({ data, frameKey: 1, isFocused: false, visibleKey: 1 })).toBeUndefined();
        // A selection that is gone must not stay quotable because the person has moved on to the app.
        expect(acceptPreviewSelection({ data: selection(""), frameKey: 1, isFocused: false, visibleKey: 1 })).toBeNull();
    });
});
