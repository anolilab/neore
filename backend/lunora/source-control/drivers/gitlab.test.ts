/** The answers are the examples of GitLab's API documentation, cut to the fields read. None was recorded from a live server. */
import { describe, expect, it } from "vitest";

import { createBoundRequester, HostApiError } from "../origin-fetch";
import type { HostRequest } from "../origin-fetch";
import { createGitlabReads } from "./gitlab";

const ORIGIN = "https://gitlab.example.com";
const REF = { number: 11, repository: "group/sub/project" };
const HEAD = "4803c71e6b1833ca72b8b26ef2ecd5adc8a38031";
const START = "7c9c2ead8a320fb7ba0b4e234bd9529a2614e306";
const PROJECT = "/api/v4/projects/group%2Fsub%2Fproject";
const MR = `${PROJECT}/merge_requests/11`;

type Answer = unknown | { body: unknown; headers: Record<string, string> };

const page = (body: unknown[], total: number, next = ""): Answer => {
    return { body, headers: { "x-next-page": next, "x-total": String(total) } };
};

/** A server that answers each path from `routes`, and records what was asked. */
const fakeHost = (routes: Record<string, Answer>) => {
    const calls: { path: string; query: Record<string, number | string> }[] = [];
    const request: HostRequest = async (path, options) => {
        calls.push({ path, query: options?.query ?? {} });

        if (!(path in routes)) {
            throw new HostApiError(`no route ${path}`, 404);
        }

        const answer = routes[path] as { body?: unknown; headers?: Record<string, string> };

        return answer.headers ? Response.json(answer.body, { headers: answer.headers }) : Response.json(answer);
    };

    return { calls, request };
};

const mergeRequest = (overrides: Record<string, unknown> = {}) => {
    return {
        author: { id: 1, username: "root" },
        created_at: "2026-10-01T10:00:00Z",
        description: "Fixes the thing",
        detailed_merge_status: "mergeable",
        diff_refs: { base_sha: "b".repeat(40), head_sha: HEAD, start_sha: START },
        draft: false,
        head_pipeline: { id: 6, project_id: 1 },
        iid: 11,
        merged_at: null,
        sha: HEAD,
        source_branch: "fix/thing",
        source_project_id: 5,
        state: "opened",
        target_branch: "main",
        target_project_id: 5,
        title: "Fix the thing",
        updated_at: "2026-10-02T10:00:00Z",
        web_url: `${ORIGIN}/group/sub/project/-/merge_requests/11`,
        ...overrides,
    };
};

const STATS = { data: { project: { mergeRequest: { commitCount: 2, diffStatsSummary: { additions: 10, deletions: 4, fileCount: 3 } } } } };

const driver = createGitlabReads({ origin: ORIGIN });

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
            repository: "group/sub/project",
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
        const mounted = createGitlabReads({ basePath: "gitlab", origin: ORIGIN });

        await expect(mounted.getPullRequest(request, REF)).resolves.toMatchObject({ url: `${ORIGIN}/gitlab/group/sub/project/-/merge_requests/11` });
    });

    it.each(["project", "../../user", "group/-/project", "group/pro ject", "group//project"])("asks the host nothing for the address %s", async (repo) => {
        const { calls, request } = fakeHost({});

        await expect(driver.getPullRequest(request, { number: 11, repository: repo })).rejects.toMatchObject({ status: 404 });
        await expect(driver.listThreads(request, { number: 11, repository: repo }, null)).rejects.toMatchObject({ status: 404 });
        await expect(driver.compareWithBase(request, { number: 11, repository: repo }, "main", HEAD)).rejects.toMatchObject({ status: 404 });
        expect(calls).toEqual([]);
        expect(driver.normalizeRepository(repo)).toBeNull();
    });
});

describe("checks", () => {
    const job = (id: number, name: string, status: string, extra = {}) => {
        return { allow_failure: false, id, name, status, web_url: `${ORIGIN}/group/sub/project/-/jobs/${String(id)}`, ...extra };
    };
    const pipeline = (id: number, project = 1) => `/api/v4/projects/${String(project)}/pipelines/${String(id)}`;

    it("lists each job as its own check, a child pipeline's jobs included", async () => {
        const { request } = fakeHost({
            [`${pipeline(6)}/bridges`]: page([{ ...job(9, "deploy", "failed"), downstream_pipeline: { id: 7, project_id: 1 } }], 1),
            [`${pipeline(6)}/jobs`]: page([job(1, "build", "success"), job(2, "lint", "failed", { allow_failure: true }), job(3, "e2e", "running")], 3),
            [`${pipeline(7)}/jobs`]: page([job(4, "smoke", "failed")], 1),
            [MR]: mergeRequest(),
        });
        const summary = await driver.listChecks(request, REF, HEAD);

        expect(summary.total).toBe(4);
        expect(summary.checks.map(({ id, name, required, state }) => [id, name, state, required])).toEqual([
            ["1/1", "build", "success", true],
            ["1/2", "lint", "failure", false],
            ["1/3", "e2e", "pending", true],
            ["1/4", "deploy / smoke", "failure", true],
        ]);
    });

    it("reads a fork's pipeline from the fork, and shows a pipeline of another project as one check", async () => {
        const { calls, request } = fakeHost({
            [`${pipeline(6, 42)}/bridges`]: page([{ ...job(9, "docs", "success"), downstream_pipeline: { id: 7, project_id: 99 } }], 1),
            [`${pipeline(6, 42)}/jobs`]: page([job(1, "build", "success")], 1),
            [MR]: mergeRequest({ head_pipeline: { id: 6, project_id: 42 } }),
        });
        const summary = await driver.listChecks(request, REF, HEAD);

        expect(summary.checks.map(({ id, name }) => [id, name])).toEqual([
            ["42/1", "build"],
            [null, "docs"],
        ]);
        expect(calls.some(({ path }) => path.includes("/projects/99/"))).toBe(false);
    });

    it("says how many jobs were not listed", async () => {
        const { request } = fakeHost({
            [`${pipeline(6)}/bridges`]: page([], 0),
            [`${pipeline(6)}/jobs`]: page([job(1, "build", "success")], 250, "2"),
            [MR]: mergeRequest(),
        });

        await expect(driver.listChecks(request, REF, HEAD)).resolves.toMatchObject({ total: 250 });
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
            [`${MR}/diffs`]: page([diff({}), diff({ new_path: "b.ts", old_path: "a.ts", renamed_file: true }), diff({ diff: "", too_large: true })], 3),
        });
        const { files, hasMore } = await driver.listFiles(request, REF, 1);

        expect(hasMore).toBe(false);
        expect(files.map(({ additions, deletions, patchState, previousPath, status }) => [additions, deletions, patchState, previousPath, status])).toEqual([
            [2, 1, "full", null, "modified"],
            [2, 1, "full", "a.ts", "renamed"],
            [0, 0, "host_omitted", null, "modified"],
        ]);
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
        const { request } = fakeHost({ [`${MR}/discussions`]: page(discussions, discussions.length), [MR]: mergeRequest() });

        return await driver.listThreads(request, REF, null);
    };

    it("reads a thread on a range, with the notes a person wrote", async () => {
        const position = { ...note().position, line_range: { end: { new_line: 14 }, start: { new_line: 10 } } };
        const { items } = await threadsOf([{ id: "abc", notes: [note({ position }), note({ id: 1129, system: true }), note({ id: 1130, position: null })] }]);

        expect(items).toMatchObject([{ canResolve: true, id: "abc", isOutdated: false, line: 14, path: "package.json", side: "new", startLine: 10 }]);
        expect(items[0]?.comments.map(({ id, url }) => [id, url])).toEqual([
            ["abc:1128", `${ORIGIN}/group/sub/project/-/merge_requests/11#note_1128`],
            ["abc:1130", `${ORIGIN}/group/sub/project/-/merge_requests/11#note_1130`],
        ]);
    });

    it("marks a thread left on an earlier commit as outdated, and a removed line as the old side", async () => {
        const { items } = await threadsOf([{ id: "abc", notes: [note({ position: { ...note().position, head_sha: START, new_line: null, old_line: 27 } })] }]);

        expect(items).toMatchObject([{ isOutdated: true, line: 27, side: "old" }]);
    });

    it("leaves out a discussion with no line", async () => {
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

it("lists the merge requests that name the user as a reviewer", async () => {
    const listed = { ...mergeRequest(), labels: ["bug"], references: { full: "group/sub/project!11" }, user_notes_count: 3 };
    const { calls, request } = fakeHost({
        "/api/v4/merge_requests": page([listed, { ...listed, web_url: "https://elsewhere.test/1" }], 2),
        "/api/v4/user": { username: "user2" },
    });

    await expect(driver.listInbox(request, "needsMyReview", 1)).resolves.toMatchObject({
        items: [{ commentCount: 3, labels: ["bug"], number: 11, repository: "group/sub/project" }],
        total: 2,
    });
    expect(calls.at(-1)?.query).toMatchObject({ reviewer_username: "user2", scope: "all", state: "opened" });
});

it("compares with the target branch only at the commit it was asked about", async () => {
    const { request } = fakeHost({ [`${MR}/commits`]: page([{}], 5), [MR]: mergeRequest({ diverged_commits_count: 3 }) });

    await expect(driver.compareWithBase(request, REF, "main", HEAD)).resolves.toEqual({ aheadBy: 5, behindBy: 3 });
    await expect(driver.compareWithBase(request, REF, "main", START)).rejects.toMatchObject({ status: 409 });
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
