/** Reading GitLab issues; the shapes are those of its documentation and of public gitlab.com projects. */
import { describe, expect, it } from "vitest";

import type { IssueFilter } from "../issue-types";
import { ISSUE_ME, ISSUE_NOBODY } from "../issue-types";
import { createGitlabDriver } from "./gitlab";
import type { Answer } from "./gitlab-test-support";
import { fakeHost, ORIGIN, page, PROJECT, REF } from "./gitlab-test-support";

const issues = createGitlabDriver({ origin: ORIGIN }).issues!;
const ISSUES = `${PROJECT}/issues`;

const issue = (overrides: Record<string, unknown> = {}) => {
    return {
        _links: { closed_as_duplicate_of: null },
        assignees: [{ id: 1, username: "ada" }],
        author: { id: 2, username: "bob" },
        created_at: "2026-10-01T10:00:00Z",
        description: "It breaks",
        iid: 7,
        labels: [
            { color: "#D10069", name: "backend" },
            { color: "red", name: "odd" },
        ],
        merge_requests_count: 2,
        milestone: { title: "19.8" },
        references: { full: "group/sub/project#7" },
        state: "opened",
        title: "Broken",
        updated_at: "2026-10-02T10:00:00Z",
        user_notes_count: 4,
        web_url: `${ORIGIN}/group/sub/project/-/work_items/7`,
        ...overrides,
    };
};
const filterOf = (overrides: Partial<IssueFilter> = {}): IssueFilter => {
    return { labels: [], repository: REF.repository, state: "open", ...overrides };
};
const project = { issues_access_level: "enabled", path_with_namespace: "group/sub/renamed" };
const host = (routes: Record<string, Answer> = {}) =>
    fakeHost({ "/api/v4/user": { username: "me" }, [ISSUES]: page([issue()], 31, "2"), [PROJECT]: project, ...routes });

describe("a list of issues", () => {
    it("reads a page, and the project's name as it is now", async () => {
        await expect(issues.listIssues(host().request, filterOf(), null)).resolves.toMatchObject({
            endCursor: "2",
            hasMore: true,
            issuesEnabled: true,
            items: [
                {
                    assignees: ["ada"],
                    authorLogin: "bob",
                    commentCount: 4,
                    labels: [
                        { color: "D10069", name: "backend" },
                        { color: null, name: "odd" },
                    ],
                    number: 7,
                    openPullRequests: 2,
                    state: "open",
                },
            ],
            repository: "gitlab.example.com/group/sub/renamed",
            total: 31,
        });
    });

    it("sends every filter as a parameter of its own, whatever the text looks like", async () => {
        const { calls, request } = host();

        await issues.listIssues(
            request,
            filterOf({ assignee: ISSUE_NOBODY, author: ISSUE_ME, labels: ["a&state=all", "b"], state: "closed", text: " crash&scope=x author:ada " }),
            "3",
        );

        expect(calls.at(-1)?.query).toEqual({
            assignee_id: "None",
            author_username: "me",
            labels: "a&state=all,b",
            order_by: "updated_at",
            page: 3,
            per_page: 30,
            scope: "all",
            search: "crash&scope=x author:ada",
            sort: "desc",
            state: "closed",
            with_labels_details: "true",
        });

        await issues.listIssues(request, filterOf({ assignee: "none" }), null);

        // A person who is called that, not "nobody".
        expect(calls.at(-1)?.query).toMatchObject({ "assignee_username[]": "none" });
    });

    // GitLab reads these as "without a label", "with any label" and two labels.
    it.each(["None", " any", "a,b"])("finds nothing for a label that cannot be one: %j", async (label) => {
        const { calls, request } = host();

        await expect(issues.listIssues(request, filterOf({ labels: [label] }), null)).resolves.toMatchObject({ items: [], total: 0 });
        expect(calls.map(({ path }) => path)).toEqual([PROJECT]);
    });

    it("tells a project without issues from one with none", async () => {
        const disabled = { ...project, issues_access_level: "disabled" };

        await expect(issues.listIssues(host({ [PROJECT]: disabled }).request, filterOf(), null)).resolves.toMatchObject({ issuesEnabled: false, items: [] });
    });

    it("counts a list too long for GitLab to count, by its statistics", async () => {
        const { calls, request } = host({
            [`${PROJECT}/issues_statistics`]: { statistics: { counts: { all: 90_000, closed: 30_000, opened: 60_000 } } },
            [ISSUES]: { body: [issue()], headers: { "x-next-page": "2" } },
        });

        await expect(issues.listIssues(request, filterOf({ labels: ["backend"] }), null)).resolves.toMatchObject({ total: 60_000, truncated: true });
        expect(calls.at(-1)?.query).toEqual({ labels: "backend", scope: "all" });
    });
});

describe("one issue", () => {
    const NOTES = `${ISSUES}/7/notes`;
    const note = (id: number, overrides: Record<string, unknown> = {}) => {
        return { author: { id: 1, username: "ada" }, body: `note ${String(id)}`, created_at: "2026-10-01T10:00:00Z", id, system: false, ...overrides };
    };
    const closing = (iid: number, state: string, draft = false) => {
        return { draft, iid, references: { full: `group/other!${String(iid)}` }, state, title: "Fix" };
    };
    const detailHost = (row: Record<string, unknown> = {}) =>
        host({
            [`${ISSUES}/7/closed_by`]: [closing(1, "merged"), closing(2, "opened"), closing(3, "opened", true), closing(4, "closed")],
            [ISSUES]: [issue(row)],
            [NOTES]: page([note(1), note(2, { system: true }), note(3, { body: "x".repeat(30_000) })], 31, "2"),
        });

    it("gives its newest comments, oldest first", async () => {
        const { calls, request } = host({ [NOTES]: page([note(9), note(8, { system: true }), note(7)], 40, "2") });

        const newest = await issues.listNewestComments?.(request, { number: 7, repository: REF.repository });

        expect(newest?.map(({ id }) => id)).toEqual(["7", "9"]);
        expect(calls.at(-1)?.query).toMatchObject({ page: 1, per_page: 100, sort: "desc" });
    });

    it("comes with its first comments and what would close it", async () => {
        const { comments, detail } = await issues.getIssue(detailHost().request, { number: 7, repository: REF.repository });

        expect(detail).toMatchObject({ body: "It breaks", milestone: "19.8", openPullRequests: 2, repository: REF.repository });
        expect(detail.pullRequests.map(({ number, repository, state }) => [number, repository, state])).toEqual([
            [1, "gitlab.example.com/group/other", "merged"],
            [2, "gitlab.example.com/group/other", "open"],
            [3, "gitlab.example.com/group/other", "draft"],
            [4, "gitlab.example.com/group/other", "closed"],
        ]);
        expect(comments).toMatchObject({ endCursor: "2", hasMore: true });
        expect(comments.items.map(({ bodyTruncated, id }) => [id, bodyTruncated])).toEqual([
            ["1", false],
            ["3", true],
        ]);
    });

    it("says why it was closed only where GitLab does", async () => {
        const closedAs = async (link: string | null) => {
            const { request } = detailHost({ _links: { closed_as_duplicate_of: link }, state: "closed" });

            const { detail } = await issues.getIssue(request, { number: 7, repository: REF.repository });

            return detail.closedAs;
        };

        await expect(closedAs(`${ORIGIN}/api/v4/projects/1/issues/3`)).resolves.toBe("duplicate");
        await expect(closedAs(null)).resolves.toBeNull();
    });

    it("reads on from the page after the last one", async () => {
        const { calls, request } = detailHost();

        await issues.listComments(request, { number: 7, repository: REF.repository }, "2");

        expect(calls.at(-1)?.query).toMatchObject({ activity_filter: "only_comments", page: 2, sort: "asc" });
    });

    it("is not found when the list has none of that number, and an address that is none asks nothing", async () => {
        const { calls, request } = host({ [`${ISSUES}/7/closed_by`]: [], [ISSUES]: [], [NOTES]: [] });

        await expect(issues.getIssue(request, { number: 7, repository: REF.repository })).rejects.toMatchObject({ status: 404 });

        const asked = calls.length;

        await expect(issues.getIssue(request, { number: 0, repository: REF.repository })).rejects.toMatchObject({ status: 404 });
        await expect(issues.getIssue(request, { number: 7, repository: "gitlab.com/a/b" })).rejects.toMatchObject({ status: 404 });
        expect(calls).toHaveLength(asked);
    });
});

it("offers the labels and the active people to filter by, and the projects that have issues", async () => {
    const { calls, request } = host({
        "/api/v4/projects": [{ path_with_namespace: "group/sub/project" }, { path_with_namespace: "odd path/x" }],
        [`${PROJECT}/labels`]: [{ color: "#D10069", name: "backend" }],
        [`${PROJECT}/users`]: [
            { state: "active", username: "ada" },
            { state: "blocked", username: "bob" },
        ],
    });

    await expect(issues.listFilterOptions(request, REF.repository)).resolves.toEqual({ labels: [{ color: "D10069", name: "backend" }], people: ["ada"] });
    await expect(issues.listRepositories(request)).resolves.toEqual([REF.repository]);
    expect(calls.at(-1)?.query).toMatchObject({ membership: "true", with_issues_enabled: "true" });
});
