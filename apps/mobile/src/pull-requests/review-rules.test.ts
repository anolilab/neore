import type { PullRequestFile, ReviewThread } from "@neore/backend/source-control/types";
import { describe, expect, it } from "vitest";

import type { PullRequestSnapshot } from "./pull-requests-api";
import type { DraftComment, ReviewDraft } from "./review-api";
import { canCommentOn, fileDiff, stepLine, submitBlock, submitWords } from "./review-rules";
import { reviewText } from "./review-text";
import { pullRequestText } from "./text";

const file: PullRequestFile = {
    additions: 1,
    deletions: 1,
    patch: "@@ -1,2 +1,2 @@\n keep\n-old\n+new",
    patchState: "full",
    path: "a.ts",
    previousPath: null,
    status: "modified",
};

const comment = (overrides: Partial<DraftComment> = {}): DraftComment => {
    return { body: "x", createdAt: 0, id: "d1", line: 2, path: "a.ts", side: "new", startLine: null, ...overrides };
};

const draftOf = (overrides: Partial<ReviewDraft> = {}): ReviewDraft => {
    return { body: "", comments: [comment()], commitId: "h1", id: "r1", revision: 1, submitting: false, updatedAt: 0, verdict: "comment", ...overrides };
};

const thread = (overrides: Partial<ReviewThread> = {}): ReviewThread => {
    return { canResolve: true, canUnresolve: false, comments: [], id: "t1", isOutdated: false, isResolved: false, line: 1, path: "a.ts", side: "new", startLine: null, ...overrides };
};

const idsOf = (cards: ReadonlyArray<{ id: string }>) => cards.map(({ id }) => id);

describe("a file's diff with its comments", () => {
    it("puts a conversation and an own comment under their line, and another file's nowhere", () => {
        const { apart, rows } = fileDiff(file, [thread(), thread({ id: "t2", path: "b.ts" })], draftOf(), "h1");

        const placed = rows.map((row) => [row.key, idsOf(row.threads), idsOf(row.drafts)]);

        expect(placed).toStrictEqual([
            [undefined, [], []],
            ["new:1", ["t1"], []],
            ["old:2", [], []],
            ["new:2", [], ["d1"]],
        ]);
        expect(apart).toStrictEqual({ drafts: [], threads: [] });
    });

    it("loses no comment that has no line here: written on another commit, on the old file, cut off, or outdated", () => {
        const onOldFile = comment({ id: "d2", side: "old" });
        const cutOff = comment({ id: "d3", line: 99 });

        const draft = draftOf({ comments: [comment(), onOldFile, cutOff] });

        expect(fileDiff(file, [thread({ line: null })], draft, "h1").apart).toMatchObject({
            drafts: [{ id: "d2" }, { id: "d3" }],
            threads: [{ id: "t1" }],
        });
        expect(fileDiff(file, [], draftOf({ commitId: "h0" }), "h1").apart.drafts).toHaveLength(1);
        expect(fileDiff({ ...file, patch: null }, [thread()], draftOf(), "h1").apart).toMatchObject({ drafts: [{ id: "d1" }], threads: [{ id: "t1" }] });
    });

    it("steps over lines nothing can be said on, and stays at the ends", () => {
        const { rows } = fileDiff(file, [], null, "h1");

        expect(stepLine(rows, "new:1", 1)).toBe("old:2");
        expect(stepLine(rows, "new:1", -1)).toBe("new:1");
        expect(stepLine(rows, "new:2", 1)).toBe("new:2");
    });
});

describe("whether the review can be written on or submitted", () => {
    const snapshot = { info: { baseSha: "b1", headSha: "h1" } } as PullRequestSnapshot;

    it("takes a new comment only on the commit the draft's comments are on", () => {
        expect(canCommentOn(null, "h1", false)).toBe(true);
        expect(canCommentOn(draftOf(), "h1", false)).toBe(true);
        expect(canCommentOn(draftOf(), "h2", false)).toBe(false);
        expect(canCommentOn(draftOf({ comments: [] }), "h2", false)).toBe(true);
        // Not known yet, being submitted, or over a diff that may be behind.
        expect([canCommentOn(undefined, "h1", false), canCommentOn(draftOf({ submitting: true }), "h1", false), canCommentOn(null, "h1", true)]).toStrictEqual([false, false, false]);
    });

    it.each([
        [undefined, draftOf(), false],
        ["chooseVerdict", null, false],
        ["chooseVerdict", draftOf({ verdict: null }), false],
        ["earlierApproval", draftOf({ comments: [], commitId: "h0", verdict: "approve" }), false],
        ["submitting", draftOf({ submitting: true }), false],
        ["stale", draftOf(), true],
    ])("answers %s", (block, draft, isStale) => {
        expect(submitBlock(snapshot, draft, isStale)).toBe(block);
    });

    it("says an unanswered review may be on the host, and that the draft is kept", () => {
        const words = submitWords({ status: "unconfirmed" }, "Host", reviewText("en"), pullRequestText("en"));

        expect(words).toContain("Look there before you try again");
        expect(words).toContain("Your review is kept.");
    });
});
