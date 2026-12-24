import { describe, expect, it } from "vitest";

import type { DiffComment } from "./diff-comments";
import { composeDiffComments, parsePatchFiles, rangeOf } from "./diff-comments";
import { draftFromSent, parseDiffComments } from "./parse-diff-comments";

const PATCH = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,4 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
    " export { a };",
].join("\n");

const [FILE] = parsePatchFiles(PATCH);
const lines = (FILE?.lines ?? []).filter((line) => line.selectable);

const comment = (fields: Partial<DiffComment>): DiffComment => {
    return { id: "1", messageId: "reply-1", path: "src/a.ts", text: "Why?", ...fields };
};

const added = comment({ range: rangeOf(lines.slice(2, 4)), text: "Name these.\n\nBoth of them." });
const removed = comment({ id: "2", range: rangeOf(lines.slice(1, 2)), text: "Keep this one" });
const wholeFile = comment({ id: "3", path: "docs/notes (draft).md", text: "Comment 9 on nothing:\nmore" });

const sent = (comments: DiffComment[]): string => {
    const composed = composeDiffComments(comments);

    return composed.ok ? composed.text : "";
};

const withoutIds = ({ id: _id, ...rest }: DiffComment): Omit<DiffComment, "id"> => rest;

describe("parseDiffComments", () => {
    it("gives back the comments of a review message, marked on the reply's diff again", () => {
        const parsed = parseDiffComments(sent([added, removed, wholeFile]));

        expect(parsed?.isShortened).toBe(false);
        expect(draftFromSent(parsed?.comments ?? [], { id: "reply-1", patch: PATCH })).toEqual([added, removed, wholeFile].map((entry) => withoutIds(entry)));
    });

    it("keeps the quote as it was sent when the reply's diff is gone", () => {
        const [draft] = draftFromSent(parseDiffComments(sent([added]))?.comments ?? [], undefined);

        expect(draft?.range).toMatchObject({ from: 2, lineIds: [], quoted: ["+const b = 3;", "+const c = 4;"], side: "new", to: 3 });
    });

    it("fills a quote that was cut to fit up again from the diff", () => {
        const body = Array.from({ length: 2000 }, (_, index) => `+line ${String(index + 1)} ${"x".repeat(20)}`);
        const patch = ["--- a/big.ts", "+++ b/big.ts", "@@ -0,0 +1,2000 @@", ...body].join("\n");
        const big = comment({ path: "big.ts", range: rangeOf((parsePatchFiles(patch)[0]?.lines ?? []).filter((line) => line.selectable)) });
        const parsed = parseDiffComments(sent([big]));

        expect(parsed?.isShortened).toBe(true);
        expect(draftFromSent(parsed?.comments ?? [], { id: "reply-1", patch })[0]?.range?.quoted).toEqual(body);
    });

    it.each([
        ["an ordinary message", "Please fix the tests"],
        ["a message that only starts like one", "I reviewed the changes you made and have 2 comments on the diff. Please address each one.\n\nThanks!"],
        ["a review message with words added after it was made", `${sent([removed]).replace("Comment 1", "Look:\n\nComment 1")}`],
    ])("does not take %s for one", (_label, text) => {
        expect(parseDiffComments(text)).toBeUndefined();
    });
});
