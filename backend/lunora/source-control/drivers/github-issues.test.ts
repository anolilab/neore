/** Reading GitHub issues against recorded response shapes, not live GitHub: what is asked for, and what a row and an issue become. */
import { describe, expect, it } from "vitest";

import { ISSUE_ME, ISSUE_NOBODY } from "../issue-types";
import type { HostRequest } from "../origin-fetch";
import { githubIssueReader, issueSearch } from "./github-issues";

const REPO = "octo/hello";
const BASE = { labels: [], repository: REPO, state: "open" as const };

interface Sent {
    path: string;
    query?: string;
    variables: Record<string, unknown>;
}

/** Answers `/graphql` with each of `answers` in turn (the last one again after that) and `/user` with a login. */
const host = (...answers: unknown[]) => {
    const sent: Sent[] = [];
    const request: HostRequest = async (path, options) => {
        const body = options?.json as { query?: string; variables?: Record<string, unknown> } | undefined;

        sent.push({ path, ...(body?.query !== undefined && { query: body.query }), variables: body?.variables ?? {} });

        if (path === "/user") {
            return Response.json({ login: "octocat" });
        }

        return Response.json(answers.length > 1 ? answers.shift() : answers[0]);
    };

    return { request, sent };
};

const issue = (over: Record<string, unknown> = {}) => {
    return {
        assignees: { nodes: [{ login: "ada" }] },
        author: { __typename: "User", login: "grace" },
        comments: { totalCount: 4 },
        createdAt: "2026-11-01T00:00:00Z",
        labels: { nodes: [{ color: "d73a4a", name: "bug" }] },
        number: 12,
        openPullRequests: { totalCount: 1 },
        state: "OPEN",
        stateReason: null,
        title: "It breaks",
        updatedAt: "2026-11-02T00:00:00Z",
        url: "https://github.com/octo/hello/issues/12",
        ...over,
    };
};

const listed = (nodes: unknown[], over: { count?: number; enabled?: boolean; name?: string } = {}) => {
    return {
        data: {
            repository: { hasIssuesEnabled: over.enabled ?? true, nameWithOwner: over.name ?? REPO },
            search: { issueCount: over.count ?? nodes.length, nodes, pageInfo: { endCursor: "next", hasNextPage: true } },
        },
    };
};

describe("issueSearch", () => {
    it.each([
        ["the state alone", {}, "repo:octo/hello is:issue state:open sort:updated-desc"],
        ["every state", { state: "all" as const }, "repo:octo/hello is:issue sort:updated-desc"],
        ["people", { assignee: "ada", author: "grace" }, "repo:octo/hello is:issue state:open author:grace assignee:ada sort:updated-desc"],
        ["the signed-in person", { assignee: ISSUE_ME }, "repo:octo/hello is:issue state:open assignee:octocat sort:updated-desc"],
        ["nobody", { assignee: ISSUE_NOBODY }, "repo:octo/hello is:issue state:open no:assignee sort:updated-desc"],
        ["an app", { author: "renovate[bot]" }, "repo:octo/hello is:issue state:open author:app/renovate sort:updated-desc"],
        [
            "labels, each its own condition",
            { labels: ["bug", 'say "hi"'] },
            String.raw`repo:octo/hello is:issue state:open label:"bug" label:"say \"hi\"" sort:updated-desc`,
        ],
        ["plain words", { text: "  crash   on ünicode " }, "repo:octo/hello is:issue state:open crash on ünicode sort:updated-desc"],
        ["a phrase", { text: '"exact words" more' }, 'repo:octo/hello is:issue state:open "exact words" more sort:updated-desc'],
    ])("asks for %s", (_name, over, expected) => {
        expect(issueSearch({ ...BASE, ...over }, REPO, "octocat")).toBe(expected);
    });

    it("quotes text the host would read as its own syntax, so it cannot widen the search", () => {
        expect(issueSearch({ ...BASE, text: 'repo:other/private is:pr -bug a OR b "x' }, REPO)).toBe(
            'repo:octo/hello is:issue state:open "repo:other/private" "is:pr" "-bug" a "OR" b x sort:updated-desc',
        );
    });
});

it("reads the newest comments in one request, oldest of them first", async () => {
    const comment = (id: string) => {
        return { author: { login: "ada" }, body: id, createdAt: "2026-11-01T00:00:00Z", id, isMinimized: false };
    };
    const comments = { nodes: [comment("99"), comment("100")], pageInfo: { endCursor: "end", hasNextPage: false } };
    const { request, sent } = host({ data: { repository: { issue: { comments } } } });

    const newest = await githubIssueReader.listNewestComments?.(request, { number: 12, repository: REPO });

    expect(newest?.map(({ body }) => body)).toEqual(["99", "100"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.query).toContain("comments(last: 100)");
});

describe("listIssues", () => {
    it("lists a page in one request, with its rows mapped", async () => {
        const { request, sent } = host(listed([issue(), issue({ number: 13, state: "CLOSED", stateReason: "NOT_PLANNED" })], { count: 1200 }));
        const page = await githubIssueReader.listIssues(request, BASE, "cursor");

        expect(sent).toHaveLength(1);
        expect(sent[0]?.variables).toMatchObject({ after: "cursor", name: "hello", owner: "octo" });
        expect(page).toMatchObject({ endCursor: "next", hasMore: true, issuesEnabled: true, repository: REPO, total: 1200, truncated: true });
        expect(page.items[0]).toEqual({
            assignees: ["ada"],
            authorLogin: "grace",
            closedAs: null,
            commentCount: 4,
            createdAt: Date.parse("2026-11-01T00:00:00Z"),
            labels: [{ color: "d73a4a", name: "bug" }],
            number: 12,
            openPullRequests: 1,
            state: "open",
            title: "It breaks",
            updatedAt: Date.parse("2026-11-02T00:00:00Z"),
            url: "https://github.com/octo/hello/issues/12",
        });
        expect(page.items[1]).toMatchObject({ closedAs: "not_planned", state: "closed" });
    });

    it("keeps a deleted author, an app, a bad colour and a foreign link from reaching the page as they are", async () => {
        const { request } = host(
            listed([
                issue({ author: null, labels: { nodes: [{ color: "red;x", name: "odd" }, null] }, url: "https://evil.example/12" }),
                issue({ author: { __typename: "Bot", login: "renovate" }, number: 13 }),
                { __typename: "PullRequest" },
            ]),
        );
        const { items } = await githubIssueReader.listIssues(request, BASE, null);

        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({ authorLogin: "ghost", labels: [{ color: null, name: "odd" }], url: "https://github.com/octo/hello/issues/12" });
        expect(items[1]?.authorLogin).toBe("renovate[bot]");
    });

    it("searches a renamed repository under its new name", async () => {
        const { request, sent } = host(listed([], { name: "octo/renamed" }), listed([issue()], { name: "octo/renamed" }));
        const page = await githubIssueReader.listIssues(request, BASE, null);

        expect(sent.map((entry) => entry.variables.search)).toEqual([
            "repo:octo/hello is:issue state:open sort:updated-desc",
            "repo:octo/renamed is:issue state:open sort:updated-desc",
        ]);
        expect(page).toMatchObject({ repository: "octo/renamed", total: 1 });
    });

    it("tells a repository it cannot see from one with no matches", async () => {
        const unseen = host({ data: { repository: null, search: null }, errors: [{ message: "Could not resolve", type: "NOT_FOUND" }] });

        await expect(githubIssueReader.listIssues(unseen.request, BASE, null)).rejects.toMatchObject({ status: 404 });
        await expect(githubIssueReader.listIssues(unseen.request, { ...BASE, repository: "octo/../x" }, null)).rejects.toMatchObject({ status: 404 });
        expect(unseen.sent).toHaveLength(1);
    });

    it("asks who is signed in only for a filter on them", async () => {
        const { request, sent } = host(listed([]));

        await githubIssueReader.listIssues(request, { ...BASE, author: ISSUE_ME }, null);

        expect(sent.map((entry) => entry.path)).toEqual(["/user", "/graphql"]);
    });
});

describe("getIssue", () => {
    const comment = (over: Record<string, unknown> = {}) => {
        return {
            author: { __typename: "User", login: "ada" },
            body: "Same here",
            createdAt: "2026-11-02T00:00:00Z",
            id: "c1",
            isMinimized: false,
            ...over,
        };
    };

    const answered = (over: Record<string, unknown> = {}) => {
        return {
            data: {
                repository: {
                    issue: {
                        ...issue(),
                        body: "Steps",
                        closedByPullRequestsReferences: {
                            nodes: [
                                { isDraft: true, number: 20, repository: { nameWithOwner: REPO }, state: "OPEN", title: "Fix it" },
                                { isDraft: false, number: 19, repository: { nameWithOwner: "octo/fork" }, state: "MERGED", title: "First try" },
                            ],
                        },
                        comments: { nodes: [comment()], pageInfo: { endCursor: "c", hasNextPage: false }, totalCount: 1 },
                        milestone: { title: "v2" },
                        repository: { nameWithOwner: REPO },
                        ...over,
                    },
                },
            },
        };
    };

    it("reads the issue, its linked pull requests and its first comments in one request", async () => {
        const { request, sent } = host(answered());
        const { comments, detail } = await githubIssueReader.getIssue(request, { number: 12, repository: REPO });

        expect(sent).toHaveLength(1);
        expect(detail).toMatchObject({
            body: "Steps",
            bodyTruncated: false,
            commentCount: 1,
            milestone: "v2",
            pullRequests: [
                { number: 20, repository: REPO, state: "draft" },
                { number: 19, repository: "octo/fork", state: "merged" },
            ],
        });
        expect(comments).toMatchObject({ hasMore: false, items: [{ authorLogin: "ada", body: "Same here", hidden: false }] });
    });

    it("cuts long text and leaves out the text of a hidden comment", async () => {
        const { request } = host(
            answered({
                body: "x".repeat(70_000),
                comments: { nodes: [comment({ body: "spam", isMinimized: true })], pageInfo: { endCursor: null, hasNextPage: false }, totalCount: 1 },
            }),
        );
        const { comments, detail } = await githubIssueReader.getIssue(request, { number: 12, repository: REPO });

        expect(detail.bodyTruncated).toBe(true);
        expect(detail.body).toHaveLength(60_000);
        expect(comments.items[0]).toMatchObject({ body: "", hidden: true });
    });
});

describe("listRepositories", () => {
    it("offers only repositories that have issues", async () => {
        const nodes = [{ hasIssuesEnabled: true, nameWithOwner: "octo/hello" }, { hasIssuesEnabled: false, nameWithOwner: "octo/fork" }, null];

        expect(await githubIssueReader.listRepositories(host({ data: { viewer: { repositories: { nodes } } } }).request)).toEqual(["octo/hello"]);
    });
});
