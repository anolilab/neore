import { describe, expect, it } from "vitest";

import { composeDiffComments, quoteDiffLines } from "./diff-comments";
import { carriesReviewText, HOST_EVIDENCE_START, QUOTED_REVIEW_START } from "./diff-message-marks";

const RANGE = { from: 1, hunk: "", lineIds: [], quoted: ["+one"], side: "new" as const, to: 1 };
const REVIEW = composeDiffComments([{ id: "1", messageId: "m", path: "a.ts", range: RANGE, text: "Why?" }]);

describe("carriesReviewText", () => {
    it.each([
        ["a review", REVIEW.ok ? REVIEW.text : "", true],
        ["lines asked about", `${quoteDiffLines("a.ts", RANGE)}\n\nWhy?`, true],
        ["lines asked about behind a quote", `> earlier\n\n${quoteDiffLines("a.ts", RANGE)}`, true],
        ["what a prompt quotes from a host", `Corrige les vérifications.\n\n${HOST_EVIDENCE_START}. …`, true],
        ["a selection quoted from such a message", `> ${QUOTED_REVIEW_START}\n> one\n\nWhy?`, true],
        ["the same as the text of its chip", `${QUOTED_REVIEW_START}\none`, true],
        ["an ordinary message", "What did I review? From the diff of your changes I cannot tell.", false],
    ])("tells %s", (_name, text, isOne) => {
        expect(carriesReviewText(text)).toBe(isOne);
    });
});
