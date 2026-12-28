import { describe, expect, it } from "vitest";

import { codePointBoundary, cutText } from "./cut-text";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

describe("cutText", () => {
    it("keeps text that fits, and cuts plain text at the limit", () => {
        expect(cutText("abc", 3)).toBe("abc");
        expect(cutText("abcdef", 3)).toBe("abc");
    });

    it("drops an emoji whole instead of keeping half of it", () => {
        // "ab" + U+1F600 is four UTF-16 units: a cut at three would keep only its high half.
        expect(cutText("ab😀cd", 3)).toBe("ab");
        expect(cutText("ab😀cd", 4)).toBe("ab😀");
    });

    it("never leaves a lone surrogate", () => {
        const cut = cutText("😀😀😀", 5);

        expect(cut).toBe("😀😀");
        expect(cut).not.toMatch(LONE_SURROGATE);
    });
});

describe("codePointBoundary", () => {
    it("moves a cut's end back before a pair, and a cut's start past it", () => {
        expect(codePointBoundary("ab😀cd", 3, "end")).toBe(2);
        expect(codePointBoundary("ab😀cd", 3, "start")).toBe(4);
        expect(codePointBoundary("abcd", 2, "end")).toBe(2);
    });
});
