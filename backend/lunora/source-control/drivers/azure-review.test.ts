import { afterEach, describe, expect, it, vi } from "vitest";

import { COMMENT_CHANGED_REASON } from "../types";
import type { LineComment, ReviewSubmission } from "../types";
import { ADA, BASE, CONNECTION, driver, GRACE, HEAD, listed, organization, ORIGIN, PROJECT_ID, pull, PULL, REF, refusal } from "./azure.fixtures";

const ME = "/acme/_apis/connectionData";
const THREADS = `${PULL}/threads`;
const ITERATIONS = `${PULL}/iterations`;
const VOTE = `PUT ${PULL}/reviewers/${ADA.id}`;
const PAGE = `${ORIGIN}/acme/My%20Project/_git/app/pullrequest/7`;

const iterations = listed({ id: 2, sourceRefCommit: { commitId: HEAD } }, { id: 1, sourceRefCommit: { commitId: BASE } });

const said = (id: number, author: object, content: string, over: Record<string, unknown> = {}) => {
    return { author, commentType: "text", content, id, isDeleted: false, publishedDate: "2026-12-02T10:00:00Z", ...over };
};
const thread = (over: Record<string, unknown> = {}) => {
    return {
        comments: [said(1, GRACE, "why?"), said(2, ADA, "because")],
        id: 12,
        isDeleted: false,
        status: "active",
        threadContext: { filePath: "/src/a.ts", rightFileEnd: { line: 6, offset: 71 }, rightFileStart: { line: 4, offset: 1 } },
        ...over,
    };
};
const voted = (result: string, publishedDate: string) => {
    return {
        comments: [said(1, GRACE, "Grace Hopper voted", { commentType: "system" })],
        id: 90,
        identities: { 1: GRACE },
        properties: { CodeReviewVotedByIdentity: { $type: "System.String", $value: "1" }, CodeReviewVoteResult: { $type: "System.String", $value: result } },
        publishedDate,
        threadContext: null,
    };
};

afterEach(() => {
    vi.useRealTimers();
});

describe("the review threads", () => {
    it("asks for the lines as they are in the latest push, and marks the person's own comments", async () => {
        const { request, sent } = organization({
            [ITERATIONS]: iterations,
            [ME]: CONNECTION,
            [THREADS]: listed(thread(), thread({ threadContext: null }), voted("10", "2026-12-02T10:00:00Z")),
        });

        await expect(driver.listThreads(request, REF, null)).resolves.toEqual({
            endCursor: null,
            hasMore: false,
            items: [
                {
                    canResolve: true,
                    canUnresolve: false,
                    commentCount: 2,
                    comments: [
                        { authorLogin: GRACE.uniqueName, body: "why?", createdAt: Date.UTC(2026, 11, 2, 10), id: "12:1", url: `${PAGE}?discussionId=12` },
                        {
                            authorLogin: ADA.uniqueName,
                            body: "because",
                            canEdit: true,
                            createdAt: Date.UTC(2026, 11, 2, 10),
                            id: "12:2",
                            url: `${PAGE}?discussionId=12`,
                        },
                    ],
                    id: "12",
                    isOutdated: false,
                    isResolved: false,
                    line: 6,
                    path: "src/a.ts",
                    side: "new",
                    startLine: 4,
                },
            ],
            total: 1,
        });
        expect(sent.find((entry) => entry.path === THREADS)?.query).toMatchObject({ $baseIteration: "2", $iteration: "2" });
    });

    it.each([
        [
            "the old side",
            { threadContext: { filePath: "/a", leftFileEnd: { line: 3, offset: 9 }, leftFileStart: { line: 3, offset: 1 } } },
            { line: 3, side: "old", startLine: null },
        ],
        ["the whole file", { threadContext: { filePath: "/a" } }, { isOutdated: false, line: null, side: "new" }],
        [
            "lines that are gone",
            { pullRequestThreadContext: { trackingCriteria: { origRightFileEnd: { line: 6, offset: 1 } } }, threadContext: { filePath: "/a" } },
            { isOutdated: true, line: null },
        ],
        ["a settled question", { status: "byDesign" }, { canResolve: false, canUnresolve: true, isResolved: true }],
    ])("reads a thread on %s", async (_name, over, expected) => {
        const { request } = organization({ [ITERATIONS]: iterations, [ME]: CONNECTION, [THREADS]: listed(thread(over)) });

        await expect(driver.listThreads(request, REF, null)).resolves.toMatchObject({ items: [expected] });
    });

    it("leaves out what was deleted, and a thread with nothing left in it", async () => {
        const gone = said(1, GRACE, "", { isDeleted: true });
        const { request } = organization({
            [ITERATIONS]: iterations,
            [ME]: CONNECTION,
            [THREADS]: listed(thread({ comments: [gone] }), thread({ isDeleted: true }), thread({ comments: [gone, said(2, ADA, "still here")], id: 13 })),
        });

        await expect(driver.listThreads(request, REF, null)).resolves.toMatchObject({ items: [{ comments: [{ id: "13:2" }], id: "13" }] });
    });

    it("hands a long conversation on in pages", async () => {
        const many = Array.from({ length: 101 }, (_, index) => thread({ id: index + 1, threadContext: null }));
        const { request } = organization({ [ME]: CONNECTION, [THREADS]: listed(...many) });
        const first = await driver.listDiscussions?.(request, REF, null);

        expect(first).toMatchObject({ endCursor: "100", hasMore: true, total: 101 });
        await expect(driver.listDiscussions?.(request, REF, "100")).resolves.toMatchObject({
            endCursor: null,
            hasMore: false,
            items: [{ canReply: true, id: "101" }],
        });
    });
});

describe("the reviews", () => {
    it("reads the votes that stand, each with the time it was cast", async () => {
        const team = { displayName: String.raw`[My Project]\Team`, id: "ae4c87f1-66c5-4381-b9a9-539ef18651a6", isContainer: true, uniqueName: null, vote: 10 };
        const { request } = organization({
            [PULL]: pull({ reviewers: [{ ...GRACE, vote: -5 }, { ...ADA, vote: 0 }, team] }),
            [THREADS]: listed(voted("10", "2026-12-01T10:00:00Z"), voted("-5", "2026-12-02T10:00:00Z")),
        });
        const reviews = await driver.listReviews(request, REF);
        const id = `${GRACE.id}:-5:${String(Date.UTC(2026, 11, 2, 10))}`;

        expect(reviews).toMatchObject({
            items: [{ authorLogin: GRACE.uniqueName, id, state: "changes_requested", submittedAt: Date.UTC(2026, 11, 2, 10) }],
            total: 1,
        });
        await expect(driver.reviewSubmittedAt(request, REF, id)).resolves.toBe(Date.UTC(2026, 11, 2, 10));
        // A vote since changed is a review that is gone.
        await expect(driver.reviewSubmittedAt(request, REF, `${GRACE.id}:10:0`)).rejects.toMatchObject({ status: 404 });
    });
});

describe("submitting a review in parts", () => {
    const comment = (over: Partial<LineComment> = {}): LineComment => {
        return { body: "nit", line: 6, path: "src/a.ts", side: "new", startLine: null, ...over };
    };
    const submission = (over: Partial<ReviewSubmission> = {}): ReviewSubmission => {
        return {
            body: "Looks fine",
            comments: [comment(), comment({ body: "and this", line: 9, path: "gone.ts", side: "old", startLine: 8 })],
            commitId: HEAD,
            verdict: "approve",
            ...over,
        };
    };
    let created = 100;
    const posted = (): object => {
        created += 1;

        return { comments: [{ id: 1 }], id: created };
    };
    const routes = {
        [`${ITERATIONS}/2/changes`]: {
            changeEntries: [
                { changeTrackingId: 5, changeType: "edit", item: { path: "/src/a.ts" } },
                { changeTrackingId: 8, changeType: "delete", item: { path: null }, originalPath: "/gone.ts" },
            ],
        },
        [`POST ${THREADS}`]: posted,
        [ITERATIONS]: iterations,
        [ME]: CONNECTION,
        [PULL]: pull(),
        [VOTE]: { ...ADA, vote: 10 },
    };

    it("posts every comment, then the vote, then the summary", async () => {
        const { request, writes } = organization(routes);

        await expect(driver.submitReview(request, REF, submission())).resolves.toEqual({ id: ADA.id, url: PAGE });
        expect(writes().map((entry) => [entry.method, entry.path, entry.json])).toEqual([
            [
                "POST",
                THREADS,
                {
                    comments: [{ commentType: "text", content: "nit", parentCommentId: 0 }],
                    pullRequestThreadContext: { changeTrackingId: 5, iterationContext: { firstComparingIteration: 2, secondComparingIteration: 2 } },
                    status: "active",
                    threadContext: { filePath: "/src/a.ts", rightFileEnd: { line: 6, offset: 1 }, rightFileStart: { line: 6, offset: 1 } },
                },
            ],
            [
                "POST",
                THREADS,
                {
                    comments: [{ commentType: "text", content: "and this", parentCommentId: 0 }],
                    pullRequestThreadContext: { changeTrackingId: 8, iterationContext: { firstComparingIteration: 2, secondComparingIteration: 2 } },
                    status: "active",
                    threadContext: { filePath: "/gone.ts", leftFileEnd: { line: 9, offset: 1 }, leftFileStart: { line: 8, offset: 1 } },
                },
            ],
            ["PUT", `${PULL}/reviewers/${ADA.id}`, { id: ADA.id, vote: 10 }],
            // Open, it would hold up a branch whose policy wants every comment resolved.
            ["POST", THREADS, { comments: [{ commentType: "text", content: "Looks fine", parentCommentId: 0 }], status: "closed" }],
        ]);
    });

    it("asks for changes with the vote to wait for the author, and casts none for a plain comment", async () => {
        const asking = organization({ ...routes, [VOTE]: { ...ADA, vote: -5 } });

        await driver.submitReview(asking.request, REF, submission({ comments: [], verdict: "request_changes" }));
        expect(asking.writes().map((entry) => entry.json)).toMatchObject([{ vote: -5 }, { status: "active" }]);

        const commenting = organization(routes);

        await driver.submitReview(commenting.request, REF, submission({ comments: [], verdict: "comment" }));
        expect(commenting.writes().map((entry) => entry.method)).toEqual(["POST"]);
    });

    it("names the comments the host holds when a later one fails, and sends nothing after it", async () => {
        const { request, writes } = organization({ ...routes, [`POST ${THREADS}`]: [posted(), refusal(429, "Slow down")] });

        await expect(driver.submitReview(request, REF, submission())).resolves.toMatchObject({
            stopped: { error: { rateLimited: true, status: 429 }, postedComments: [0] },
        });
        expect(writes()).toHaveLength(2);
    });

    it("fails like any write when nothing was posted yet, so it can be tried again whole", async () => {
        const { request, writes } = organization({ ...routes, [`POST ${THREADS}`]: refusal(401, "The Personal Access Token used has expired.") });

        await expect(driver.submitReview(request, REF, submission())).rejects.toMatchObject({ status: 401 });
        expect(writes()).toHaveLength(1);
    });

    it("keeps apart a comment whose answer cannot be read: it may be there", async () => {
        const { request } = organization({ ...routes, [`POST ${THREADS}`]: [posted(), new Response("cut off")] });

        await expect(driver.submitReview(request, REF, submission())).resolves.toMatchObject({
            stopped: { error: { unconfirmed: true }, postedComments: [0] },
        });
    });

    it("names every comment when the vote is refused", async () => {
        const { request, writes } = organization({ ...routes, [VOTE]: refusal(403, "TF401027: You need the permission to contribute to pull requests.") });

        await expect(driver.submitReview(request, REF, submission())).resolves.toMatchObject({ stopped: { error: { status: 403 }, postedComments: [0, 1] } });
        expect(writes().at(-1)?.method).toBe("PUT");
    });

    it("does not take a vote the host did not record for one it did", async () => {
        const { request } = organization({ ...routes, [VOTE]: { ...ADA, vote: 0 } });

        await expect(driver.submitReview(request, REF, submission({ comments: [] }))).rejects.toMatchObject({ unconfirmed: true });
    });

    it("does not vote on changes pushed while the comments were posted", async () => {
        const { request, writes } = organization({ ...routes, [PULL]: [pull(), pull({ lastMergeSourceCommit: { commitId: "d".repeat(40) } })] });

        await expect(driver.submitReview(request, REF, submission())).resolves.toMatchObject({ stopped: { error: { status: 409 }, postedComments: [0, 1] } });
        expect(writes().every((entry) => entry.method === "POST")).toBe(true);
    });

    it("starts no part once the draft may be another submit's", async () => {
        vi.useFakeTimers({ now: 1000, toFake: ["Date"] });

        const { request, writes } = organization({
            ...routes,
            [`POST ${THREADS}`]: () => {
                vi.setSystemTime(5000);

                return posted();
            },
        });

        await expect(driver.submitReview(request, REF, submission({ startBy: 2000 }))).resolves.toMatchObject({ stopped: { postedComments: [0] } });
        expect(writes()).toHaveLength(1);
    });

    it.each([
        ["on a commit that is no push of this pull request", submission({ commitId: "e".repeat(40) }), 409],
        ["on a file it does not change", submission({ comments: [comment(), comment({ path: "other.ts" })] }), 422],
    ])("posts nothing at all for a comment %s", async (_name, review, status) => {
        const { request, writes } = organization(routes);

        await expect(driver.submitReview(request, REF, review)).rejects.toMatchObject({ status });
        expect(writes()).toEqual([]);
    });
});

describe("one comment", () => {
    const STORED = `${THREADS}/12/comments/2`;

    it("replies to the thread, and names the reply so that it can be answered in turn", async () => {
        const { request, writes } = organization({ [`POST ${THREADS}/12/comments`]: said(3, ADA, "sure") });

        await expect(driver.replyToThread(request, REF, "12:2", "sure")).resolves.toEqual({ id: "12:3" });
        expect(writes()[0]?.json).toEqual({ commentType: "text", content: "sure", parentCommentId: 1 });
        await expect(driver.replyToThread(request, REF, "12/../13:2", "x")).rejects.toMatchObject({ status: 404 });
        expect(writes()).toHaveLength(1);
    });

    it("does not say a comment failed when the host took it and only its answer was lost", async () => {
        const { request } = organization({ [`POST ${THREADS}`]: new Response("cut off") });

        await expect(driver.postComment?.(request, REF, "hi")).rejects.toMatchObject({ unconfirmed: true });
    });

    it("changes the person's own comment", async () => {
        const { request, writes } = organization({ [`PATCH ${STORED}`]: said(2, ADA, "better"), [ME]: CONNECTION, [STORED]: said(2, ADA, "a\r\nb") });

        await driver.editComment?.(request, REF, "12:2", { body: "better", bodyAtRead: "a\nb" });
        expect(writes().map((entry) => entry.json)).toEqual([{ content: "better" }]);
    });

    it.each([
        ["someone else's", said(2, GRACE, "text"), { status: 403 }],
        ["one that changed since", said(2, ADA, "newer"), { detail: COMMENT_CHANGED_REASON, status: 409 }],
        ["a deleted one", said(2, ADA, "text", { isDeleted: true }), { status: 404 }],
    ])("leaves %s alone", async (_name, stored, expected) => {
        const { request, writes } = organization({ [ME]: CONNECTION, [STORED]: stored });

        await expect(driver.editComment?.(request, REF, "12:2", { body: "better", bodyAtRead: "text" })).rejects.toMatchObject(expected);
        expect(writes()).toEqual([]);
    });

    it("resolves and reopens a thread, and believes only the state the host names", async () => {
        const { request, writes } = organization({
            [`PATCH ${THREADS}/12`]: [thread({ status: "fixed" }), thread({ status: "active" }), thread({ status: "active" })],
        });

        await driver.setThreadResolved(request, REF, "12", true);
        await driver.setThreadResolved(request, REF, "12", false);
        expect(writes().map((entry) => entry.json)).toEqual([{ status: "fixed" }, { status: "active" }]);
        await expect(driver.setThreadResolved(request, REF, "12", true)).rejects.toMatchObject({ status: 0 });
    });
});

describe("asking for reviewers", () => {
    const TEAMS = `/acme/_apis/projects/${PROJECT_ID}/teams`;
    const member = { displayName: "Linus", id: "11111111-2222-4333-8444-555555555555", uniqueName: "Linus@acme.test" };
    const routes = {
        [`${TEAMS}/one/members`]: listed({ identity: GRACE }, { identity: member }),
        [`POST ${PULL}/reviewers`]: listed({ ...member, vote: 0 }),
        [PULL]: pull({ reviewers: [{ ...GRACE, vote: 10 }] }),
        [TEAMS]: listed({ id: "one" }),
    };

    it("finds the people by account name and leaves those already asked, and their votes, alone", async () => {
        const { request, writes } = organization(routes);

        await driver.requestReviewers(request, REF, ["linus@acme.test", GRACE.uniqueName]);
        expect(writes().map((entry) => entry.json)).toEqual([[{ id: member.id }]]);
        await driver.requestReviewers(request, REF, [GRACE.uniqueName]);
        expect(writes()).toHaveLength(1);
    });

    it("asks nobody when one name is unknown", async () => {
        const { request, writes } = organization(routes);

        await expect(driver.requestReviewers(request, REF, ["linus@acme.test", "nobody@acme.test"])).rejects.toMatchObject({
            detail: expect.stringContaining("nobody@acme.test"),
            status: 422,
        });
        expect(writes()).toEqual([]);
    });

    it.each([
        ["ada@acme.test", true],
        ["ada", false],
        ["ada@", false],
        ["ada @acme.test", false],
        ["ada@acme.test@x", false],
    ])("tells whether %s is an account name", (login, expected) => {
        expect(driver.isReviewerLogin(login)).toBe(expected);
    });
});
