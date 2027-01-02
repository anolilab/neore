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
    person: { approved: false, asked: false, hasReviewers: true, role: "author", verdict: null },
    review: { draftHasComments: false },
    reviews: { approvals: 1, changesRequested: 0, standing: "ready" },
    unconfirmed: false,
};

const reviews = (standing: Standing, more: Partial<NonNullable<TurnInput["reviews"]>> = {}) => {
    return { approvals: 0, changesRequested: 0, standing, ...more };
};

const found = (more: Partial<NonNullable<TurnInput["findings"]>> = {}): NonNullable<TurnInput["findings"]> => {
    return { count: 0, mustFix: 0, readInFull: true, state: "known", ...more };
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
            { count: 2, kind: "in_the_way" },
            { kind: "fix_checks" },
        ],
        ["author: conflicts with an agent when checks pass", { base: "blocked" }, { count: 1, kind: "in_the_way" }, { kind: "resolve_conflicts" }],
        [
            "author: what is worth a look is not counted with what is in the way",
            { checks: "blocked", findings: found({ count: 2 }), reviews: reviews("attention") },
            { count: 1, kind: "in_the_way" },
            { kind: "fix_checks" },
        ],
        [
            "author: findings that are not must-fix are not opened as the next action",
            { base: "blocked", findings: found({ count: 2 }) },
            { count: 1, kind: "in_the_way" },
            { kind: "resolve_conflicts" },
        ],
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
            "author: an approval of an earlier version is worth a look, and the merge stays next",
            { reviews: reviews("attention") },
            { count: 1, kind: "worth_a_look" },
            { kind: "merge" },
        ],
        [
            "author: a branch a few commits behind is worth a look, and the merge stays next",
            { base: "attention" },
            { count: 1, kind: "worth_a_look" },
            { kind: "merge" },
        ],
        [
            "author: open comments that are not must-fix are worth a look, and the merge stays next",
            { findings: found({ count: 4 }) },
            { count: 1, kind: "worth_a_look" },
            { kind: "merge" },
        ],
        [
            "author: what is worth a look leaves no merge where the host offers none",
            { can: { agent: true, askForReview: true, merge: false }, reviews: reviews("attention") },
            { count: 1, kind: "worth_a_look" },
            null,
        ],
        ["author: a branch that is behind is counted but has no action", { base: "waiting" }, { count: 1, kind: "in_the_way" }, null],
        [
            "running checks are waited for, not counted",
            { checks: "waiting" },
            { kind: "waiting", on: ["checks"], unapproved: false },
            { kind: "merge_when_ready" },
        ],
        [
            "the host's rules hold it and nobody approved: the rules are named, not a review",
            { hostHolds: true, reviews: reviews("note") },
            { kind: "waiting", on: ["host"], unapproved: true },
            { kind: "merge_when_ready" },
        ],
        [
            "the host's rules hold it, nobody approved and nobody was asked: ask for a review",
            { hostHolds: true, person: { approved: false, asked: false, hasReviewers: false, role: "author", verdict: null }, reviews: reviews("note") },
            { kind: "waiting", on: ["host"], unapproved: true },
            { kind: "ask_review" },
        ],
        [
            "the host's rules hold it and an earlier commit was approved: nobody-approved is not said",
            { hostHolds: true, reviews: reviews("attention") },
            { kind: "waiting", on: ["host"], unapproved: false },
            { kind: "merge_when_ready" },
        ],
        [
            "a branch the host wants updated is in the way with no action, and a fine findings row is not opened",
            { base: "waiting", findings: found() },
            { count: 1, kind: "in_the_way" },
            null,
        ],
        [
            "the host's rules hold it with approvals in: the host is named",
            { hostHolds: true },
            { kind: "waiting", on: ["host"], unapproved: false },
            { kind: "merge_when_ready" },
        ],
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
            { checks: "blocked", person: { approved: false, asked: false, hasReviewers: true, role: "unknown", verdict: null } },
            { count: 1, kind: "in_the_way" },
            { kind: "open_checks" },
        ],
        [
            "someone who approved has no action on what is the author's",
            { checks: "blocked", person: { approved: true, asked: true, hasReviewers: true, role: "other", verdict: "approved" } },
            { count: 1, kind: "in_the_way" },
            { kind: "open_checks" },
        ],
    ])("%s", (_name, change, expectedHeadline, expectedAction) => {
        const turn = turnOf({ ...CLEAR, ...change });

        expect(headline(turn)).toEqual(expectedHeadline);
        expect(turn.action).toEqual(expectedAction);
    });

    describe("a reviewer's turn", () => {
        const reviewer: Partial<TurnInput> = {
            person: { approved: false, asked: true, hasReviewers: true, role: "other", verdict: "none" },
            reviews: reviews("note"),
        };

        it.each<[string, Partial<TurnInput>, unknown, unknown, unknown]>([
            ["no guide: read the files", {}, { kind: "read_files" }, "finish_review", { asked: true, kind: "your_review", verdict: "none" }],
            ["a guide not started: start with step 1", { guide: { next: 1, read: 0, steps: 6 } }, { kind: "guide_step", step: 1 }, "finish_review", undefined],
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
            expect(headline(turn)).toEqual(expectedHeadline ?? { asked: true, kind: "your_review", verdict: "none" });
        });

        it("says when the person was not asked, and whose the other things in the way are", () => {
            const turn = turnOf({
                ...CLEAR,
                ...reviewer,
                checks: "blocked",
                findings: found({ count: 2, mustFix: 1 }),
                person: { approved: false, asked: false, hasReviewers: true, role: "other", verdict: "none" },
            });

            expect(turn.headline).toEqual({ asked: false, kind: "your_review", verdict: "none" });
            expect(turn.others).toEqual({ allAuthor: true, count: 2 });
        });

        it("after asking for changes on this version it is the author's turn, with nothing filled for the reader", () => {
            const turn = turnOf({
                ...CLEAR,
                ...reviewer,
                person: { approved: false, asked: true, hasReviewers: true, role: "other", verdict: "changes_requested" },
                reviews: reviews("blocked", { changesRequested: 1 }),
            });

            expect(turn.headline).toEqual({ kind: "changes_asked" });
            expect(turn.action).toBeNull();
            expect(turn.quiet).toBeNull();
        });

        it("after asking for changes, a review half written is still left to the reader", () => {
            const turn = turnOf({
                ...CLEAR,
                ...reviewer,
                person: { approved: false, asked: true, hasReviewers: true, role: "other", verdict: "changes_requested" },
                review: { draftHasComments: true },
                reviews: reviews("blocked", { changesRequested: 1 }),
            });

            expect(turn.headline).toEqual({ kind: "changes_asked" });
            expect(turn.action).toEqual({ kind: "finish_review" });
        });

        it.each(["earlier_approval", "earlier_changes_requested", "unknown"] as const)("says that the verdict of %s is not one for this version", (verdict) => {
            const turn = turnOf({ ...CLEAR, ...reviewer, person: { approved: false, asked: true, hasReviewers: true, role: "other", verdict } });

            expect(turn.headline).toEqual({ asked: true, kind: "your_review", verdict });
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

    describe("the findings row counts what Neore found and the threads and comments left open, once", () => {
        it.each<[string, Partial<NonNullable<TurnInput["findings"]>>, string]>([
            ["nothing open, all read", {}, "ready"],
            ["nothing open, but Neore has not read the change", { readInFull: false }, "note"],
            ["some open", { count: 3 }, "attention"],
            ["some open, one of them must be fixed", { count: 3, mustFix: 1 }, "blocked"],
            ["at least some open, a source was cut or failed", { count: 2, state: "at_least" }, "unread"],
            ["at least some open and one of them must be fixed", { count: 2, mustFix: 1, state: "at_least" }, "blocked"],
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
            expect(turnOf({ ...CLEAR, findings: found({ readInFull: false }) }).headline).toEqual({ kind: "clear" });
            expect(turnOf({ ...CLEAR, findings: found({ state: "unknown" }) }).headline).toEqual({ kind: "unknown", parts: ["findings"] });
        });

        it("never makes merging the next step while a list of what is open was not read to its end", () => {
            const turn = turnOf({ ...CLEAR, findings: found({ count: 1, state: "at_least" }) });

            expect(turn.headline).toEqual({ kind: "unknown", parts: ["findings"] });
            expect(turn.action).toEqual({ kind: "read_again" });
        });
    });
});
