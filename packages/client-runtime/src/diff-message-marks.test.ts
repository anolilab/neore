import { describe, expect, it } from "vitest";

import { composeDiffComments, quoteDiffLines } from "./diff-comments";
import { carriesDiffLines } from "./diff-message-marks";

const RANGE = { from: 1, hunk: "", lineIds: [], quoted: ["+one"], side: "new" as const, to: 1 };
const REVIEW = composeDiffComments([{ id: "1", messageId: "m", path: "a.ts", range: RANGE, text: "Why?" }]);

describe("carriesDiffLines", () => {
    it.each([
        ["a review", REVIEW.ok ? REVIEW.text : "", true],
        ["lines asked about", `${quoteDiffLines("a.ts", RANGE)}\n\nWhy?`, true],
        ["lines asked about behind a quote", `> earlier\n\n${quoteDiffLines("a.ts", RANGE)}`, true],
        ["an ordinary message", "What did I review? From the diff of your changes I cannot tell.", false],
    ])("tells %s", (_name, text, isOne) => {
        expect(carriesDiffLines(text)).toBe(isOne);
    });
});
