import { describe, expect, it } from "vitest";

import type { DiffComment, DiffLineRange } from "./diff-comments";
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
        expect(draftFromSent(parsed?.comments ?? [], [{ id: "reply-1", patch: PATCH, paths: ["src/a.ts", "docs/notes (draft).md"] }])).toEqual(
            [added, removed, wholeFile].map((entry) => withoutIds(entry)),
        );
    });

    it("keeps the quote as it was sent when the reply's diff is gone", () => {
        const [draft] = draftFromSent(parseDiffComments(sent([added]))?.comments ?? [], [{ id: "reply-1", paths: ["src/a.ts"] }]);

        expect(draft?.range).toMatchObject({ from: 2, lineIds: [], quoted: ["+const b = 3;", "+const c = 4;"], side: "new", to: 3 });
    });

    it("fills a quote that was cut to fit up again from the diff", () => {
        const body = Array.from({ length: 2000 }, (_, index) => `+line ${String(index + 1)} ${"x".repeat(20)}`);
        const patch = ["--- a/big.ts", "+++ b/big.ts", "@@ -0,0 +1,2000 @@", ...body].join("\n");
        const big = comment({ path: "big.ts", range: rangeOf((parsePatchFiles(patch)[0]?.lines ?? []).filter((line) => line.selectable)) });
        const parsed = parseDiffComments(sent([big]));

        expect(parsed?.isShortened).toBe(true);
        expect(draftFromSent(parsed?.comments ?? [], [{ id: "reply-1", patch, paths: ["big.ts"] }])[0]?.range?.quoted).toEqual(body);
    });

    it("fills a cut quote up with its removed lines too, and never from a diff that has other lines there", () => {
        const body = Array.from({ length: 1000 }, (_, index) => [
            `-old ${String(index + 1)} ${"x".repeat(20)}`,
            `+new ${String(index + 1)} ${"x".repeat(20)}`,
        ]).flat();
        const patchOf = (changed: string[]) => ["--- a/big.ts", "+++ b/big.ts", "@@ -1,1000 +1,1000 @@", ...changed].join("\n");
        const patch = patchOf(body);
        const big = comment({ path: "big.ts", range: rangeOf((parsePatchFiles(patch)[0]?.lines ?? []).filter((line) => line.selectable)) });
        const { comments = [] } = parseDiffComments(sent([big])) ?? {};
        const later = { id: "reply-2", patch: patchOf(body.map((line) => line.replace("x", "y"))), paths: ["big.ts"] };

        // The later reply changed the same lines to something else: the review was of the one before it.
        expect(draftFromSent(comments, [later, { id: "reply-1", patch, paths: ["big.ts"] }])[0]).toMatchObject({
            messageId: "reply-1",
            range: { quoted: body },
        });

        const [kept] = draftFromSent(comments, [later]);

        expect(kept).toMatchObject({ messageId: "reply-2", range: { lineIds: [] } });
        expect(kept?.range?.quoted).toEqual(comments[0]?.range?.quoted);
    });

    it("marks the last lines of a file again when git's lines for the next one follow, and keeps a quote that ran on into those as it was sent", () => {
        const next = ["diff --git a/b.ts b/b.ts", "index 111..222 100644"];
        const patch = [PATCH, ...next, "--- a/b.ts", "+++ b/b.ts", "@@ -1 +1 @@", "-x", "+y"].join("\n");
        const last = comment({ range: rangeOf(lines.slice(3)) });
        const runOn = comment({ id: "2", range: { ...(last.range as DiffLineRange), quoted: [...(last.range?.quoted ?? []), ...next], to: 6 } });
        const drafts = draftFromSent(parseDiffComments(sent([last, runOn]))?.comments ?? [], [{ id: "reply-1", patch, paths: ["src/a.ts"] }]);

        expect(drafts[0]).toEqual(withoutIds(last));
        expect(drafts[1]).toEqual(withoutIds({ ...runOn, range: { ...(runOn.range as DiffLineRange), lineIds: [] } }));
    });

    it("puts each comment on the reply it was made on", () => {
        const { comments = [] } = parseDiffComments(sent([added, comment({ path: "b.ts", text: "And this" })])) ?? {};
        const replies = [
            { id: "reply-2", paths: ["b.ts"] },
            { id: "reply-1", patch: PATCH, paths: ["src/a.ts"] },
        ];

        expect(draftFromSent(comments, replies).map((entry) => entry.messageId)).toEqual(["reply-1", "reply-2"]);
    });

    it.each([
        ["an ordinary message", "Please fix the tests"],
        ["a message that only starts like one", "I reviewed the changes you made and have 2 comments on the diff. Please address each one.\n\nThanks!"],
        ["a review message with words added after it was made", `${sent([removed]).replace("Comment 1", "Look:\n\nComment 1")}`],
    ])("does not take %s for one", (_label, text) => {
        expect(parseDiffComments(text)).toBeUndefined();
    });
});
