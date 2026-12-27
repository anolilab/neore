/** The answers are the examples of GitLab's API documentation, cut to the fields read. The cases named as seen come from public gitlab.com projects. */
import { describe, expect, it } from "vitest";

import { createBoundRequester, HostApiError } from "../origin-fetch";
import type { HostRequest } from "../origin-fetch";
import { createGitlabDriver } from "./gitlab";
import { ID } from "./shared";
import type { Answer, Call } from "./gitlab-test-support";
import { fakeHost, graphql, HEAD, LAST, mergeRequest, MR, ORIGIN, page, PROJECT, REF, START } from "./gitlab-test-support";

const STATS = graphql();

const driver = createGitlabDriver({ origin: ORIGIN });

describe("a merge request", () => {
    it("reads the project by its whole path and takes the counts from GraphQL", async () => {
        const { request } = fakeHost({ "/api/graphql": STATS, [MR]: mergeRequest() });

        await expect(driver.getPullRequest(request, REF)).resolves.toMatchObject({
            additions: 10,
            baseBranch: "main",
            baseSha: START,
            changedFiles: 3,
            commitCount: 2,
            headInBaseRepository: true,
            headSha: HEAD,
            mergeState: "clean",
            repository: REF.repository,
            state: "open",
        });
    });

    it.each([
        ["conflict", "conflicting"],
        ["need_rebase", "behind"],
        ["draft_status", "draft"],
        ["not_approved", "blocked"],
        ["a_rule_added_later", "blocked"],
        ["checking", "unknown"],
    ])("reads the merge status %s as %s", async (status, expected) => {
        const { request } = fakeHost({ "/api/graphql": STATS, [MR]: mergeRequest({ detailed_merge_status: status }) });

        await expect(driver.getPullRequest(request, REF)).resolves.toMatchObject({ mergeState: expected });
    });

    it("reads a deleted fork as not this project's branch, and cuts a very long description", async () => {
        const { request } = fakeHost({ "/api/graphql": STATS, [MR]: mergeRequest({ description: "x".repeat(2_000_000), source_project_id: null }) });
        const detail = await driver.getPullRequest(request, REF);

        expect(detail.headInBaseRepository).toBe(false);
        expect(detail.bodyTruncated).toBe(true);
        expect(detail.body.length).toBeLessThan(100_000);
    });

    it("never hands on a link to another server", async () => {
        const { request } = fakeHost({ "/api/graphql": STATS, [MR]: mergeRequest({ web_url: "https://gitlab.example.com.evil.test/x" }) });

        await expect(driver.getPullRequest(request, REF)).resolves.toMatchObject({ url: `${ORIGIN}/group/sub/project/-/merge_requests/11` });
    });

    it("reads and links a server that sits under a path", async () => {
        const { request } = fakeHost({ "/gitlab/api/graphql": STATS, [`/gitlab${MR}`]: mergeRequest({ web_url: "https://elsewhere.test/1" }) });
        const mounted = createGitlabDriver({ basePath: "/gitlab", origin: ORIGIN });
        const ref = { number: 11, repository: "gitlab.example.com/gitlab/group/sub/project" };

        await expect(mounted.getPullRequest(request, ref)).resolves.toMatchObject({ url: `${ORIGIN}/gitlab/group/sub/project/-/merge_requests/11` });
    });

    it.each(["project", "../../user", "group/-/project", "group/pro ject", "group//project", "group/..", "group/./project"])(
        "asks the host nothing for the project path %s",
        async (path) => {
            const repo = `gitlab.example.com/${path}`;
            const { calls, request } = fakeHost({});

            await expect(driver.getPullRequest(request, { number: 11, repository: repo })).rejects.toMatchObject({ status: 404 });
            await expect(driver.listThreads(request, { number: 11, repository: repo }, null)).rejects.toMatchObject({ status: 404 });
            await expect(driver.compareWithBase(request, { number: 11, repository: repo }, "main", HEAD)).rejects.toMatchObject({ status: 404 });
            expect(calls).toEqual([]);
            expect(driver.normalizeRepository(repo)).toBeNull();
        },
    );

    it("takes a project or group whose name starts with a dot", () => {
        expect(driver.normalizeRepository("gitlab.example.com/clov/.dotfiles")).toBe("gitlab.example.com/clov/.dotfiles");
        expect(driver.normalizeRepository("gitlab.example.com/.github/profile")).toBe("gitlab.example.com/.github/profile");
    });

    it.each(["group/sub/project", "gitlab.com/group/sub/project", "gitlab.example.com.evil.test/group/project"])(
        "refuses %s, which is on another host",
        async (repo) => {
            const { calls, request } = fakeHost({});

            await expect(driver.getPullRequest(request, { number: 11, repository: repo })).rejects.toMatchObject({ status: 404 });
            expect(calls).toEqual([]);
        },
    );
});

describe("checks", () => {
    const job = (id: number, name: string, status: string, extra = {}) => {
        return { allow_failure: false, id, name, status, web_url: `${ORIGIN}/group/sub/project/-/jobs/${String(id)}`, ...extra };
    };
    const starts = (id: number, name: string, status: string, child: Record<string, unknown>, extra = {}) =>
        job(id, name, status, { downstream_pipeline: { project_id: 1, status, ...child }, ...extra });
    const pipelinePath = (id: number, project = 1) => `/api/v4/projects/${String(project)}/pipelines/${String(id)}`;
    const pipeline = (id: number, jobs: unknown[], bridges: unknown[] = [], project = 1): Record<string, Answer> => {
        return { [`${pipelinePath(id, project)}/bridges`]: page(bridges, bridges.length), [`${pipelinePath(id, project)}/jobs`]: page(jobs, jobs.length) };
    };
    const checksFrom = async (status: string, routes: Record<string, Answer>) => {
        const head = { id: 6, project_id: 1, status, web_url: `${ORIGIN}/group/sub/project/-/pipelines/6` };
        const { request } = fakeHost({ "/api/graphql": STATS, [MR]: mergeRequest({ head_pipeline: head }), ...routes });
        const { checks, total } = await driver.listChecks(request, REF, HEAD);

        return { checks: checks.map(({ id, name, required, state }) => [id, name, state, required]), total };
    };

    it("lists each job as its own check, those of a child pipeline and of its child included", async () => {
        await expect(
            checksFrom("failed", {
                ...pipeline(
                    6,
                    [job(1, "build", "success"), job(2, "lint", "failed", { allow_failure: true }), job(3, "e2e", "running")],
                    [starts(9, "deploy", "failed", { id: 7 })],
                ),
                ...pipeline(7, [job(4, "smoke", "success")], [starts(10, "eu", "failed", { id: 8 })]),
                ...pipeline(8, [job(5, "ping", "failed")]),
            }),
        ).resolves.toEqual({
            checks: [
                ["1/1", "build", "success", true],
                ["1/2", "lint", "failure", false],
                ["1/3", "e2e", "pending", true],
                ["1/4", "deploy / smoke", "success", true],
                ["1/5", "deploy / eu / ping", "failure", true],
            ],
            total: 5,
        });
    });

    it("does not require the jobs of a child the pipeline does not wait for", async () => {
        const child = { downstream_pipeline: { id: 7, project_id: 1, status: "failed" } };

        await expect(
            checksFrom("success", {
                ...pipeline(6, [job(1, "build", "success")], [job(9, "docs", "success", child)]),
                ...pipeline(7, [job(4, "spell", "failed")]),
            }),
        ).resolves.toEqual({
            checks: [
                ["1/1", "build", "success", true],
                ["1/4", "docs / spell", "failure", false],
            ],
            total: 2,
        });
    });

    it("keeps the starting job of a child that never got a job", async () => {
        await expect(
            checksFrom("failed", { ...pipeline(6, [job(1, "build", "success")], [starts(9, "deploy", "failed", { id: 7 })]), ...pipeline(7, []) }),
        ).resolves.toEqual({
            checks: [
                ["1/1", "build", "success", true],
                [null, "deploy", "failure", true],
            ],
            total: 2,
        });
    });

    // Seen: a pipeline whose file was refused, and one an outside CI reports, have a result and no jobs.
    it.each([
        ["failed", "failure"],
        ["running", "pending"],
        ["success", "success"],
    ])("shows a pipeline without jobs that is %s as one check", async (status, state) => {
        await expect(checksFrom(status, pipeline(6, []))).resolves.toEqual({ checks: [[null, "Pipeline", state, true]], total: 1 });
    });

    // Seen: a push with `[skip ci]`, and a pipeline that holds only jobs a person may start.
    it.each([[[]], [[job(1, "optional", "manual", { allow_failure: true })]]])("reports no checks for a skipped pipeline, not passed ones", async (jobs) => {
        await expect(checksFrom("skipped", pipeline(6, jobs))).resolves.toEqual({ checks: [], total: 0 });
    });

    it.each([
        ["is on a page that was not read", { ...pipeline(6, []), [`${pipelinePath(6)}/jobs`]: page([job(1, "build", "success")], 250, "2") }, 251],
        ["may fail", pipeline(6, [job(1, "build", "failed", { allow_failure: true })]), 2],
    ])("adds the pipeline's own failure when the only failed job listed %s", async (_case, routes, total) => {
        const summary = await checksFrom("failed", routes);

        expect(summary.checks.at(-1)).toEqual([null, "Pipeline", "failure", true]);
        expect(summary.total).toBe(total);
    });

    it("requires the jobs of a child the pipeline waited for", async () => {
        const { checks } = await checksFrom("success", {
            ...pipeline(6, [], [starts(9, "deploy", "success", { id: 7 })]),
            ...pipeline(7, [job(4, "smoke", "success")]),
        });

        expect(checks).toEqual([["1/4", "deploy / smoke", "success", true]]);
    });

    it("reads a job that is being cancelled as cancelled", async () => {
        const { checks } = await checksFrom("canceling", pipeline(6, [job(1, "build", "canceling")]));

        expect(checks).toEqual([["1/1", "build", "cancelled", true]]);
    });

    it("stops opening child pipelines at a limit, and shows the rest as the jobs that start them", async () => {
        const children = Array.from({ length: 12 }, (_value, index) => 100 + index);
        const { checks, total } = await checksFrom(
            "success",
            Object.assign(
                pipeline(
                    6,
                    [],
                    children.map((id) => starts(id, `child-${String(id)}`, "success", { id })),
                ),
                ...children.map((id) => pipeline(id, [job(id, "test", "success")])),
            ),
        );

        expect(total).toBe(12);
        expect(checks.filter(([id]) => id === null)).toHaveLength(2);
    });

    it("says that jobs are missing when the host does not count them", async () => {
        const jobs = { body: [job(1, "build", "success")], headers: { "x-next-page": "2" } };

        await expect(checksFrom("success", { ...pipeline(6, []), [`${pipelinePath(6)}/jobs`]: jobs })).resolves.toMatchObject({ total: 2 });
    });

    it("waits for a manual job only when it holds the pipeline", async () => {
        const jobs = [job(1, "approve", "manual"), job(2, "optional", "manual", { allow_failure: true })];

        await expect(checksFrom("manual", pipeline(6, jobs))).resolves.toEqual({
            checks: [
                ["1/1", "approve", "pending", true],
                ["1/2", "optional", "neutral", false],
            ],
            total: 2,
        });
    });

    // Seen: right after a push the merge request still names the last commit's pipeline.
    it("does not report an earlier commit's pipeline for the new head", async () => {
        const pushed = (minutesAgo: number) => {
            const createdAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();

            return checksFrom("success", {
                "/api/graphql": graphql({ headPipeline: null }),
                ...pipeline(6, [job(1, "build", "success")]),
                [`${MR}/versions`]: [{ created_at: createdAt, head_commit_sha: HEAD }],
            });
        };

        await expect(pushed(1)).resolves.toEqual({ checks: [[null, "Pipeline", "pending", true]], total: 1 });
        // No rule matched the push, so none will come: waiting for one would never end.
        await expect(pushed(60)).resolves.toEqual({ checks: [], total: 0 });
    });

    it("tells pipelines the user may not see from none", async () => {
        const totalFor = async (headPipeline: null | undefined) => {
            const { total } = await driver.listChecks(fakeHost({ [MR]: mergeRequest({ head_pipeline: headPipeline }) }).request, REF, HEAD);

            return total;
        };

        await expect(totalFor(undefined)).resolves.toBe(1);
        await expect(totalFor(null)).resolves.toBe(0);
    });

    it("reads a fork's pipeline from the fork, and shows a pipeline of another project as one check", async () => {
        const { calls, request } = fakeHost({
            "/api/graphql": STATS,
            ...pipeline(6, [job(1, "build", "success")], [job(9, "docs", "success", { downstream_pipeline: { id: 7, project_id: 99 } })], 42),
            [MR]: mergeRequest({ head_pipeline: { id: 6, project_id: 42, status: "success" } }),
        });
        const summary = await driver.listChecks(request, REF, HEAD);

        expect(summary.checks.map(({ id, name }) => [id, name])).toEqual([
            ["42/1", "build"],
            [null, "docs"],
        ]);
        expect(calls.some(({ path }) => path.includes("/projects/99/"))).toBe(false);
    });

    it("says how many jobs were not listed, and reads as many pages as it was given", async () => {
        const { calls, request } = fakeHost({
            "/api/graphql": STATS,
            ...pipeline(6, []),
            [`${pipelinePath(6)}/jobs`]: page([job(1, "build", "success")], 250, "2"),
            [MR]: mergeRequest(),
        });
        const pagesRead = () => calls.filter(({ path }) => path.endsWith("/jobs")).length;

        await expect(driver.listChecks(request, REF, HEAD)).resolves.toMatchObject({ total: 250 });
        expect(pagesRead()).toBe(1);

        await driver.listChecks(request, REF, HEAD, 3);

        expect(pagesRead()).toBe(4);
    });

    it("refuses to answer for a commit the merge request has left", async () => {
        const { request } = fakeHost({ [MR]: mergeRequest() });

        await expect(driver.listChecks(request, REF, "a".repeat(40))).rejects.toMatchObject({ status: 409 });
    });
});

describe("files", () => {
    const diff = (overrides: Record<string, unknown>) => {
        return {
            collapsed: false,
            deleted_file: false,
            diff: "@@ -1 +1 @@\n-Title\n+README\n+more",
            new_file: false,
            new_path: "README",
            old_path: "README",
            renamed_file: false,
            too_large: false,
            ...overrides,
        };
    };

    it("counts the lines, names a rename, and says when the host left a diff out", async () => {
        const { request } = fakeHost({
            "/api/graphql": graphql({ diffStats: [{ additions: 900, deletions: 20, path: "big.ts" }] }),
            [`${MR}/diffs`]: page(
                [
                    diff({}),
                    diff({ new_path: "b.ts", old_path: "a.ts", renamed_file: true }),
                    diff({ diff: "", new_path: "big.ts", too_large: true }),
                    // Seen: the host's words for a binary file.
                    diff({ diff: "Binary files /dev/null and b/logo.png differ\n", new_file: true, new_path: "logo.png" }),
                ],
                4,
            ),
            [MR]: mergeRequest(),
        });
        const { files, hasMore } = await driver.listFiles(request, REF, 1);

        expect(hasMore).toBe(false);
        expect(files.map(({ additions, deletions, patchState, previousPath, status }) => [additions, deletions, patchState, previousPath, status])).toEqual([
            [2, 1, "full", null, "modified"],
            [2, 1, "full", "a.ts", "renamed"],
            [900, 20, "host_omitted", null, "modified"],
            [0, 0, "host_omitted", null, "added"],
        ]);
    });

    it("says when more files follow", async () => {
        const { request } = fakeHost({ [`${MR}/diffs`]: page([], 150, "2") });

        await expect(driver.listFiles(request, REF, 1)).resolves.toMatchObject({ hasMore: true });
    });
});

describe("threads", () => {
    const note = (overrides: Record<string, unknown> = {}) => {
        return {
            author: { id: 1, username: "root" },
            body: "diff comment",
            created_at: "2018-03-04T09:17:22.520Z",
            id: 1128,
            position: { head_sha: HEAD, new_line: 14, new_path: "package.json", old_line: null, old_path: "package.json", position_type: "text" },
            resolvable: true,
            resolved: false,
            system: false,
            ...overrides,
        };
    };
    const threadsOf = async (discussions: unknown[]) => {
        const { request } = fakeHost({
            "/api/graphql": graphql({
                discussions: {
                    nodes: ["abc", "def"].map((id) => {
                        return { id: `gid://gitlab/Discussion/${id}`, userPermissions: { resolveNote: true } };
                    }),
                    pageInfo: LAST,
                },
            }),
            "/api/v4/user": { username: "root" },
            [`${MR}/discussions`]: page(discussions, discussions.length),
            [MR]: mergeRequest(),
        });

        return await driver.listThreads(request, REF, null);
    };

    it("reads a range that starts on a removed line and ends on an added one as its last line, the only one the side is right for", async () => {
        const position = { ...note().position, line_range: { end: { new_line: 14 }, start: { new_line: null, old_line: 10 } } };
        const { items } = await threadsOf([{ id: "abc", notes: [note({ position })] }]);

        expect(items).toMatchObject([{ line: 14, side: "new", startLine: null }]);
    });

    it("reads a thread on a range, with the notes a person wrote", async () => {
        const position = { ...note().position, line_range: { end: { new_line: 14 }, start: { new_line: 10 } } };
        const { items } = await threadsOf([{ id: "abc", notes: [note({ position }), note({ id: 1129, system: true }), note({ id: 1130, position: null })] }]);

        expect(items).toMatchObject([{ canResolve: true, id: "abc", isOutdated: false, line: 14, path: "package.json", side: "new", startLine: 10 }]);
        expect(items[0]?.comments.map(({ id, url }) => [id, url])).toEqual([
            ["abc:1128", `${ORIGIN}/group/sub/project/-/merge_requests/11#note_1128`],
            ["abc:1130", `${ORIGIN}/group/sub/project/-/merge_requests/11#note_1130`],
        ]);
    });

    it("gives a thread left on an earlier commit no line, since the line is not of this diff", async () => {
        const { items } = await threadsOf([{ id: "abc", notes: [note({ position: { ...note().position, head_sha: START, new_line: null, old_line: 27 } })] }]);

        expect(items).toMatchObject([{ isOutdated: true, line: null, side: "old" }]);
    });

    it("reads a thread on a removed line, and one on a whole file", async () => {
        const removed = { ...note().position, new_line: null, old_line: 27 };
        const whole = { head_sha: HEAD, new_path: "logo.png", old_path: "logo.png", position_type: "file" };
        const { items } = await threadsOf([
            { id: "abc", notes: [note({ position: removed })] },
            { id: "def", notes: [note({ position: whole })] },
        ]);

        expect(items).toMatchObject([
            { isOutdated: false, line: 27, side: "old" },
            { canResolve: true, line: null, path: "logo.png", side: "new" },
        ]);
    });

    it("goes on from the page after the last one read", async () => {
        const { calls, request } = fakeHost({ "/api/v4/user": { username: "root" }, [`${MR}/discussions`]: page([], 150, "3"), [MR]: mergeRequest() });

        await expect(driver.listThreads(request, REF, "2")).resolves.toMatchObject({ endCursor: "3", hasMore: true });
        expect(calls.find(({ path }) => path.endsWith("/discussions"))?.query).toMatchObject({ page: 2 });
    });

    it("leaves out a discussion on the overview", async () => {
        await expect(threadsOf([{ id: "abc", notes: [note({ position: null })] }])).resolves.toMatchObject({ items: [] });
    });
});

it("reads who approves and who asks for changes, and finds a verdict again by its id until it is taken back", async () => {
    const reviewer = { state: "requested_changes", user: { id: 2, username: "user2" } };
    const routes = {
        [`${MR}/approvals`]: { approved_by: [{ approved_at: "2026-10-02T10:00:00Z", user: { id: 1, username: "root" } }] },
        [`${MR}/reviewers`]: [reviewer, { state: "unreviewed", user: { id: 3, username: "user3" } }],
    };
    const { items } = await driver.listReviews(fakeHost(routes).request, REF);

    expect(items.map(({ authorLogin, state }) => [authorLogin, state])).toEqual([
        ["user2", "changes_requested"],
        ["root", "approved"],
    ]);

    const approvalId = items[1]?.id ?? "";

    await expect(driver.reviewSubmittedAt(fakeHost(routes).request, REF, approvalId)).resolves.toBe(Date.parse("2026-10-02T10:00:00Z"));
    await expect(driver.reviewSubmittedAt(fakeHost({ ...routes, [`${MR}/approvals`]: { approved_by: [] } }).request, REF, approvalId)).rejects.toMatchObject({
        status: 404,
    });
});

it("lists the newest approval first", async () => {
    const approval = (day: number) => {
        return { approved_at: `2026-10-0${String(day)}T10:00:00Z`, user: { id: day, username: `user${String(day)}` } };
    };
    const { request } = fakeHost({ [`${MR}/approvals`]: { approved_by: [approval(1), approval(3), approval(2)] }, [`${MR}/reviewers`]: [] });
    const { items } = await driver.listReviews(request, REF);

    expect(items.map(({ authorLogin }) => authorLogin)).toEqual(["user3", "user2", "user1"]);
});

it("names the push each approval was given on, when asked for the commits", async () => {
    const approval = (id: number, at: string) => {
        return { approved_at: at, user: { id, username: `user${String(id)}` } };
    };
    const routes = {
        [`${MR}/approvals`]: { approved_by: [approval(1, "2026-10-03T00:00:00Z"), approval(2, "2026-10-01T12:00:00Z"), approval(3, "2026-09-01T00:00:00Z")] },
        [`${MR}/reviewers`]: [],
        [`${MR}/versions`]: [
            { created_at: "2026-10-01T00:00:00Z", head_commit_sha: "first" },
            { created_at: "2026-10-02T00:00:00Z", head_commit_sha: "second" },
        ],
    };
    const plain = fakeHost(routes);
    const { items } = await driver.listReviews(fakeHost(routes).request, REF, { commits: true });

    expect(items.map(({ authorLogin, commitSha }) => [authorLogin, commitSha])).toEqual([
        ["user1", "second"],
        ["user2", "first"],
        ["user3", undefined],
    ]);

    await driver.listReviews(plain.request, REF);

    expect(plain.calls.some(({ path }) => path.endsWith("/versions"))).toBe(false);
});

describe("the lists of the signed-in user", () => {
    const LIST = "/api/v4/merge_requests";
    const listed = (number: number, overrides: Record<string, unknown> = {}) => {
        return {
            ...mergeRequest(),
            id: 1000 + number,
            iid: number,
            labels: ["bug"],
            references: { full: `group/sub/project!${String(number)}` },
            user_notes_count: 3,
            ...overrides,
        };
    };
    const reviewed = (ids: number[], next: string | null = null) => {
        const nodes = ids.map((id) => {
            return { id: `gid://gitlab/MergeRequest/${String(id)}` };
        });

        return { data: { currentUser: { all: { count: ids.length }, listed: { nodes, pageInfo: { endCursor: next, hasNextPage: next !== null } } } } };
    };
    const me = { "/api/v4/user": { username: "user2" } };

    it("lists what waits for the user's review, without what they have reviewed", async () => {
        const rows = [listed(11), listed(12), listed(13, { web_url: "https://elsewhere.test/1" })];
        const { calls, request } = fakeHost({ ...me, "/api/graphql": reviewed([1012]), [LIST]: page(rows, 40, "2") });

        await expect(driver.listInbox(request, "needsMyReview", 1)).resolves.toMatchObject({
            hasMore: true,
            items: [{ commentCount: 3, labels: ["bug"], number: 11, repository: REF.repository }],
            total: 39,
        });
        expect(calls.find(({ path }) => path === LIST)?.query).toMatchObject({ reviewer_username: "user2", scope: "all", state: "opened", wip: "no" });
    });

    it("reads what was reviewed to its end", async () => {
        const answers = ({ json }: Call) =>
            (json as { variables: { cursor: string | null } }).variables.cursor === "next" ? reviewed([1012]) : reviewed([1], "next");
        const { request } = fakeHost({ ...me, "/api/graphql": answers, [LIST]: page([listed(11), listed(12)], 2) });

        await expect(driver.listInbox(request, "needsMyReview", 1)).resolves.toMatchObject({ items: [{ number: 11 }] });
    });

    it("keeps the whole list on a server that cannot filter by review", async () => {
        const { request } = fakeHost({
            ...me,
            "/api/graphql": { errors: [{ message: "Argument 'reviewStates' is not accepted" }] },
            [LIST]: page([listed(11)], 1),
        });

        await expect(driver.listInbox(request, "needsMyReview", 1)).resolves.toMatchObject({ items: [{ number: 11 }], total: 1 });
    });

    it("calls ready only what GitLab calls mergeable, and says when more may follow", async () => {
        const rows = [listed(11), listed(12, { detailed_merge_status: "not_approved" }), listed(13, { detailed_merge_status: "unchecked" })];
        const { calls, request } = fakeHost({ ...me, [LIST]: page(rows, 130, "2") });

        await expect(driver.listInbox(request, "readyToMerge", 1)).resolves.toMatchObject({ hasMore: true, items: [{ number: 11 }], total: 2 });
        expect(calls.at(-1)?.query).toMatchObject({ scope: "created_by_me", wip: "no" });
    });

    it("lists the user's own drafts", async () => {
        const { calls, request } = fakeHost({ ...me, [LIST]: page([], 0) });

        await driver.listInbox(request, "drafts", 1);

        expect(calls.at(-1)?.query).toMatchObject({ scope: "created_by_me", wip: "yes" });
    });

    describe("polled for one project", () => {
        const PROJECT_LIST = `${PROJECT}/merge_requests`;
        const list = { body: [listed(11), listed(12)], headers: { etag: 'W/"a"' } };

        it("asks once when nothing changed", async () => {
            const { calls, request } = fakeHost({ [PROJECT_LIST]: () => new Response(null, { status: 304 }) });

            await expect(driver.pollReviewRequests(request, REF.repository, { etag: 'W/"a"', login: "user2" })).resolves.toEqual({ status: "not_modified" });
            expect(calls.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual(['W/"a"']);
        });

        it("reads the whole list when the login is not known, and leaves out what is reviewed", async () => {
            const { calls, request } = fakeHost({ ...me, "/api/graphql": reviewed([1012]), [PROJECT_LIST]: list });

            await expect(driver.pollReviewRequests(request, REF.repository, { etag: 'W/"old"', login: null })).resolves.toMatchObject({
                etag: 'W/"a"',
                login: "user2",
                requested: [{ number: 11, repository: REF.repository }],
                status: "changed",
            });
            expect(calls.map(({ ifNoneMatch, path }) => [path, ifNoneMatch])).toEqual([
                ["/api/v4/user", undefined],
                [PROJECT_LIST, undefined],
                ["/api/graphql", undefined],
            ]);
        });
    });
});

it("names what a file holds at the head, a deleted file by what it held, and nothing for what is no file", async () => {
    const { calls, request } = fakeHost({
        "/api/graphql": {
            data: {
                project: {
                    repository: {
                        base: {
                            nodes: [
                                { oid: "old-a", path: "a.ts" },
                                { oid: "old-gone", path: "gone.ts" },
                            ],
                        },
                        head: { nodes: [{ oid: "new-a", path: "a.ts" }] },
                    },
                },
            },
        },
        [MR]: mergeRequest(),
    });
    const versions = await driver.readFileVersions?.(request, REF, { baseSha: START, headSha: HEAD }, ["a.ts", "gone.ts", "submodule"]);

    expect(versions).toEqual(
        new Map([
            ["a.ts", "new-a"],
            ["gone.ts", "removed:old-gone"],
        ]),
    );
    expect(calls.at(-1)?.json).toMatchObject({ variables: { base: START, head: HEAD, project: "group/sub/project" } });
});

it("lists commits from the oldest on, though the host starts with the newest", async () => {
    const commit = (id: number) => {
        return { author_name: "Ada", authored_date: "2026-10-01T10:00:00Z", id: String(id), message: "m" };
    };
    const newestFirst = Array.from({ length: 130 }, (_value, index) => commit(130 - index));
    const request: HostRequest = async (_path, options) => {
        const at = Number(options?.query?.["page"]);

        return Response.json(newestFirst.slice((at - 1) * 100, at * 100), { headers: { "x-total": "130" } });
    };
    const first = await driver.listCommits(request, REF, 1);
    const second = await driver.listCommits(request, REF, 2);

    expect(first.hasMore).toBe(true);
    expect(second.hasMore).toBe(false);
    expect([...first.commits, ...second.commits].map(({ sha }) => Number(sha))).toEqual(Array.from({ length: 130 }, (_value, index) => index + 1));
});

it("compares with the target branch only at the commit it was asked about", async () => {
    const { request } = fakeHost({ [`${MR}/commits`]: page([{}], 5), [MR]: mergeRequest({ diverged_commits_count: 3 }) });

    await expect(driver.compareWithBase(request, REF, "main", HEAD)).resolves.toEqual({ aheadBy: 5, behindBy: 3 });
    await expect(driver.compareWithBase(request, REF, "main", START)).rejects.toMatchObject({ status: 409 });
    await expect(driver.compareWithBase(request, REF, "develop", HEAD)).rejects.toMatchObject({ status: 409 });
});

it("refuses to list or count commits the host does not count, instead of showing the wrong end of them", async () => {
    const { request } = fakeHost({
        [`${MR}/commits`]: { body: [{}], headers: { "x-next-page": "2" } },
        [MR]: mergeRequest({ diverged_commits_count: 3 }),
    });

    await expect(driver.listCommits(request, REF, 1)).rejects.toMatchObject({ status: 422 });
    await expect(driver.compareWithBase(request, REF, "main", HEAD)).rejects.toMatchObject({ status: 422 });
});

it("sends the token to its own server only, also when that server redirects", async () => {
    const asked: string[] = [];
    const via = async (input: Request | string | URL): Promise<Response> => {
        asked.push(new URL(String(input instanceof Request ? input.url : input)).origin);

        return new Response(null, { headers: { location: "https://elsewhere.test/api/v4/user" }, status: 302 });
    };
    const request = createBoundRequester({ headers: driver.headers, origin: driver.apiOrigin, token: "glpat-test", via });

    await expect(driver.readLogin(request)).rejects.toBeInstanceOf(HostApiError);
    expect(asked).toEqual([ORIGIN]);
});

describe("an upload", () => {
    const FOLDER = "ab12".repeat(8);
    const FILE = `${PROJECT}/uploads/${FOLDER}/be%20fore.png`;
    const read = async (url: string) => {
        const { calls, request } = fakeHost({ [FILE]: () => new Response("png"), [MR]: mergeRequest() });
        const outcome = await driver
            .readUpload?.(request, REF, { commentId: null, url }, { range: "bytes=0-9", timeoutMs: 1 })
            .then(() => "read")
            .catch((error: { status: number }) => error.status);

        return { asked: calls.map(({ path }) => path), outcome };
    };

    it("is read from the project of the merge request, by either address GitLab gives it", async () => {
        const project = `${ORIGIN}/group/sub/project`;

        await expect(read(`${project}/uploads/${FOLDER}/be fore.png`)).resolves.toEqual({ asked: [FILE], outcome: "read" });
        await expect(read(`${ORIGIN}/-/project/5/uploads/${FOLDER}/be%20fore.png`)).resolves.toEqual({ asked: [MR, FILE], outcome: "read" });
    });

    it.each([
        ["another project", `/group/other/uploads/${FOLDER}/x.png`],
        ["another project by its number", `/-/project/6/uploads/${FOLDER}/x.png`],
        ["a path out of the uploads", `/group/sub/project/uploads/${FOLDER}/..%2f..%2fx.png`],
        ["no upload", "/group/sub/project/-/raw/main/x.png"],
    ])("of %s is refused, and never read", async (_name, path) => {
        const { asked, outcome } = await read(`${ORIGIN}${path}`);

        expect(outcome).toBe(404);
        expect(asked.filter((asking) => asking.includes("/uploads/"))).toEqual([]);
    });

    it("of another server is refused", async () => {
        await expect(read(`https://evil.test/group/sub/project/uploads/${FOLDER}/x.png`)).resolves.toEqual({ asked: [], outcome: 404 });
    });
});

it("reads and links on a server under a folder", async () => {
    const nested = createGitlabDriver({ basePath: "/gitlab", origin: ORIGIN });

    expect(nested.textRules("gitlab.example.com/gitlab/group/app")).toMatchObject({
        references: { commit: `${ORIGIN}/gitlab/group/app/-/commit/${ID}`, person: `${ORIGIN}/gitlab/${ID}` },
        uploads: { root: `${ORIGIN}/gitlab/group/app` },
    });
    expect(nested.checkoutOf({ number: 4, repository: "gitlab.example.com/gitlab/group/app" })).toEqual({
        cli: { name: "glab", repository: "group/app", server: "gitlab.example.com/gitlab" },
        headRef: "refs/merge-requests/4/head",
    });
    expect(nested.remotesOf("gitlab.example.com/gitlab/group/app")).toEqual({
        https: ["gitlab.example.com/gitlab/group/app"],
        ssh: [{ host: "gitlab.example.com", path: "group/app" }],
    });
});
