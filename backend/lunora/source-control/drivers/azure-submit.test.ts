import { afterEach, describe, expect, it, vi } from "vitest";

import type { LineComment, ReviewSubmission } from "../types";
import { ADA, BASE, CONNECTION, driver, GRACE, HEAD, listed, organization, ORIGIN, pull, PULL, REF, refusal, REPO, tip } from "./azure.fixtures";
import type { Sent } from "./azure.fixtures";

const ME = "/acme/_apis/connectionData";
const THREADS = `${PULL}/threads`;
const ITERATIONS = `${PULL}/iterations`;
const VOTE = `PUT ${PULL}/reviewers/${ADA.id}`;
const PAGE = `${ORIGIN}/acme/My%20Project/_git/app/pullrequest/7`;
const PUSHED = "d".repeat(40);

const iterations = listed({ id: 2, sourceRefCommit: { commitId: HEAD } }, { id: 1, sourceRefCommit: { commitId: BASE } });

afterEach(() => {
    vi.useRealTimers();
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
        [THREADS]: listed(),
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

    it.each([
        ["before anything is posted", [tip(PUSHED)], [], { rejected: true }],
        ["while the comments were posted", [tip(HEAD), tip(PUSHED)], ["POST", "POST"], { detail: expect.stringContaining("was not cast") }],
    ])("does not vote on changes pushed %s", async (_name, tips, methods, expected) => {
        const { request, writes } = organization({ ...routes, [`${REPO}/refs`]: tips });
        const submitted = driver.submitReview(request, REF, submission());

        await ("rejected" in expected
            ? expect(submitted).rejects.toMatchObject({ detail: expect.stringContaining("New changes"), status: 409 })
            : expect(submitted).resolves.toMatchObject({ stopped: { error: { ...expected, status: 409 }, postedComments: [0, 1] } }));
        expect(writes().map((entry) => entry.method)).toEqual(methods);
    });

    it("posts a plain comment on an earlier push, since it votes on nothing", async () => {
        const { request, writes } = organization({ ...routes, [`${REPO}/refs`]: tip(PUSHED) });

        await expect(driver.submitReview(request, REF, submission({ verdict: "comment" }))).resolves.toEqual({ id: ADA.id, url: PAGE });
        expect(writes().every((entry) => entry.method === "POST")).toBe(true);
    });

    it("takes a vote back that changes pushed meanwhile would have counted for, and says when it cannot", async () => {
        const moved = { ...routes, [`${REPO}/refs`]: [tip(HEAD), tip(HEAD), tip(PUSHED)], [PULL]: pull({ reviewers: [{ ...ADA, vote: -5 }] }) };
        const back = organization({
            ...moved,
            [VOTE]: [
                { ...ADA, vote: 10 },
                { ...ADA, vote: -5 },
            ],
        });

        await expect(driver.submitReview(back.request, REF, submission())).resolves.toMatchObject({
            stopped: { error: { detail: expect.stringContaining("taken back"), status: 409 } },
        });
        // The vote that stood before, and no summary of a review that was not given.
        expect(back.writes().map((entry) => (entry.json as { vote?: number }).vote)).toEqual([undefined, undefined, 10, -5]);

        const stuck = organization({ ...moved, [VOTE]: [{ ...ADA, vote: 10 }, refusal(403, "no")] });

        await expect(driver.submitReview(stuck.request, REF, submission())).resolves.toMatchObject({
            stopped: { error: { detail: expect.stringContaining("could not be taken back") } },
        });
    });

    /** What the host holds of the first comment of {@link submission}. */
    const landed = (id: number, over: Record<string, unknown> = {}) => {
        return {
            comments: [{ author: ADA, content: "nit", id: 1, isDeleted: false }],
            id,
            isDeleted: false,
            publishedDate: "2026-12-02T10:00:00Z",
            pullRequestThreadContext: { changeTrackingId: 5, iterationContext: { firstComparingIteration: 2, secondComparingIteration: 2 } },
            threadContext: { filePath: "/src/a.ts", rightFileEnd: { line: 6, offset: 1 }, rightFileStart: { line: 6, offset: 1 } },
            ...over,
        };
    };

    it.each([
        ["with a server error", refusal(502, "bad gateway")],
        ["with an answer that breaks off", new Response("cut off")],
    ])("finds a comment on the host that was answered %s, and goes on after it", async (_name, answer) => {
        const { request, writes } = organization({ ...routes, [`POST ${THREADS}`]: [answer, posted(), posted()], [THREADS]: [listed(), listed(landed(50))] });

        await expect(driver.submitReview(request, REF, submission())).resolves.toEqual({ id: ADA.id, url: PAGE });
        expect(writes()).toHaveLength(4);
    });

    it("does not take an earlier comment of the same words for the one whose answer was lost", async () => {
        const twice = [comment(), comment()];
        const { request } = organization({ ...routes, [`POST ${THREADS}`]: refusal(502, "bad gateway"), [THREADS]: listed(landed(50)) });

        await expect(driver.submitReview(request, REF, submission({ comments: twice }))).resolves.toMatchObject({
            stopped: { error: { status: 502 }, postedComments: [0] },
        });
    });

    it("posts only what an earlier try did not bring over, even one that arrived after it gave up", async () => {
        const summary = landed(51, {
            comments: [{ author: ADA, content: "Looks fine", id: 1 }],
            publishedDate: new Date().toISOString(),
            pullRequestThreadContext: null,
            threadContext: null,
        });
        const { request, writes } = organization({ ...routes, [THREADS]: listed(landed(50), summary) });

        await driver.submitReview(request, REF, submission());
        expect(writes().map((entry) => (entry.json as { comments?: { content: string }[] }).comments?.[0]?.content)).toEqual(["and this", undefined]);
    });

    it.each([
        ["someone else's", landed(50, { comments: [{ author: GRACE, content: "nit", id: 1 }] })],
        ["on another line", landed(50, { threadContext: { filePath: "/src/a.ts", rightFileEnd: { line: 7 }, rightFileStart: { line: 7 } } })],
        ["of an earlier push", landed(50, { pullRequestThreadContext: { iterationContext: { secondComparingIteration: 1 } } })],
        ["deleted", landed(50, { isDeleted: true })],
    ])("posts a comment although the same words are there, %s", async (_name, other) => {
        const { request, writes } = organization({ ...routes, [THREADS]: listed(other) });

        await driver.submitReview(request, REF, submission({ body: "", comments: [comment()], verdict: "comment" }));
        expect(writes()).toHaveLength(1);
    });

    it("says that a file could not be looked up in a change too large to read, not that it is unchanged", async () => {
        const { request, writes } = organization({
            ...routes,
            [`${ITERATIONS}/2/changes`]: (entry: Sent) => {
                return { changeEntries: [], nextSkip: Number(entry.query["$skip"]) + 2000 };
            },
        });

        await expect(driver.submitReview(request, REF, submission())).rejects.toMatchObject({ detail: expect.stringContaining("too many files"), status: 422 });
        expect(writes()).toEqual([]);
    });

    it("gives the look for a lost comment only the time that is left while the draft is held", async () => {
        vi.useFakeTimers({ now: 1000, toFake: ["Date"] });

        const { request } = organization({
            ...routes,
            [`POST ${THREADS}`]: () => {
                vi.setSystemTime(15_000);

                return refusal(502, "bad gateway");
            },
        });
        const limits: (number | undefined)[] = [];

        await expect(
            driver.submitReview(
                async (path, options) => {
                    if (path === THREADS) {
                        limits.push(options?.timeoutMs);
                    }

                    return await request(path, options);
                },
                REF,
                submission({ startBy: 1000 }),
            ),
        ).rejects.toMatchObject({ status: 502 });
        // Before anything is sent, for the comment, and for the look after it: a comment started at the last moment is over 15 s later.
        expect(limits).toEqual([undefined, 15_000, 1000]);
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
        ["on a commit that is no push of this pull request", submission({ commitId: "e".repeat(40), verdict: "comment" }), 409],
        ["on a file it does not change", submission({ comments: [comment(), comment({ path: "other.ts" })] }), 422],
    ])("posts nothing at all for a comment %s", async (_name, review, status) => {
        const { request, writes } = organization(routes);

        await expect(driver.submitReview(request, REF, review)).rejects.toMatchObject({ status });
        expect(writes()).toEqual([]);
    });
});
