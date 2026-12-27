/** Submitting a review on GitLab: staged as draft notes, published by one call, and taken away again when that does not happen. */
import { describe, expect, it, vi } from "vitest";

import type { ReviewSubmission } from "../types";
import { createGitlabDriver } from "./gitlab";
import type { Answer, Call } from "./gitlab-test-support";
import { fakeHost, graphql, HEAD, lost, mergeRequest, MR, ORIGIN, page, REF, refuses, START } from "./gitlab-test-support";

const driver = createGitlabDriver({ origin: ORIGIN });
const BASE = "b".repeat(40);
const DRAFTS = `${MR}/draft_notes`;
const PUBLISH = `POST ${DRAFTS}/bulk_publish`;
const APPROVE = `POST ${MR}/approve`;

const DIFF = ["@@ -8,5 +8,6 @@ context", " eight", "-nine", "+new nine", "+ten", " eleven", " twelve", "@@ -40,1 +41,2 @@", " forty", "+more", ""].join("\n");

const comment = (overrides: Partial<ReviewSubmission["comments"][number]> = {}) => {
    return { body: "Why?", line: 9, path: "src/a.ts", side: "new" as const, startLine: null, ...overrides };
};

const review = (overrides: Partial<ReviewSubmission> = {}): ReviewSubmission => {
    return { body: "", comments: [comment()], commitId: HEAD, verdict: "comment", ...overrides };
};

/** A server that keeps draft notes: `pending` are the person's own from before. */
const reviewHost = (routes: Record<string, Answer> = {}, { pending = [], version = "19.8.0-ee" }: { pending?: number[]; version?: string } = {}) => {
    const drafts = new Map(pending.map((id) => [id, `mine ${String(id)}`]));
    let next = 100;
    const deletes = Object.fromEntries(
        Array.from({ length: 20 }, (_value, index) => [
            `DELETE ${DRAFTS}/${String(100 + index)}`,
            () => {
                drafts.delete(100 + index);

                return {};
            },
        ]),
    );
    const host = fakeHost({
        "/api/graphql": graphql(),
        "/api/v4/user": { username: "user2" },
        "/api/v4/version": { version },
        [`${MR}/approvals`]: { approved_by: [], user_can_approve: true, user_has_approved: false },
        [`${MR}/reviewers`]: [{ state: "unreviewed", user: { id: 2, username: "user2" } }],
        [`${MR}/versions/7`]: { diffs: [{ diff: DIFF, new_path: "src/a.ts", old_path: "src/old.ts" }] },
        [`${MR}/versions`]: [
            { base_commit_sha: BASE, head_commit_sha: "a".repeat(40), id: 8, start_commit_sha: START },
            { base_commit_sha: BASE, head_commit_sha: HEAD, id: 7, start_commit_sha: START },
        ],
        [`POST ${DRAFTS}`]: ({ json }: Call) => {
            next += 1;
            drafts.set(next - 1, (json as { note: string }).note);

            return { id: next - 1, line_code: "x_9_9" };
        },
        [APPROVE]: {},
        [DRAFTS]: () =>
            [...drafts].map(([id, note]) => {
                return { id, note };
            }),
        [MR]: mergeRequest(),
        [PUBLISH]: ({ json }: Call) => {
            const { ids } = json as { ids?: number[] };

            const published = ids ?? [...drafts.keys()];

            for (const id of published) {
                drafts.delete(id);
            }

            return {};
        },
        ...deletes,
        ...routes,
    });

    return { ...host, drafts, published: () => host.calls.find(({ method, path }) => method === "POST" && path.endsWith("/bulk_publish"))?.json };
};

describe("where a comment sits", () => {
    const positionFor = async (overrides: Partial<ReviewSubmission["comments"][number]>) => {
        const { calls, request } = reviewHost();

        await driver.submitReview(request, REF, review({ comments: [comment(overrides)] }));

        return (calls.find(({ method, path }) => method === "POST" && path === DRAFTS)?.json as { position: Record<string, unknown> }).position;
    };

    it("names the three commits of the version the person saw, and only the new number of an added line", async () => {
        await expect(positionFor({})).resolves.toEqual({
            base_sha: BASE,
            head_sha: HEAD,
            new_line: 9,
            new_path: "src/a.ts",
            old_path: "src/old.ts",
            position_type: "text",
            start_sha: START,
        });
    });

    it("names an unchanged line in both versions of the file, from either side", async () => {
        await expect(positionFor({ line: 11 })).resolves.toMatchObject({ new_line: 11, old_line: 10 });
        await expect(positionFor({ line: 10, side: "old" })).resolves.toMatchObject({ new_line: 11, old_line: 10 });
    });

    it("names only the old number of a removed line", async () => {
        const position = await positionFor({ side: "old" });

        expect(position).toMatchObject({ old_line: 9 });
        expect(position).not.toHaveProperty("new_line");
    });

    it("gives a range both its ends, with GitLab's line codes", async () => {
        // The first part is the SHA-1 of `src/a.ts`.
        const file = "21ff24dd18cc19d35de15a120639695824655b58";

        await expect(positionFor({ line: 11, startLine: 9 })).resolves.toMatchObject({
            line_range: {
                end: { line_code: `${file}_10_11`, new_line: 11, old_line: 10 },
                start: { line_code: `${file}_10_9`, new_line: 9, type: "new" },
            },
            new_line: 11,
            old_line: 10,
        });
    });

    it("gives a range on the old file that starts at an unchanged line only the old number of its last line", async () => {
        const position = await positionFor({ line: 10, side: "old", startLine: 9 });

        // Old 9 is the removed line, old 10 the unchanged one under it: both ends are named by what they are in the diff.
        expect(position).toMatchObject({ line_range: { end: { new_line: 11, old_line: 10 }, start: { old_line: 9, type: "old" } } });
    });

    it.each([
        ["a range that ends before it starts", review({ comments: [comment({ line: 9, startLine: 11 })] }), 422],
        ["a range across two hunks", review({ comments: [comment({ line: 42, startLine: 11 })] }), 422],
        ["a line outside the diff", review({ comments: [comment(), comment({ line: 400 })] }), 422],
        ["a commit the merge request no longer has", review({ commitId: "c".repeat(40) }), 409],
    ])("writes nothing for %s", async (_case, submission, status) => {
        const { request, writes } = reviewHost();

        await expect(driver.submitReview(request, REF, submission)).rejects.toMatchObject({ status, unconfirmed: false });
        expect(writes()).toEqual([]);
    });
});

describe("publishing", () => {
    it("publishes only its own notes, with the summary and the verdict", async () => {
        const { drafts, published, request } = reviewHost({}, { pending: [5] });

        await expect(driver.submitReview(request, REF, review({ body: "Nearly there" }))).resolves.toMatchObject({
            url: `${ORIGIN}/group/sub/project/-/merge_requests/11`,
        });
        expect(published()).toEqual({ ids: [100], note: "Nearly there", reviewer_state: "reviewed" });
        expect([...drafts.keys()]).toEqual([5]);
    });

    it("refuses on an older server while the person has comments pending there, which it would publish too", async () => {
        const { request, writes } = reviewHost({}, { pending: [5], version: "19.6.2-ee" });

        await expect(driver.submitReview(request, REF, review())).rejects.toMatchObject({ detail: expect.stringContaining("1 pending"), status: 422 });
        expect(writes()).toEqual([]);
    });

    it("looks once more before an older server publishes everything", async () => {
        const { drafts, request, writes } = reviewHost(
            {
                [`POST ${DRAFTS}`]: () => {
                    drafts.set(5, "written on GitLab meanwhile");
                    drafts.set(100, "Why?");

                    return { id: 100, line_code: "x" };
                },
            },
            { version: "19.6.2-ee" },
        );

        await expect(driver.submitReview(request, REF, review())).rejects.toMatchObject({ status: 422 });
        expect([...drafts.keys()]).toEqual([5]);
        expect(writes().some((write) => write.includes("bulk_publish"))).toBe(false);
    });

    it("sends the summary as a note of its own to a server that takes none with the call", async () => {
        const { published, request, writes } = reviewHost({}, { version: "18.6.0" });

        await driver.submitReview(request, REF, review({ body: "Nearly there" }));

        expect(writes()[1]).toBe('POST /draft_notes {"note":"Nearly there"}');
        expect(published()).toEqual({});
    });

    // A pre-release of 19.7 may not know `ids` yet: it would then publish everything.
    it.each([
        ["19.7.0-ee", true],
        ["20.0.1", true],
        ["19.7.0-pre", false],
        ["nonsense", false],
    ])("names the notes to a server of version %s: %s", async (version, names) => {
        const { published, request } = reviewHost({}, { version });

        await driver.submitReview(request, REF, review());

        expect(Object.keys(published() as object).includes("ids")).toBe(names);
    });

    // Since 19.4 a state makes its sender a reviewer.
    it("does not make a reviewer of somebody who only comments", async () => {
        const { published, request } = reviewHost({ [`${MR}/reviewers`]: [] });

        await driver.submitReview(request, REF, review());

        expect(published()).toEqual({ ids: [100] });
    });

    it("stops when the server pages the pending comments, since the rest may be the person's own", async () => {
        const { request, writes } = reviewHost({ [DRAFTS]: page([], 21, "2") });

        await expect(driver.submitReview(request, REF, review())).rejects.toMatchObject({ status: 422, unconfirmed: false });
        expect(writes()).toEqual([]);
    });

    it("keeps a line that GitLab would run as a command from being one", async () => {
        const { published, request, writes } = reviewHost();

        await driver.submitReview(request, REF, review({ body: "Fine\r\n/merge\n/approve now", comments: [comment({ body: "/close" })] }));

        expect(published()).toMatchObject({ note: "Fine\n /merge\n /approve now" });
        expect(writes()[0]).toContain('"note":" /close"');
    });

    it("leaves the person's own request for changes standing when they only comment", async () => {
        const { published, request } = reviewHost({ [`${MR}/reviewers`]: [{ state: "requested_changes", user: { id: 2, username: "user2" } }] });

        await driver.submitReview(request, REF, review());

        expect(published()).toMatchObject({ reviewer_state: "requested_changes" });
    });
});

describe("a failure while staging", () => {
    const failing = (answers: (Answer | undefined)[], pending: number[] = []) => {
        const host = reviewHost(
            {
                [`POST ${DRAFTS}`]: ({ json }: Call) => {
                    const answer = answers.shift();

                    if (answer !== undefined) {
                        return answer;
                    }

                    host.drafts.set(100, (json as { note: string }).note);

                    return { id: 100, line_code: "x" };
                },
            },
            { pending },
        );

        return host;
    };
    const two = review({ comments: [comment({ body: "first" }), comment({ body: "second" })] });

    it("takes back what it staged, keeps what was there, and publishes nothing", async () => {
        const { drafts, request, writes } = failing([undefined, refuses(400, "Note is too long")], [5]);

        await expect(driver.submitReview(request, REF, two)).rejects.toMatchObject({ detail: "Note is too long", status: 400, unconfirmed: false });
        expect([...drafts.keys()]).toEqual([5]);
        expect(writes().some((write) => write.includes("bulk_publish"))).toBe(false);
    });

    it("finds a note whose answer was lost, and calls the whole a refusal, not unconfirmed", async () => {
        const host = reviewHost({
            [`POST ${DRAFTS}`]: ({ json }: Call) => {
                host.drafts.set(101, (json as { note: string }).note);

                return lost();
            },
        });

        // The person's own from before, which happens to say the same.
        host.drafts.set(5, "Why?");

        await expect(driver.submitReview(host.request, REF, review())).rejects.toMatchObject({ status: 422, unconfirmed: false });
        expect(host.writes().filter((write) => write.startsWith("DELETE"))).toEqual(["DELETE /draft_notes/101 null"]);
    });

    it("says how many comments stayed behind when they could not be taken back", async () => {
        const { request } = reviewHost({
            [`DELETE ${DRAFTS}/100`]: refuses(500),
            [`POST ${DRAFTS}`]: { id: 100, line_code: null },
            [DRAFTS]: [{ id: 100, note: "Why?" }],
        });

        // The note was there from the first read on, so only its id says that it is ours.
        await expect(driver.submitReview(request, REF, review())).rejects.toMatchObject({ detail: expect.stringContaining("1 of its comments"), status: 422 });
    });

    it("refuses a comment GitLab found no line for, rather than publish it nowhere", async () => {
        const { drafts, request } = failing([{ id: 100, line_code: null }]);

        drafts.set(5, "mine");

        await expect(driver.submitReview(request, REF, review())).rejects.toMatchObject({ detail: expect.stringContaining("src/a.ts:9"), status: 422 });
    });

    it("stops before the caller's hold on its draft runs out", async () => {
        const clock = vi.spyOn(Date, "now").mockReturnValue(0);
        const { drafts, request } = reviewHost({
            [`POST ${DRAFTS}`]: () => {
                clock.mockReturnValue(16_000);
                drafts.set(100, "Why?");

                return { id: 100, line_code: "x" };
            },
        });

        try {
            await expect(driver.submitReview(request, REF, review({ comments: Array.from({ length: 6 }, () => comment()) }))).rejects.toMatchObject({
                status: 422,
            });
            expect(drafts.size).toBe(0);
        } finally {
            clock.mockRestore();
        }
    });
});

describe("the answer to publishing", () => {
    it.each([
        ["that never came", lost()],
        ["that is a server error", refuses(502)],
        // The summary is added after the comments, so its refusal comes with them already out.
        ["that refuses the summary", refuses(422, "Note is too long")],
    ])("is unconfirmed when it is one %s, and the notes stay", async (_case, answer) => {
        const { drafts, request } = reviewHost({ [PUBLISH]: answer });

        await expect(driver.submitReview(request, REF, review())).rejects.toMatchObject({ unconfirmed: true });
        expect(drafts.size).toBe(1);
    });

    it("is a refusal that takes the notes back when GitLab published nothing", async () => {
        const { drafts, request } = reviewHost({ [PUBLISH]: refuses(429) });

        await expect(driver.submitReview(request, REF, review())).rejects.toMatchObject({ rateLimited: true, unconfirmed: false });
        expect(drafts.size).toBe(0);
    });

    it("is not taken for a whole review when some of its comments did not go out", async () => {
        const { request } = reviewHost({ [PUBLISH]: {} });

        await expect(driver.submitReview(request, REF, review())).rejects.toMatchObject({ unconfirmed: true });
    });
});

describe("a request for changes", () => {
    const requested = review({ verdict: "request_changes" });

    it("goes with the call, and is read back", async () => {
        let state = "unreviewed";
        const { published, request } = reviewHost({
            [`${MR}/reviewers`]: () => [{ state, user: { id: 2, username: "user2" } }],
            [DRAFTS]: [],
            [PUBLISH]: () => {
                state = "requested_changes";

                return {};
            },
        });

        await driver.submitReview(request, REF, requested);

        expect(published()).toMatchObject({ reviewer_state: "requested_changes" });
    });

    it("is unconfirmed when GitLab took the comments without it", async () => {
        const { request } = reviewHost();

        await expect(driver.submitReview(request, REF, requested)).rejects.toMatchObject({ unconfirmed: true });
    });

    it.each([
        ["a server that takes none", {}, "19.1.0"],
        ["someone who may not approve", { "/api/graphql": graphql({ userPermissions: { canApprove: false, canMerge: false } }) }, "19.8.0"],
        ["someone who is no reviewer where that is not enough", { [`${MR}/reviewers`]: [] }, "19.3.0"],
        [
            "someone whom the one reviewer allowed keeps out",
            { "/api/graphql": graphql({ allowsMultipleReviewers: false }), [`${MR}/reviewers`]: [{ state: "unreviewed", user: { id: 3, username: "user3" } }] },
            "19.8.0",
        ],
    ])("is refused before anything is written for %s", async (_case, routes, version) => {
        const { request, writes } = reviewHost(routes, { version });

        await expect(driver.submitReview(request, REF, requested)).rejects.toMatchObject({ status: 422, unconfirmed: false });
        expect(writes()).toEqual([]);
    });
});

describe("an approval", () => {
    const approval = (overrides: Partial<ReviewSubmission> = {}) => review({ comments: [], verdict: "approve", ...overrides });

    it("answers the id its review is listed under, and a comment none", async () => {
        const approvedBy = [{ approved_at: "2026-10-02T10:00:00Z", user: { id: 2, username: "user2" } }];
        const { request } = reviewHost({ [`${MR}/approvals`]: { approved_by: approvedBy, user_can_approve: true, user_has_approved: false } });
        const { id } = await driver.submitReview(request, REF, approval());

        await expect(driver.reviewSubmittedAt(request, REF, id)).resolves.toBe(Date.parse("2026-10-02T10:00:00Z"));
        await expect(driver.submitReview(request, REF, review())).resolves.toMatchObject({ id: "" });
    });

    it("alone is one call that names the commit", async () => {
        const { request, writes } = reviewHost();

        await driver.submitReview(request, REF, approval());

        expect(writes()).toEqual([`POST /approve {"sha":"${HEAD}"}`]);
    });

    it("comes after the comments, and sets no other state", async () => {
        const { published, request, writes } = reviewHost();

        await driver.submitReview(request, REF, approval({ comments: [comment()] }));

        expect(writes().map((write) => write.split(" ", 2)[1])).toEqual(["/draft_notes", "/draft_notes/bulk_publish", "/approve"]);
        expect(published()).toEqual({ ids: [100] });
    });

    it.each([
        ["the head moved on", { [MR]: mergeRequest({ sha: "a".repeat(40) }) }, 409],
        ["the person may not", { [`${MR}/approvals`]: { approved_by: [], user_can_approve: false, user_has_approved: false } }, 422],
    ])("posts nothing at all when %s", async (_case, routes, status) => {
        const { request, writes } = reviewHost(routes);

        await expect(driver.submitReview(request, REF, approval({ comments: [comment()] }))).rejects.toMatchObject({ status });
        expect(writes()).toEqual([]);
    });

    it("posts nothing when a commit arrives while the comments are staged", async () => {
        let reads = 0;
        const { drafts, request } = reviewHost({
            [MR]: () => {
                reads += 1;

                return mergeRequest(reads > 1 ? { sha: "a".repeat(40) } : {});
            },
        });

        await expect(driver.submitReview(request, REF, approval({ comments: [comment()] }))).rejects.toMatchObject({ status: 409 });
        expect(drafts.size).toBe(0);
    });

    // GitLab words a missing right as 401, which would make the caller sign in again and post the comments a second time.
    it("that fails after the comments are out is unconfirmed, never a reason to send them again", async () => {
        const { request } = reviewHost({ [APPROVE]: refuses(401, "401 Unauthorized") });

        await expect(driver.submitReview(request, REF, approval({ comments: [comment()] }))).rejects.toMatchObject({ unconfirmed: true });
        await expect(driver.submitReview(request, REF, approval())).rejects.toMatchObject({ status: 403, unconfirmed: false });
    });

    it("already given is not given again", async () => {
        const { request, writes } = reviewHost({ [`${MR}/approvals`]: { approved_by: [], user_can_approve: false, user_has_approved: true } });

        await driver.submitReview(request, REF, approval());

        expect(writes()).toEqual([]);
    });
});
