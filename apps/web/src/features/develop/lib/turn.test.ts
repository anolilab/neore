import { describe, expect, it } from "vitest";

import type { Standing } from "./readiness";
import type { Turn, TurnInput } from "./turn";
import { turnOf } from "./turn";

const CLEAR: TurnInput = {
    base: "ready",
    can: { agent: true, askForReview: true, merge: true },
    checks: "ready",
    draft: false,
    findings: undefined,
    guide: null,
    hostHolds: false,
    person: { approved: false, asked: false, hasReviewers: true, role: "author" },
    review: { draftHasComments: false },
    reviews: { approvals: 1, changesRequested: 0, standing: "ready" },
    unconfirmed: false,
};

const reviews = (standing: Standing, more: Partial<NonNullable<TurnInput["reviews"]>> = {}) => {
    return { approvals: 0, changesRequested: 0, standing, ...more };
};

const found = (more: Partial<NonNullable<TurnInput["findings"]>> = {}): NonNullable<TurnInput["findings"]> => {
    return { count: 0, mustFix: 0, notRead: false, state: "known", ...more };
};

const headline = (turn: Turn) => turn.headline;

describe("turnOf", () => {
    it.each<[string, Partial<TurnInput>, unknown, unknown]>([
        ["nothing in the way, merge is next", {}, { kind: "clear" }, { kind: "merge" }],
        ["nothing in the way, no merge offered", { can: { agent: true, askForReview: true, merge: false } }, { kind: "clear" }, null],
        ["still reading a row", { checks: "loading" }, { kind: "loading" }, null],
        ["a draft says so, and does nothing", { checks: "blocked", draft: true }, { kind: "draft" }, null],
        [
            "author: failing checks are fixed with an agent first",
            { base: "blocked", checks: "blocked", reviews: reviews("attention") },
            { count: 3, kind: "in_the_way" },
            { kind: "fix_checks" },
        ],
        ["author: conflicts with an agent when checks pass", { base: "blocked" }, { count: 1, kind: "in_the_way" }, { kind: "resolve_conflicts" }],
        [
            "author: no agent, the checks are opened",
            { can: { agent: false, askForReview: true, merge: true }, checks: "blocked" },
            { count: 1, kind: "in_the_way" },
            { kind: "open_checks" },
        ],
        ["author: findings lead to the findings", { findings: found({ count: 4, mustFix: 1 }) }, { count: 1, kind: "in_the_way" }, { kind: "open_findings" }],
        [
            "author: changes requested lead to the review",
            { reviews: reviews("blocked", { changesRequested: 1 }) },
            { count: 1, kind: "in_the_way" },
            { kind: "open_review" },
        ],
        [
            "author: nobody approved an earlier version, so ask for a review",
            { reviews: reviews("attention") },
            { count: 1, kind: "in_the_way" },
            { kind: "ask_review" },
        ],
        ["author: a branch that is behind is counted but has no action", { base: "waiting" }, { count: 1, kind: "in_the_way" }, null],
        ["running checks are waited for, not counted", { checks: "waiting" }, { kind: "waiting", on: ["checks"] }, { kind: "merge_when_ready" }],
        [
            "the host's rules hold it and nobody approved: a review is awaited",
            { hostHolds: true, reviews: reviews("note") },
            { kind: "waiting", on: ["reviewers"] },
            { kind: "merge_when_ready" },
        ],
        [
            "a review is awaited and nobody was asked: ask for one",
            { hostHolds: true, person: { approved: false, asked: false, hasReviewers: false, role: "author" }, reviews: reviews("note") },
            { kind: "waiting", on: ["reviewers"] },
            { kind: "ask_review" },
        ],
        ["the host's rules hold it with approvals in: the host is named", { hostHolds: true }, { kind: "waiting", on: ["host"] }, { kind: "merge_when_ready" }],
        ["a read that failed is not known, never clear", { checks: "unread" }, { kind: "unknown", parts: ["checks"] }, { kind: "read_again" }],
        ["a page the host did not confirm is not known either", { unconfirmed: true }, { kind: "unknown", parts: ["page"] }, { kind: "read_again" }],
        [
            "a failure that is known beats one that is not: it is counted, the rest not",
            { checks: "blocked", reviews: reviews("unread") },
            { count: 1, kind: "in_the_way" },
            { kind: "fix_checks" },
        ],
        [
            "viewer not told: neutral, and the checks are only opened",
            { checks: "blocked", person: { approved: false, asked: false, hasReviewers: true, role: "unknown" } },
            { count: 1, kind: "in_the_way" },
            { kind: "open_checks" },
        ],
        [
            "someone who approved has no action on what is the author's",
            { checks: "blocked", person: { approved: true, asked: true, hasReviewers: true, role: "other" } },
            { count: 1, kind: "in_the_way" },
            { kind: "open_checks" },
        ],
    ])("%s", (_name, change, expectedHeadline, expectedAction) => {
        const turn = turnOf({ ...CLEAR, ...change });

        expect(headline(turn)).toEqual(expectedHeadline);
        expect(turn.action).toEqual(expectedAction);
    });

    describe("a reviewer's turn", () => {
        const reviewer: Partial<TurnInput> = { person: { approved: false, asked: true, hasReviewers: true, role: "other" }, reviews: reviews("note") };

        it.each<[string, Partial<TurnInput>, unknown, unknown, unknown]>([
            ["no guide: read the files", {}, { kind: "read_files" }, "finish_review", { asked: true, kind: "your_review" }],
            [
                "a guide whose reading is not told: read the guide",
                { guide: { next: null, read: null, steps: 6 } },
                { kind: "read_guide" },
                "finish_review",
                undefined,
            ],
            [
                "a guide half read: go on with the next step",
                { guide: { next: 2, read: 1, steps: 6 } },
                { kind: "guide_step", step: 2 },
                "finish_review",
                undefined,
            ],
            ["a guide read to its end: finish", { guide: { next: null, read: 6, steps: 6 } }, { kind: "finish_review" }, null, undefined],
            [
                "a draft with comments: finish",
                { guide: { next: 2, read: 1, steps: 6 }, review: { draftHasComments: true } },
                { kind: "finish_review" },
                null,
                undefined,
            ],
        ])("%s", (_name, change, action, quiet, expectedHeadline) => {
            const turn = turnOf({ ...CLEAR, ...reviewer, ...change });

            expect(turn.action).toEqual(action);
            expect(turn.quiet).toBe(quiet);
            expect(headline(turn)).toEqual(expectedHeadline ?? { asked: true, kind: "your_review" });
        });

        it("says when the person was not asked, and whose the other things in the way are", () => {
            const turn = turnOf({
                ...CLEAR,
                ...reviewer,
                checks: "blocked",
                findings: found({ count: 2 }),
                person: { approved: false, asked: false, hasReviewers: true, role: "other" },
            });

            expect(turn.headline).toEqual({ asked: false, kind: "your_review" });
            expect(turn.others).toEqual({ allAuthor: true, count: 2 });
        });

        it("does not repeat a missing approval as a note", () => {
            expect(turnOf({ ...CLEAR, ...reviewer }).notes).toEqual([]);
        });

        it("waits while a row is read, whoever the person is", () => {
            expect(turnOf({ ...CLEAR, ...reviewer, checks: "loading" }).headline).toEqual({ kind: "loading" });
        });
    });

    it("lists only what is in the way, and what is fine apart", () => {
        const turn = turnOf({ ...CLEAR, base: "blocked", checks: "ready", reviews: reviews("note") });

        expect(turn.rows.map((row) => row.kind)).toEqual(["base"]);
        expect(turn.fine).toEqual(["checks"]);
        expect(turn.notes).toEqual(["reviews"]);
    });

    it("leads a findings row to findings, a reviews row to the files", () => {
        const turn = turnOf({ ...CLEAR, findings: found({ count: 1 }), reviews: reviews("attention") });

        expect(turn.rows.map((row) => [row.kind, row.target])).toEqual([
            ["findings", "findings"],
            ["reviews", "files"],
        ]);
    });

    describe("the findings row counts what Neore found and the threads and comments left open, once", () => {
        it.each<[string, Partial<NonNullable<TurnInput["findings"]>>, string]>([
            ["nothing open, all read", {}, "ready"],
            ["nothing open, but Neore has not read the change", { notRead: true }, "note"],
            ["some open", { count: 3 }, "attention"],
            ["some open, one of them must be fixed", { count: 3, mustFix: 1 }, "blocked"],
            ["at least some open, a source was cut", { count: 2, state: "at_least" }, "attention"],
            ["a source could not be read and nothing is found", { state: "unknown" }, "unread"],
        ])("%s", (_name, more, standing) => {
            const turn = turnOf({ ...CLEAR, findings: found(more) });
            const shown = turn.rows.find((entry) => entry.kind === "findings")?.standing;
            const quiet = turn.fine.includes("findings") ? "ready" : "note";

            expect(shown ?? quiet).toBe(standing);
        });

        it("does not let the reviews row speak of threads: changes asked for is the author's, nothing else is", () => {
            const turn = turnOf({ ...CLEAR, reviews: reviews("attention") });

            expect(turn.rows.find((row) => row.kind === "reviews")?.owner).toBe("reviewers");
        });

        it("waits while the findings are read", () => {
            expect(turnOf({ ...CLEAR, findings: found({ state: "loading" }) }).headline).toEqual({ kind: "loading" });
        });

        it("holds the merge back for a must-fix one and for nothing Neore has not read", () => {
            expect(turnOf({ ...CLEAR, findings: found({ count: 1, mustFix: 1 }) }).headline).toEqual({ count: 1, kind: "in_the_way" });
            expect(turnOf({ ...CLEAR, findings: found({ notRead: true }) }).headline).toEqual({ kind: "clear" });
            expect(turnOf({ ...CLEAR, findings: found({ state: "unknown" }) }).headline).toEqual({ kind: "unknown", parts: ["findings"] });
        });
    });
});
