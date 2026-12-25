/** Comments on a GitHub pull request and the runs it holds back, against the shapes of GitHub's documentation. */
import { describe, expect, it } from "vitest";

import type { HostRequest } from "../origin-fetch";
import { COMMENT_CHANGED_REASON } from "../types";
import { githubDriver } from "./github";

const REF = { number: 7, repository: "octo/hello" };
const SHA = "a".repeat(40);

/** A host that answers by method and path, and records what was asked. */
const host = (routes: Record<string, unknown>) => {
    const sent: { json: unknown; query: Record<string, number | string>; route: string }[] = [];
    const request: HostRequest = async (path, options = {}) => {
        const route = `${options.method ?? "GET"} ${path}`;

        sent.push({ json: options.json, query: options.query ?? {}, route });

        return Response.json(routes[route] ?? {});
    };

    return { request, sent };
};

const node = (id: number, extra: Record<string, unknown> = {}) => {
    return {
        author: { login: "ada" },
        body: "Looks good",
        createdAt: "2026-10-01T10:00:00Z",
        fullDatabaseId: String(id),
        url: `https://github.com/octo/hello/pull/7#issuecomment-${String(id)}`,
        viewerCanUpdate: true,
        viewerDidAuthor: true,
        ...extra,
    };
};

describe("the comments on a pull request as a whole", () => {
    it("lists them with ids of their own, and lets only the author change one", async () => {
        const comments = {
            nodes: [node(1), node(2, { viewerDidAuthor: false }), node(3, { body: "x".repeat(20_001) }), { broken: true }],
            pageInfo: { endCursor: "next", hasNextPage: true },
            totalCount: 90,
        };
        const { request } = host({ "POST /graphql": { data: { repository: { pullRequest: { comments } } } } });
        const page = await githubDriver.listDiscussions?.(request, REF, null);

        expect(page).toMatchObject({ endCursor: "next", hasMore: true, total: 90 });
        expect(page?.items.flatMap((item) => item.comments.map((comment) => [comment.id, comment.canEdit, comment.bodyTruncated]))).toEqual([
            ["issue-1", true, undefined],
            ["issue-2", undefined, undefined],
            ["issue-3", true, true],
        ]);
    });

    it("reports a comment whose answer cannot be read as unconfirmed, not failed", async () => {
        const { request } = host({ "POST /repos/octo/hello/issues/7/comments": { unexpected: true } });

        await expect(githubDriver.postComment?.(request, REF, "hi")).rejects.toMatchObject({ unconfirmed: true });
    });
});

describe("changing a comment", () => {
    const edit = { body: "Better words", bodyAtRead: "First\nline" };
    const own = { body: "First\r\nline", user: { login: "Ada" } };

    it.each([
        ["issue-12", "/repos/octo/hello/issues/comments/12", { issue_url: "https://api.github.com/repos/octo/hello/issues/7" }],
        ["34", "/repos/octo/hello/pulls/comments/34", { pull_request_url: "https://api.github.com/repos/octo/hello/pulls/7" }],
    ])("writes %s at its own address", async (id, path, link) => {
        const { request, sent } = host({ [`GET ${path}`]: { ...own, ...link }, "GET /user": { login: "ada" } });

        await githubDriver.editComment?.(request, REF, id, edit);

        expect(sent.at(-1)).toMatchObject({ json: { body: "Better words" }, route: `PATCH ${path}` });
    });

    it.each([
        ["someone else's", { user: { login: "grace" } }, { status: 403 }],
        ["one changed since it was read", { body: "Newer" }, { detail: COMMENT_CHANGED_REASON, status: 409 }],
        ["one of another pull request", { issue_url: "https://api.github.com/repos/octo/hello/issues/17" }, { status: 404 }],
    ])("writes nothing to %s", async (_what, stored, refusal) => {
        const { request, sent } = host({
            "GET /repos/octo/hello/issues/comments/12": { ...own, issue_url: "https://api.github.com/repos/octo/hello/issues/7", ...stored },
            "GET /user": { login: "ada" },
        });

        await expect(githubDriver.editComment?.(request, REF, "issue-12", edit)).rejects.toMatchObject(refusal);
        expect(sent.filter(({ route }) => route.startsWith("PATCH"))).toEqual([]);
    });

    it("asks nothing for an id that is not one", async () => {
        const { request, sent } = host({});

        await expect(githubDriver.editComment?.(request, REF, "issue-1/../2", edit)).rejects.toMatchObject({ status: 404 });
        expect(sent).toEqual([]);
    });
});

describe("runs waiting for approval", () => {
    it("lists those of the head and starts one", async () => {
        const run = { event: "pull_request", html_url: "https://github.com/octo/hello/actions/runs/5", id: 5, name: "CI" };
        const { request, sent } = host({
            "GET /repos/octo/hello/actions/runs": { workflow_runs: [run, { ...run, html_url: "https://evil.test/5", id: 6, name: null }] },
        });

        await expect(githubDriver.listRunsAwaitingApproval?.(request, REF, SHA)).resolves.toEqual([
            { id: "5", name: "CI", url: "https://github.com/octo/hello/actions/runs/5" },
            { id: "6", name: "pull_request", url: null },
        ]);
        expect(sent[0]?.query).toMatchObject({ head_sha: SHA, status: "action_required" });

        await githubDriver.approveRun?.(request, REF, "5");

        expect(sent.at(-1)?.route).toBe("POST /repos/octo/hello/actions/runs/5/approve");
        await expect(githubDriver.approveRun?.(request, REF, "5/../6")).rejects.toMatchObject({ status: 404 });
    });
});

describe("the newest comment by someone else", () => {
    const SINCE = Date.UTC(2026, 11, 2);
    const changed = (login: string, updated: string, type = "User") => {
        return { updated_at: updated, user: { login, type } };
    };

    it("is the last one written or edited, on the pull request or on its files", async () => {
        const { request, sent } = host({
            "GET /repos/octo/hello/issues/7/comments": [changed("bob", "2026-12-02T10:00:00Z")],
            "GET /repos/octo/hello/pulls/7/comments": [changed("bob", "2026-12-03T10:00:00Z")],
            "GET /user": { login: "ada" },
        });

        await expect(githubDriver.newestNoteAt(request, REF, SINCE)).resolves.toBe(Date.UTC(2026, 11, 3, 10));
        expect(sent.map(({ query }) => query["since"]).filter(Boolean)).toEqual(["2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z"]);
    });

    it("is none of the user's own, a bot's, or one already seen", async () => {
        const { request } = host({
            "GET /repos/octo/hello/issues/7/comments": [changed("ada", "2026-12-03T10:00:00Z"), changed("ci[bot]", "2026-12-03T10:00:00Z", "Bot")],
            // The host's `since` holds the moment itself.
            "GET /repos/octo/hello/pulls/7/comments": [changed("bob", "2026-12-02T00:00:00Z")],
            "GET /user": { login: "ada" },
        });

        await expect(githubDriver.newestNoteAt(request, REF, SINCE)).resolves.toBeNull();
    });
});

it("says how git reaches a pull request", () => {
    expect(githubDriver.checkoutOf(REF)).toEqual({ cli: { name: "gh", repository: "octo/hello", server: "github.com" }, headRef: "refs/pull/7/head" });
    expect(githubDriver.remotesOf("octo/hello")).toEqual({ https: ["github.com/octo/hello"], ssh: [{ host: "github.com", path: "octo/hello" }] });
});
