import { describe, expect, it } from "vitest";

import { githubDriver } from "./drivers/github";
import { createGitlabDriver } from "./drivers/gitlab";
import {
    changeRequestsOf,
    failingCheckNamesOf,
    readUnresolvedDiscussions,
    ownVerdictOf,
    reviewStandingOf,
    STATUS_MAX_DISCUSSION_PAGES,
    STATUS_REVIEW_BODY_MAX_CHARS,
} from "./pr-status";
import type { CheckRun, CheckState, Discussion, PullRequestReview, ReviewState } from "./types";

let id = 0;

const review = (authorLogin: string, state: ReviewState, body = "", authorAssociation?: string): PullRequestReview => {
    id += 1;

    return { ...(authorAssociation !== undefined && { authorAssociation }), authorLogin, body, id: String(id), state, submittedAt: id };
};

const check = (name: string, state: CheckState, required: boolean | null = null): CheckRun => {
    return { id: null, name, required, state, url: null };
};

describe(changeRequestsOf, () => {
    it("keeps a reviewer whose latest verdict asks for changes, across later comments", () => {
        // Newest first.
        const reviews = [review("ann", "commented"), review("ann", "changes_requested", "Rename it."), review("ann", "approved")];

        expect(changeRequestsOf(reviews)).toStrictEqual([{ authorLogin: "ann", body: "Rename it.", bodyTruncated: false }]);
    });

    it("drops a request a later approval or dismissal ended", () => {
        const reviews = [review("ann", "approved"), review("bob", "dismissed"), review("ann", "changes_requested"), review("bob", "changes_requested")];

        expect(changeRequestsOf(reviews)).toStrictEqual([]);
    });

    it("cuts a long review body and says so", () => {
        const [only] = changeRequestsOf([review("ann", "changes_requested", "x".repeat(STATUS_REVIEW_BODY_MAX_CHARS + 1))]);

        expect(only?.body).toHaveLength(STATUS_REVIEW_BODY_MAX_CHARS);
        expect(only?.bodyTruncated).toBe(true);
    });

    it("counts only reviewers with a standing on the repository; a stranger's verdict neither asks nor ends", () => {
        const reviews = [
            review("drive-by", "changes_requested", "Add my feature.", "NONE"),
            review("fan", "approved", "", "CONTRIBUTOR"),
            review("ann", "changes_requested", "Rename it.", "MEMBER"),
            review("own", "changes_requested", "Add tests.", "OWNER"),
            review("col", "changes_requested", "Split it.", "COLLABORATOR"),
        ];

        expect(changeRequestsOf(reviews).map((request) => request.authorLogin)).toStrictEqual(["ann", "own", "col"]);
    });

    it.each([
        ["approve, then request changes", ["changes_requested", "approved"] as const],
        ["request changes, then approve", ["approved", "changes_requested"] as const],
    ])("keeps a change request from a deleted account beside another deleted account's review (%s)", (_, states) => {
        // Newest first; neither review names its reviewer.
        const reviews = states.map((state) => review("", state, state === "changes_requested" ? "Rename it." : "", "MEMBER"));

        expect(changeRequestsOf(reviews)).toStrictEqual([{ authorLogin: "ghost", body: "Rename it.", bodyTruncated: false }]);
    });

    it("follows a reviewer by the host's id across a renamed login", () => {
        const reviews: PullRequestReview[] = [
            { ...review("ann-renamed", "approved", "", "MEMBER"), authorId: "42" },
            { ...review("ann", "changes_requested", "Rename it.", "MEMBER"), authorId: "42" },
        ];

        expect(changeRequestsOf(reviews)).toStrictEqual([]);
    });
});

describe(ownVerdictOf, () => {
    const mine = (state: Parameters<typeof review>[1], commitSha?: string) => {
        return { ...review("me", state, "", "NONE"), ...(commitSha !== undefined && { commitSha }) };
    };

    it.each([
        ["an approval of this head", [mine("commented"), mine("approved", "head"), mine("changes_requested")], true, "approved"],
        ["an approval the host keeps without a commit", [mine("approved")], true, "approved"],
        ["an approval from before a push", [mine("approved", "before")], true, "earlier_approval"],
        ["a request for changes", [mine("changes_requested"), mine("approved", "head")], true, "changes_requested"],
        ["a request for changes of this head", [mine("changes_requested", "head")], true, "changes_requested"],
        ["a request for changes from before a push", [mine("changes_requested", "before")], true, "earlier_changes_requested"],
        ["a dismissed approval", [mine("dismissed"), mine("approved", "head")], true, "none"],
        ["nothing of theirs", [review("ann", "approved")], true, "none"],
        ["nothing of theirs in a list that is cut", [review("ann", "approved")], false, "unknown"],
    ] as const)("reads %s", (_name, reviews, complete, verdict) => {
        expect(ownVerdictOf(reviews, "Me", "head", complete)).toBe(verdict);
    });
});

describe(reviewStandingOf, () => {
    it("counts each reviewer's latest verdict once, and no stranger's", () => {
        const reviews = [
            review("ann", "commented"),
            review("ann", "approved"),
            review("ann", "changes_requested"),
            review("bob", "dismissed"),
            review("bob", "approved"),
            review("col", "changes_requested"),
            review("drive-by", "approved", "", "NONE"),
        ];

        expect(reviewStandingOf(reviews, "head")).toStrictEqual({ approvals: 0, changesRequested: 1, earlierApprovals: 0, undatedApprovals: 1 });
    });

    it("counts an approval for the head on screen only when it was given on it", () => {
        const reviews = [
            { ...review("ann", "approved"), commitSha: "head" },
            { ...review("bob", "approved"), commitSha: "before" },
            review("col", "approved"),
            // The verdict that counts is the latest, on whichever commit it was given.
            { ...review("dee", "approved"), commitSha: "before" },
            { ...review("dee", "approved"), commitSha: "head" },
        ];

        expect(reviewStandingOf(reviews, "head")).toStrictEqual({ approvals: 1, changesRequested: 0, earlierApprovals: 2, undatedApprovals: 1 });
    });
});

describe(failingCheckNamesOf, () => {
    it("names the checks that failed and the ones that were cancelled, and no others", () => {
        const checks = [
            check("build", "failure"),
            check("lint", "cancelled"),
            check("test", "success"),
            check("deploy", "pending"),
            check("docs", "skipped"),
            check("audit", "neutral"),
        ];

        expect(failingCheckNamesOf(checks)).toStrictEqual(["build", "lint"]);
    });

    it("leaves out an optional check that failed, as Develop's rollup does, and keeps a required one that was cancelled", () => {
        const checks = [check("coverage", "failure", false), check("e2e", "cancelled", true), check("unit", "failure", null)];

        expect(failingCheckNamesOf(checks)).toStrictEqual(["e2e", "unit"]);
    });
});

describe(readUnresolvedDiscussions, () => {
    const REF = { number: 7, repository: "gitlab.com/group/app" };
    const request = async () => new Response();
    const discussion = (over: Partial<Discussion>, bodies = ["Please cap this."]): Discussion => {
        return {
            canReply: true,
            canResolve: true,
            canUnresolve: false,
            comments: bodies.map((body, index) => {
                return { authorLogin: "ann", body, createdAt: 0, id: `c${String(index)}` };
            }),
            id: "d",
            isResolvable: true,
            isResolved: false,
            ...over,
        };
    };
    const reading = async (pages: Discussion[][]) => {
        const listDiscussions = async (_request: unknown, _ref: unknown, after: string | null) => {
            const at = Number(after ?? 0);

            return { endCursor: String(at + 1), hasMore: at + 1 < pages.length, items: pages[at] ?? [] };
        };

        return await readUnresolvedDiscussions({ ...createGitlabDriver({ origin: "https://gitlab.com" }), listDiscussions }, request, REF);
    };

    it("names the comments still to be settled, by the one that opened each, and leaves out remarks and settled ones", async () => {
        const read = await reading([
            [discussion({ id: "settled", isResolved: true }), discussion({ id: "remark", isResolvable: false })],
            [discussion({ canResolve: false, id: "open" }, ["x".repeat(STATUS_REVIEW_BODY_MAX_CHARS + 1), "Why?"])],
        ]);

        expect(read.complete).toBe(true);
        expect(read.items).toEqual([
            {
                authorLogin: "ann",
                body: "x".repeat(STATUS_REVIEW_BODY_MAX_CHARS),
                bodyTruncated: true,
                canReply: true,
                canResolve: false,
                commentId: "c0",
                id: "open",
                replies: 1,
            },
        ]);
    });

    it("stops after a few pages and says that more were not read", async () => {
        const read = await reading(Array.from({ length: STATUS_MAX_DISCUSSION_PAGES + 1 }, (_, index) => [discussion({ id: String(index) })]));

        expect(read.complete).toBe(false);
        expect(read.items).toHaveLength(STATUS_MAX_DISCUSSION_PAGES);
    });

    it("asks a host that does not track them nothing", async () => {
        const listDiscussions = async (): Promise<never> => {
            throw new Error("asked");
        };

        await expect(readUnresolvedDiscussions({ ...githubDriver, listDiscussions }, request, REF)).resolves.toEqual({ complete: true, items: [] });
    });
});
