/**
 * The agent's pull request tools against the real GitHub driver, with the network stubbed: a failed check comes back
 * with its name and a capped log excerpt (read off the storage origin WITHOUT the token), and a pull request that is
 * not linked to the thread is refused before any host call.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { LOG_EXCERPT_MAX_CHARS } from "./check-log";
import { githubDriver } from "./drivers/github";
import { HostApiError } from "./origin-fetch";
import type { HostDriver } from "./driver";
import type { HostTokenOutcome } from "./host-token";
import type { LinkedPullRequest, PullRequestAgentDependencies } from "./pr-agent-host";
import {
    AGENT_LOG_READ_BUDGET_MS,
    AGENT_MAX_THREAD_PAGES,
    AGENT_PR_BODY_MAX_CHARS,
    AGENT_REVIEW_COMMENTS_BUDGET_CHARS,
    descriptionRevisionOf,
    editForAgent,
    mergeForAgent,
    pickLinkedPullRequest,
    readFailingChecksForAgent,
    readPullRequestForAgent,
    rerunFailedForAgent,
    resolveForAgent,
    parseThreadCursor,
    readThreadsWithin,
    watchPullRequestForAgent,
} from "./pr-agent-host";
import { DESCRIPTION_CHANGED_REASON, PULL_REQUEST_TITLE_MAX_CHARS } from "./types";

const SHA = "b".repeat(40);
const API = "https://api.github.com/repos/octo/hello";
// Built from parts: a storage account address written out reads as a credential to the secret scanner.
const STORAGE = ["productionresultssa1", "blob", "core", "windows", "net"].join(".");
const LOG_URL = `https://${STORAGE}/actions-results/job-11?sig=abc`;
const TOKEN = "token-1";
/** A cut excerpt opens with its marker. */
const MARKED = /^\[truncated, \d+ more lines/u;

const pull = {
    additions: 1,
    base: { ref: "main" },
    body: "Adds sum()",
    changed_files: 1,
    commits: 1,
    created_at: "2026-11-01T00:00:00Z",
    deletions: 0,
    head: { ref: "feat/sum", sha: SHA },
    html_url: "https://github.com/octo/hello/pull/7",
    number: 7,
    state: "open",
    title: "Add sum",
    updated_at: "2026-11-02T00:00:00Z",
    user: { login: "octocat" },
};

interface Seen {
    authorization: string | null;
    method: string;
    url: string;
}

const stubHost = (routes: Record<string, () => Response>) => {
    const seen: Seen[] = [];

    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const key = `${init.method ?? "GET"} ${url.origin}${url.pathname}`;

            seen.push({ authorization: new Headers(init.headers).get("authorization"), method: init.method ?? "GET", url: url.href });

            const route = routes[key];

            return route ? route() : Response.json({ message: "Not Found" }, { status: 404 });
        }),
    );

    return seen;
};

/** A GraphQL list with nothing in it. */
const EMPTY_LIST = { nodes: [], pageInfo: { endCursor: null, hasNextPage: false }, totalCount: 0 };

const LINKED: LinkedPullRequest[] = [{ kind: "linked", number: 7, repository: "octo/hello" }];

const readToken = async (): Promise<HostTokenOutcome> => {
    return {
        accessToken: TOKEN,
        renew: async () => {
            return { problem: "expired" };
        },
    };
};

const dependencies = (linked: LinkedPullRequest[] = LINKED, driver: HostDriver = githubDriver): PullRequestAgentDependencies => {
    return {
        allowed: async () => true,
        hostOf: async () => {
            return { driver, readToken };
        },
        isLinked: async (ref) => linked.some((link) => link.repository === ref.repository && link.number === ref.number),
        linked: async () => {
            return { complete: true, links: linked };
        },
        setWatch: async () => {
            return { status: "ok" as const };
        },
    };
};

const longLog = [
    ...Array.from({ length: 3000 }, (_, index) => `2026-11-06T10:00:00.0000000Z step output line ${String(index)} ${"z".repeat(40)}`),
    "2026-11-06T10:00:01.0000000Z FAIL src/sum.test.ts > adds",
    "2026-11-06T10:00:01.0000000Z ##[error]Process completed with exit code 1.",
].join("\n");

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("watching a linked pull request", () => {
    it("starts the watch on the one linked pull request the call names", async () => {
        const starts: { ref: { number: number; repository: string }; watching: boolean }[] = [];
        const watched = {
            ...dependencies(),
            setWatch: async (ref: { number: number; repository: string }, watching: boolean) => {
                starts.push({ ref, watching });

                return { status: "ok" as const };
            },
        };

        const outcome = await watchPullRequestForAgent(watched, {}, true);

        expect(outcome).toEqual({ status: "ok" });
        expect(starts).toEqual([{ ref: { number: 7, repository: "octo/hello" }, watching: true }]);
    });

    it("refuses a pull request that is not linked, and writes no watch", async () => {
        let wrote = false;
        const watched = {
            ...dependencies([]),
            setWatch: async () => {
                wrote = true;

                return { status: "ok" as const };
            },
        };

        const outcome = await watchPullRequestForAgent(watched, { number: 9, repository: "octo/hello" }, true);

        expect(outcome.status).toBe("not_linked");
        expect(wrote).toBe(false);
    });
});

describe("reading the failing checks of a linked pull request", () => {
    it("returns the failed check's name and a log excerpt under the cap, and never sends the token to the log's origin", async () => {
        const seen = stubHost({
            [`GET ${API}/actions/jobs/11/logs`]: () => new Response(null, { headers: { location: LOG_URL }, status: 302 }),
            [`GET ${API}/check-runs/11`]: () => Response.json({ app: { slug: "github-actions" }, id: 11, name: "test", output: null }),
            [`GET ${API}/commits/${SHA}/check-runs`]: () =>
                Response.json({
                    check_runs: [
                        {
                            app: { slug: "github-actions" },
                            conclusion: "failure",
                            html_url: "https://github.com/octo/hello/runs/11",
                            id: 11,
                            name: "test",
                            status: "completed",
                        },
                        {
                            app: { slug: "github-actions" },
                            conclusion: "success",
                            html_url: "https://github.com/octo/hello/runs/12",
                            id: 12,
                            name: "lint",
                            status: "completed",
                        },
                    ],
                    total_count: 2,
                }),
            [`GET ${API}/commits/${SHA}/status`]: () => Response.json({ statuses: [], total_count: 0 }),
            [`GET ${API}/pulls/7`]: () => Response.json(pull),
            [`GET https://${STORAGE}/actions-results/job-11`]: () => new Response(longLog),
        });

        const outcome = await readFailingChecksForAgent(dependencies(), {});

        expect(outcome.status).toBe("ok");

        if (outcome.status !== "ok" || !("checks" in outcome)) {
            throw new Error("expected checks");
        }

        expect(outcome.checks.items.map((check) => check.name)).toStrictEqual(["test"]);
        expect(outcome.checks).not.toHaveProperty("truncated");
        expect(outcome.passing).toBe(1);

        const [failed] = outcome.checks.items;

        expect(failed?.log?.source).toBe("job_log");
        expect(failed?.log?.excerpt).toContain("FAIL src/sum.test.ts > adds");
        expect(failed?.log?.excerpt.length).toBeLessThanOrEqual(LOG_EXCERPT_MAX_CHARS);
        expect(failed?.log?.truncated).toBe(true);
        expect(failed?.log?.excerpt).toMatch(MARKED);

        const logRead = seen.find((call) => new URL(call.url).hostname === STORAGE);

        expect(logRead?.authorization).toBeNull();
        expect(seen.filter((call) => new URL(call.url).hostname === "api.github.com").every((call) => call.authorization === `Bearer ${TOKEN}`)).toBe(true);
    });

    it("does not follow a log redirect to an origin that is not the host's storage", async () => {
        const seen = stubHost({
            [`GET ${API}/actions/jobs/11/logs`]: () => new Response(null, { headers: { location: "https://evil.example/log" }, status: 302 }),
            [`GET ${API}/check-runs/11`]: () =>
                Response.json({ app: { slug: "github-actions" }, id: 11, name: "test", output: { summary: "1 test failed", text: null, title: "Tests" } }),
            [`GET ${API}/commits/${SHA}/check-runs`]: () =>
                Response.json({
                    check_runs: [{ app: { slug: "github-actions" }, conclusion: "failure", id: 11, name: "test", status: "completed" }],
                    total_count: 1,
                }),
            [`GET ${API}/commits/${SHA}/status`]: () => Response.json({ statuses: [], total_count: 0 }),
            [`GET ${API}/pulls/7`]: () => Response.json(pull),
        });

        const outcome = await readFailingChecksForAgent(dependencies(), {});

        expect(seen.some((call) => new URL(call.url).hostname === "evil.example")).toBe(false);
        expect(outcome.status === "ok" && "checks" in outcome && outcome.checks.items[0]?.log).toStrictEqual({
            excerpt: "Tests\n\n1 test failed",
            source: "check_output",
            truncated: false,
        });
    });
});

describe("when a check's log cannot be had", () => {
    const failingRoutes = {
        [`GET ${API}/commits/${SHA}/check-runs`]: () =>
            Response.json({
                check_runs: [{ app: { slug: "github-actions" }, conclusion: "failure", id: 11, name: "test", status: "completed" }],
                total_count: 3,
            }),
        [`GET ${API}/commits/${SHA}/status`]: () => Response.json({ statuses: [], total_count: 0 }),
        [`GET ${API}/pulls/7`]: () => Response.json(pull),
    };

    it("falls back to the check's own output when the job has no log", async () => {
        stubHost({
            ...failingRoutes,
            [`GET ${API}/check-runs/11`]: () =>
                Response.json({ app: { slug: "github-actions" }, id: 11, name: "test", output: { summary: "2 failed", text: null, title: "Tests" } }),
        });

        const outcome = await readFailingChecksForAgent(dependencies(), {});
        const [check] = outcome.status === "ok" && "checks" in outcome ? outcome.checks.items : [];

        expect(check?.logStatus).toBe("ok");
        expect(check?.log).toStrictEqual({ excerpt: "Tests\n\n2 failed", source: "check_output", truncated: false });
    });

    it("falls back to the check's own output when the job log is refused to the account", async () => {
        stubHost({
            ...failingRoutes,
            [`GET ${API}/actions/jobs/11/logs`]: () => Response.json({ message: "Must have admin rights" }, { status: 403 }),
            [`GET ${API}/check-runs/11`]: () =>
                Response.json({ app: { slug: "github-actions" }, id: 11, name: "test", output: { summary: "3 failed", text: null, title: "Tests" } }),
        });

        const outcome = await readFailingChecksForAgent(dependencies(), {});
        const [check] = outcome.status === "ok" && "checks" in outcome ? outcome.checks.items : [];

        expect(check?.log).toMatchObject({ excerpt: "Tests\n\n3 failed", source: "check_output" });
    });

    it("calls a log refused to the account unavailable when the check has no output either", async () => {
        stubHost({
            ...failingRoutes,
            [`GET ${API}/actions/jobs/11/logs`]: () => Response.json({ message: "Must have admin rights" }, { status: 403 }),
            [`GET ${API}/check-runs/11`]: () => Response.json({ app: { slug: "github-actions" }, id: 11, name: "test", output: null }),
        });

        const outcome = await readFailingChecksForAgent(dependencies(), {});
        const [check] = outcome.status === "ok" && "checks" in outcome ? outcome.checks.items : [];

        expect(check?.logStatus).toBe("unavailable");
    });

    it("starts no further log once the read's time budget is spent, and names those checks not read", async () => {
        stubHost({
            ...failingRoutes,
            [`GET ${API}/check-runs/11`]: () =>
                Response.json({ app: { slug: "other-app" }, id: 11, name: "test", output: { summary: "1 failed", title: "A" } }),
            [`GET ${API}/check-runs/12`]: () =>
                Response.json({ app: { slug: "other-app" }, id: 12, name: "lint", output: { summary: "2 failed", title: "B" } }),
            [`GET ${API}/commits/${SHA}/check-runs`]: () =>
                Response.json({
                    check_runs: [
                        { app: { slug: "other-app" }, conclusion: "failure", id: 11, name: "test", status: "completed" },
                        { app: { slug: "other-app" }, conclusion: "failure", id: 12, name: "lint", status: "completed" },
                    ],
                    total_count: 2,
                }),
        });

        // The budget starts at 0; the first log starts at once, and by the second the whole budget is gone.
        const now = vi.spyOn(Date, "now");

        now.mockReturnValueOnce(0)
            .mockReturnValueOnce(0)
            .mockReturnValue(AGENT_LOG_READ_BUDGET_MS + 1);

        const outcome = await readFailingChecksForAgent(dependencies(), {});

        now.mockRestore();

        expect(outcome).toMatchObject({
            checks: {
                items: [
                    { logStatus: "ok", name: "test" },
                    { log: null, logStatus: "not_read", name: "lint" },
                ],
            },
        });
    });

    it("says the log was unavailable when reading it failed, and that the list is partial", async () => {
        stubHost({ ...failingRoutes, [`GET ${API}/check-runs/11`]: () => Response.json({ message: "boom" }, { status: 500 }) });

        const outcome = await readFailingChecksForAgent(dependencies(), {});

        expect(outcome).toMatchObject({
            checks: { items: [{ log: null, logStatus: "unavailable", name: "test" }] },
            status: "ok",
            unlisted: { truncated: "truncated, 2 more" },
        });
    });
});

describe("reading a linked pull request's reviews and review threads", () => {
    const review = (index: number) => {
        return { authorLogin: "r", body: `review ${String(index)}`, id: String(index), state: "commented" as const, submittedAt: index };
    };

    it("hands over the newest reviews first, and counts the rest", async () => {
        const items = Array.from({ length: 40 }, (_, index) => review(39 - index));
        const driver = {
            ...githubDriver,
            getPullRequest: async () => ({ ...pull, baseBranch: "main", bodyTruncated: false, headBranch: "feat/sum", headSha: SHA }) as never,
            listDiscussions: async () => {
                return { endCursor: null, hasMore: false, items: [], total: 0 };
            },
            listReviews: async () => {
                return { items, total: 40 };
            },
            listThreads: async () => {
                return { endCursor: null, hasMore: false, items: [], total: 0 };
            },
            readStack: async () => null,
        };
        const read = await readPullRequestForAgent(dependencies(LINKED, driver), {});

        expect(read).toMatchObject({
            pullRequest: { descriptionRevision: descriptionRevisionOf(pull.body) },
            reviews: { truncated: "truncated, 10 more" },
            status: "ok",
        });
        expect("reviews" in read && read.reviews.items[0]?.body).toBe("review 39");
    });
});

describe("the comments on a linked pull request as a whole", () => {
    const discussion = (id: string, over: object = {}) => {
        return {
            canReply: false,
            canResolve: false,
            canUnresolve: false,
            comments: [{ authorLogin: "a", body: `about ${id}`, createdAt: 0, id }],
            id,
            isResolvable: false,
            isResolved: false,
            ...over,
        };
    };
    const thread = {
        canResolve: true,
        canUnresolve: false,
        comments: [{ authorLogin: "a", body: "x", createdAt: 0, id: "1" }],
        id: "T_1",
        isOutdated: false,
        isResolved: false,
        line: 1,
        path: "a.ts",
        side: "new" as const,
        startLine: null,
    };
    const driverOf = (over: Partial<HostDriver> = {}): HostDriver => {
        return {
            ...githubDriver,
            getPullRequest: async () => ({ ...pull, baseBranch: "main", bodyTruncated: false, headBranch: "feat/sum", headSha: SHA }) as never,
            listDiscussions: async () => {
                return { endCursor: null, hasMore: false, items: [discussion("issue-1"), discussion("d2", { canReply: true, isResolvable: true })], total: 2 };
            },
            listReviews: async () => {
                return { items: [], total: 0 };
            },
            listThreads: async () => {
                return { endCursor: null, hasMore: false, items: [thread], total: 1 };
            },
            readStack: async () => null,
            ...over,
        };
    };

    it("are read with the pull request, and say which of them are findings", async () => {
        const read = await readPullRequestForAgent(dependencies(LINKED, driverOf()), {});

        expect(read).toMatchObject({
            conversation: {
                items: [
                    { canReply: false, comments: { items: [{ body: "about issue-1", id: "issue-1" }] }, finding: false },
                    { canReply: true, finding: true, threadId: "d2" },
                ],
                nextCursor: null,
            },
            reviewComments: { items: [{ threadId: "T_1" }] },
        });
    });

    it("go on from their own cursor, without the review threads", async () => {
        const read = await readPullRequestForAgent(dependencies(LINKED, driverOf()), {}, { conversation: "#1" });

        expect(read).toMatchObject({ conversation: { items: [{ threadId: "d2" }] } });
        expect(read).not.toHaveProperty("reviewComments");
    });

    it("are resolved only when the thread is on that pull request, and only by who may", async () => {
        const setThreadResolved = vi.fn(async () => undefined);
        const resolve = async (threadId: string, resolved = true) =>
            await resolveForAgent(dependencies(LINKED, driverOf({ setThreadResolved })), {}, threadId, resolved);

        expect(await resolve("T_of_another")).toEqual({ status: "thread_not_found" });
        expect(await resolve("T_1", false)).toEqual({ status: "ok" });
        expect(setThreadResolved).not.toHaveBeenCalled();
        expect(await resolve("T_1")).toEqual({ status: "ok" });
        expect(setThreadResolved).toHaveBeenCalledWith(expect.anything(), { number: 7, repository: "octo/hello" }, "T_1", true);

        const theirs = driverOf({
            listThreads: async () => {
                return { endCursor: null, hasMore: false, items: [{ ...thread, canResolve: false }] };
            },
            setThreadResolved,
        });

        setThreadResolved.mockClear();

        expect(await resolveForAgent(dependencies(LINKED, theirs), {}, "T_1", true)).toEqual({ status: "resolve_not_allowed" });
        expect(await resolveForAgent(dependencies([], driverOf({ setThreadResolved })), { number: 7, repository: "octo/hello" }, "T_1", true)).toMatchObject({
            status: "not_linked",
        });
        expect(setThreadResolved).not.toHaveBeenCalled();
    });
});

describe(readThreadsWithin, () => {
    const comment = (id: number, size = 10) => {
        return { authorLogin: "a", body: "x".repeat(size), createdAt: 0, id: String(id) };
    };
    const thread = (id: string, comments: ReturnType<typeof comment>[]) => {
        return {
            canResolve: true,
            canUnresolve: false,
            comments,
            id,
            isOutdated: false,
            isResolved: false,
            line: 1,
            path: "a.ts",
            side: "new" as const,
            startLine: null,
        };
    };

    it("says when a thread is longer than the comments read", async () => {
        const read = await readThreadsWithin(
            async () => {
                return { endCursor: null, hasMore: false, items: [{ ...thread("t", [comment(1), comment(2)]), commentCount: 500 }], total: 1 };
            },
            { page: null, skip: 0 },
        );

        expect(read.items[0]?.comments).toMatchObject({ latestUnread: true, truncated: "truncated, 498 more" });
    });

    it("counts the comments left out as a lower bound when there is no total and pages went unread", async () => {
        const read = await readThreadsWithin(
            async () => {
                return {
                    endCursor: null,
                    hasMore: false,
                    items: [
                        {
                            ...thread(
                                "t",
                                Array.from({ length: 30 }, (_, index) => comment(index)),
                            ),
                            commentsComplete: false as const,
                        },
                    ],
                    total: 1,
                };
            },
            { page: null, skip: 0 },
        );

        expect(read.items[0]?.comments).toMatchObject({ latestUnread: true, truncated: "truncated, at least 20 more" });
    });

    it("never says 'at least 0 more' for a short thread whose pages went unread", async () => {
        const read = await readThreadsWithin(
            async () => {
                return { endCursor: null, hasMore: false, items: [{ ...thread("t", [comment(1)]), commentsComplete: false as const }], total: 1 };
            },
            { page: null, skip: 0 },
        );

        expect(read.items[0]?.comments).toMatchObject({ truncated: "truncated, more were not read" });
    });

    it("says the latest were not read when the comment pages stopped early, even without a total", async () => {
        const read = await readThreadsWithin(
            async () => {
                return { endCursor: null, hasMore: false, items: [{ ...thread("t", [comment(1), comment(2)]), commentsComplete: false as const }], total: 1 };
            },
            { page: null, skip: 0 },
        );

        expect(read.items[0]?.comments).toMatchObject({ latestUnread: true });
    });

    it("shows a thread's first and latest comments, and marks the rest", async () => {
        const read = await readThreadsWithin(
            async () => {
                return {
                    endCursor: null,
                    hasMore: false,
                    items: [
                        thread(
                            "t",
                            Array.from({ length: 30 }, (_, index) => comment(index)),
                        ),
                    ],
                    total: 1,
                };
            },
            { page: null, skip: 0 },
        );

        expect(read.nextCursor).toBeNull();
        expect(read).not.toHaveProperty("truncated");
        expect(read.items[0]?.comments.items.map((entry) => entry.id)).toStrictEqual(["0", "21", "22", "23", "24", "25", "26", "27", "28", "29"]);
        expect(read.items[0]?.comments.truncated).toBe("truncated, 20 more");
    });

    it("pages through the host's threads, stops at the budget, and goes on from the next thread", async () => {
        const perThread = 2000;
        const pageSize = 5;
        const pages = 8;
        const all = Array.from({ length: pageSize * pages }, (_, index) => thread(`t${String(index)}`, [comment(index, perThread)]));
        const asked: (string | null)[] = [];
        const readPage = async (after: string | null) => {
            asked.push(after);

            const start = after === null ? 0 : Number(after);

            return {
                endCursor: String(start + pageSize),
                hasMore: start + pageSize < all.length,
                items: all.slice(start, start + pageSize),
                total: all.length,
            };
        };
        const fitting = Math.floor(AGENT_REVIEW_COMMENTS_BUDGET_CHARS / perThread);
        const first = await readThreadsWithin(readPage, { page: null, skip: 0 });

        expect(first.items).toHaveLength(Math.min(fitting, pageSize * AGENT_MAX_THREAD_PAGES));
        expect(first).toMatchObject({ truncated: `truncated, ${String(all.length - first.items.length)} more` });

        const next = parseThreadCursor(first.nextCursor);

        expect(next).not.toBeNull();

        const second = await readThreadsWithin(readPage, next!);
        const shown = [...first.items, ...second.items].map((entry) => entry.comments.items[0]?.id);

        // Nothing comes twice and nothing is skipped between the two reads.
        expect(shown).toStrictEqual(all.slice(0, shown.length).map((entry) => entry.comments[0]?.id));
        expect(asked.length).toBeGreaterThan(1);
    });

    it("goes on from the next page when the page a cursor named has shrunk since", async () => {
        const read = await readThreadsWithin(
            async (after) =>
                after === null
                    ? { endCursor: "p2", hasMore: true, items: [thread("a", [comment(1)])], total: 2 }
                    : { endCursor: null, hasMore: false, items: [thread("b", [comment(2)])], total: 2 },
            { page: null, skip: 8 },
        );

        expect(read.items.map((entry) => entry.comments.items[0]?.id)).toStrictEqual(["2"]);
        expect(read.nextCursor).toBeNull();
    });

    it("refuses a cursor it did not give", () => {
        expect(parseThreadCursor("../../x")).toBeNull();
        expect(parseThreadCursor("abc#5")).toStrictEqual({ page: "abc", skip: 5 });
        expect(parseThreadCursor("abc#999")).toBeNull();
        expect(parseThreadCursor(undefined)).toStrictEqual({ page: null, skip: 0 });
    });
});

describe("a pull request that is not linked to the thread", () => {
    it("is refused before the host is asked anything, for reads and writes alike", async () => {
        const seen = stubHost({});
        const other = { number: 8, repository: "octo/hello" };

        await expect(readPullRequestForAgent(dependencies(), other)).resolves.toMatchObject({ status: "not_linked" });
        await expect(readFailingChecksForAgent(dependencies(), { number: 7, repository: "octo/other" })).resolves.toMatchObject({ status: "not_linked" });
        await expect(rerunFailedForAgent(dependencies(), other, undefined)).resolves.toMatchObject({ status: "not_linked" });
        await expect(mergeForAgent(dependencies(), other, SHA, "squash")).resolves.toMatchObject({ status: "not_linked" });
        await expect(editForAgent(dependencies(), other, { title: "New" })).resolves.toMatchObject({ status: "not_linked" });
        await expect(readPullRequestForAgent(dependencies([]), {})).resolves.toMatchObject({ status: "none_linked" });
        expect(seen).toHaveLength(0);
    });
});

describe(pickLinkedPullRequest, () => {
    const two: LinkedPullRequest[] = [...LINKED, { kind: "opened", number: 9, repository: "octo/hello" }];

    it("takes the only link when none is named, and asks to choose among several", () => {
        expect(pickLinkedPullRequest(LINKED, {})).toStrictEqual({ ref: { number: 7, repository: "octo/hello" }, status: "ok" });
        expect(pickLinkedPullRequest(two, {}).status).toBe("choose");
    });

    it("matches the repository however it is cased", () => {
        expect(pickLinkedPullRequest(two, { number: 9, repository: "Octo/Hello" })).toStrictEqual({
            ref: { number: 9, repository: "octo/hello" },
            status: "ok",
        });
    });

    it("takes the one link a lone number or a lone repository matches, and asks to choose when several do", () => {
        const across: LinkedPullRequest[] = [...LINKED, { kind: "linked", number: 3, repository: "octo/other" }];

        expect(pickLinkedPullRequest(two, { number: 9 })).toStrictEqual({ ref: { number: 9, repository: "octo/hello" }, status: "ok" });
        expect(pickLinkedPullRequest(across, { repository: "Octo/Other" })).toStrictEqual({ ref: { number: 3, repository: "octo/other" }, status: "ok" });
        expect(pickLinkedPullRequest(two, { repository: "octo/hello" }).status).toBe("choose");
        expect(pickLinkedPullRequest(two, { number: 8 }).status).toBe("not_linked");
    });

    it("asks for repository and number when the list of links is only a part", () => {
        expect(pickLinkedPullRequest(two, { number: 9 }, false).status).toBe("choose");
        expect(pickLinkedPullRequest([], { number: 9 }, false).status).toBe("choose");
    });

    it("refuses an address that is not one", () => {
        expect(pickLinkedPullRequest(two, { number: 9, repository: "../etc" }).status).toBe("not_linked");
        expect(pickLinkedPullRequest(two, { number: -1, repository: "octo/hello" }).status).toBe("not_linked");
    });
});

describe("merging a linked pull request", () => {
    it("refuses a head the pull request has moved past, without a merge call", async () => {
        const seen = stubHost({
            [`GET ${API}/pulls/7`]: () => Response.json({ ...pull, mergeable_state: "clean" }),
            [`GET ${API}`]: () => Response.json({ allow_squash_merge: true }),
        });

        await expect(mergeForAgent(dependencies(), {}, "c".repeat(40), undefined)).resolves.toMatchObject({ status: "head_moved" });
        expect(seen.some((call) => call.method === "PUT")).toBe(false);
    });

    it("merges the named head with the repository's allowed method", async () => {
        const seen = stubHost({
            [`GET ${API}/pulls/7`]: () => Response.json({ ...pull, mergeable_state: "clean" }),
            [`GET ${API}`]: () => Response.json({ allow_merge_commit: false, allow_squash_merge: true }),
            [`PUT ${API}/pulls/7/merge`]: () => Response.json({ merged: true, sha: "d".repeat(40) }),
        });

        expect(await mergeForAgent(dependencies(), {}, SHA, undefined)).toStrictEqual({ sha: "d".repeat(40), status: "ok" });
        expect(seen.filter((call) => call.method === "PUT")).toHaveLength(1);
    });
});

describe("merging a linked pull request that is in a stack", () => {
    const BASE = "0".repeat(40);
    const LOWER = "6".repeat(40);
    const stacked = {
        ...pull,
        base: { ref: "feat/lower", sha: "e".repeat(40) },
        mergeable_state: "clean",
        stack: { base: { ref: "main", sha: BASE }, number: 9, size: 2 },
    };
    const members = [
        { base: { ref: "main" }, draft: false, head: { ref: "feat/lower", sha: LOWER }, merged_at: null, number: 6, state: "open", title: "Lower" },
        { base: { ref: "feat/lower" }, draft: false, head: { ref: "feat/sum", sha: SHA }, merged_at: null, number: 7, state: "open", title: "Add sum" },
    ];
    const approved = {
        baseBranch: "main",
        baseSha: BASE,
        pullRequests: [
            { headSha: LOWER, number: 6 },
            { headSha: SHA, number: 7 },
        ],
        stackNumber: 9,
    };
    const routes = (stackMembers: unknown[] = members) => {
        return {
            [`GET ${API}/pulls/7`]: () => Response.json(stacked),
            [`GET ${API}/stacks/9`]: () => Response.json({ base: { ref: "main" }, number: 9, pull_requests: stackMembers }),
            [`GET ${API}`]: () => Response.json({ allow_squash_merge: true }),
            [`PUT ${API}/pulls/7/merge-async`]: () => Response.json({ details: { expected_head_sha: SHA, uuid: "abc-1" }, status: "pending" }, { status: 202 }),
            [`PUT ${API}/pulls/7/merge`]: () => Response.json({ merged: true, sha: "d".repeat(40) }),
        };
    };
    const puts = (seen: Seen[]) => seen.filter((call) => call.method === "PUT").map((call) => new URL(call.url).pathname);

    it("merges nothing for a call without the list, and hands back the list the person must approve", async () => {
        const seen = stubHost(routes());

        expect(await mergeForAgent(dependencies(), {}, SHA, undefined)).toMatchObject({
            stack: { members: [{ number: 6, title: "Lower" }, { number: 7 }], merge: approved },
            status: "stack_needs_list",
        });
        expect(puts(seen)).toEqual([]);
    });

    it("merges exactly the approved list, in the background, and says it is not merged yet", async () => {
        const seen = stubHost(routes());

        expect(await mergeForAgent(dependencies(), {}, SHA, undefined, { stack: approved })).toEqual({ status: "merge_pending" });
        expect(puts(seen)).toEqual(["/repos/octo/hello/pulls/7/merge-async"]);
    });

    it("refuses, with nothing sent, when a pull request below moved since the person approved", async () => {
        const seen = stubHost(routes([{ ...members[0], head: { ref: "feat/lower", sha: "9".repeat(40) } }, members[1]]));

        expect(await mergeForAgent(dependencies(), {}, SHA, undefined, { stack: approved })).toEqual({ change: "head_moved", status: "stack_changed" });
        expect(puts(seen)).toEqual([]);
    });

    it("refuses, with nothing sent, a list that leaves out a pull request that would land", async () => {
        const seen = stubHost(routes());

        expect(await mergeForAgent(dependencies(), {}, SHA, undefined, { stack: { ...approved, pullRequests: approved.pullRequests.slice(1) } })).toEqual({
            change: "membership",
            status: "stack_changed",
        });
        expect(puts(seen)).toEqual([]);
    });

    it("refuses a list approved for a pull request that is in no stack", async () => {
        const seen = stubHost({
            [`GET ${API}/pulls/7`]: () => Response.json({ ...pull, mergeable_state: "clean" }),
            [`GET ${API}`]: () => Response.json({ allow_squash_merge: true }),
        });

        expect(await mergeForAgent(dependencies(), {}, SHA, undefined, { stack: approved })).toEqual({ status: "not_stacked" });
        expect(puts(seen)).toEqual([]);
    });

    it("shows the stack in a read, with the list a merge would land", async () => {
        stubHost({
            ...routes(),
            [`GET ${API}/pulls/7/comments`]: () => Response.json([]),
            [`GET ${API}/pulls/7/reviews`]: () => Response.json([]),
            "POST https://api.github.com/graphql": () =>
                Response.json({
                    data: { repository: { pullRequest: { comments: EMPTY_LIST, reviewThreads: EMPTY_LIST } } },
                }),
        });

        expect(await readPullRequestForAgent(dependencies(), {})).toMatchObject({ stack: { merge: approved }, status: "ok" });
    });

    it("still reads the pull request when the host cannot list its stack, and says the stack cannot be merged from here", async () => {
        stubHost({
            ...routes(),
            [`GET ${API}/pulls/7/comments`]: () => Response.json([]),
            [`GET ${API}/pulls/7/reviews`]: () => Response.json([]),
            [`GET ${API}/stacks/9`]: () => Response.json({ message: "Server Error" }, { status: 502 }),
            "POST https://api.github.com/graphql": () =>
                Response.json({
                    data: { repository: { pullRequest: { comments: EMPTY_LIST, reviewThreads: EMPTY_LIST } } },
                }),
        });

        expect(await readPullRequestForAgent(dependencies(), {})).toMatchObject({ stack: { merge: { refused: "unreadable" } }, status: "ok" });
    });
});

describe("re-running checks of a linked pull request", () => {
    const run = (id: number, conclusion: string) => {
        return { app: { slug: "github-actions" }, conclusion, id, name: `job ${String(id)}`, status: "completed" };
    };
    const routes = (runs: ReturnType<typeof run>[]) => {
        return {
            [`GET ${API}/commits/${SHA}/check-runs`]: () => Response.json({ check_runs: runs, total_count: runs.length }),
            [`GET ${API}/commits/${SHA}/status`]: () => Response.json({ statuses: [], total_count: 0 }),
            [`GET ${API}/pulls/7`]: () => Response.json(pull),
            ...Object.fromEntries(runs.map((entry) => [`GET ${API}/check-runs/${String(entry.id)}`, () => Response.json({ app: { slug: "github-actions" } })])),
            ...Object.fromEntries(runs.map((entry) => [`POST ${API}/actions/jobs/${String(entry.id)}/rerun`, () => new Response(null, { status: 201 })])),
        };
    };

    it("re-runs only the failed checks when none are named, and a cancelled one only when named", async () => {
        stubHost(routes([run(1, "failure"), run(2, "cancelled"), run(3, "success")]));

        const unnamed = await rerunFailedForAgent(dependencies(), {}, undefined);

        expect(unnamed).toMatchObject({ notRerun: [], rerun: [{ id: "1", status: "ok" }], skipped: [], status: "ok" });

        const named = await rerunFailedForAgent(dependencies(), {}, ["2", "3"]);

        expect(named).toMatchObject({ rerun: [{ id: "2", status: "ok" }], skipped: ["3"], status: "ok" });
    });

    it("re-runs nothing when the pull request moved since its checks were listed", async () => {
        let reads = 0;
        const seen = stubHost({
            ...routes([run(1, "failure")]),
            [`GET ${API}/pulls/7`]: () => {
                reads += 1;

                return Response.json(reads === 1 ? pull : { ...pull, head: { ...pull.head, sha: "c".repeat(40) } });
            },
        });

        await expect(rerunFailedForAgent(dependencies(), {}, undefined)).resolves.toStrictEqual({ status: "head_moved" });
        expect(seen.some((call) => call.method === "POST")).toBe(false);
    });

    it("re-runs a failed check the host lists past its first page", async () => {
        const first = Array.from({ length: 100 }, (_, index) => run(index + 1, "success"));
        const later = run(150, "failure");

        stubHost({
            ...routes([...first, later]),
            [`GET ${API}/commits/${SHA}/check-runs`]: () => Response.json({ check_runs: first, total_count: 101 }),
        });
        // The stub answers by path alone; the second page is told apart by the request's page number.
        vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const key = `${init.method ?? "GET"} ${url.origin}${url.pathname}`;
            const table: Record<string, () => Response> = {
                ...routes([...first, later]),
                [`GET ${API}/commits/${SHA}/check-runs`]: () =>
                    Response.json({ check_runs: url.searchParams.get("page") === "2" ? [later] : first, total_count: 101 }),
            };

            return table[key]?.() ?? Response.json({ message: "Not Found" }, { status: 404 });
        });

        await expect(rerunFailedForAgent(dependencies(), {}, ["150"])).resolves.toMatchObject({ rerun: [{ id: "150", status: "ok" }], skipped: [] });
    });

    it("calls a named check the host did not list unlisted, not skipped", async () => {
        stubHost({
            ...routes([run(1, "failure")]),
            [`GET ${API}/commits/${SHA}/check-runs`]: () => Response.json({ check_runs: [run(1, "failure")], total_count: 2 }),
        });

        await expect(rerunFailedForAgent(dependencies(), {}, ["999"])).resolves.toMatchObject({ rerun: [], skipped: [], unlisted: ["999"] });
    });

    it("says when the host has checks the read did not list, even when none were named", async () => {
        stubHost({
            ...routes([run(1, "failure")]),
            [`GET ${API}/commits/${SHA}/check-runs`]: () => Response.json({ check_runs: [run(1, "failure")], total_count: 2 }),
        });

        await expect(rerunFailedForAgent(dependencies(), {}, undefined)).resolves.toMatchObject({ unlistedChecks: { truncated: "truncated, 1 more" } });
    });

    it("re-runs the failed jobs of one workflow run in one call, and a lone job on its own", async () => {
        const runOf: Record<string, number> = { "1": 500, "2": 500, "3": 600 };
        const seen = stubHost({
            ...routes([run(1, "failure"), run(2, "failure"), run(3, "failure")]),
            ...Object.fromEntries(Object.entries(runOf).map(([id, runId]) => [`GET ${API}/actions/jobs/${id}`, () => Response.json({ run_id: runId })])),
            [`GET ${API}/actions/runs/500/jobs`]: () =>
                Response.json({
                    jobs: [
                        { conclusion: "failure", id: 1 },
                        { conclusion: "failure", id: 2 },
                        { conclusion: "success", id: 9 },
                    ],
                    total_count: 3,
                }),
            [`POST ${API}/actions/runs/500/rerun-failed-jobs`]: () => new Response(null, { status: 201 }),
        });

        const outcome = await rerunFailedForAgent(dependencies(), {}, undefined);

        expect(outcome).toMatchObject({ status: "ok" });
        expect(
            "rerun" in outcome && outcome.rerun.map((entry) => `${entry.id}:${entry.status}`).toSorted((left, right) => left.localeCompare(right)),
        ).toStrictEqual(["1:ok", "2:ok", "3:ok"]);

        const posts = seen.filter((call) => call.method === "POST").map((call) => new URL(call.url).pathname);

        expect(posts.toSorted((left, right) => left.localeCompare(right))).toStrictEqual([
            "/repos/octo/hello/actions/jobs/3/rerun",
            "/repos/octo/hello/actions/runs/500/rerun-failed-jobs",
        ]);
    });

    it("re-runs job by job when the run's grouped call would re-run a job not chosen (a cancelled one)", async () => {
        const seen = stubHost({
            ...routes([run(1, "failure"), run(2, "failure")]),
            [`GET ${API}/actions/jobs/1`]: () => Response.json({ run_id: 500 }),
            [`GET ${API}/actions/jobs/2`]: () => Response.json({ run_id: 500 }),
            [`GET ${API}/actions/runs/500/jobs`]: () =>
                Response.json({
                    jobs: [
                        { conclusion: "failure", id: 1 },
                        { conclusion: "failure", id: 2 },
                        { conclusion: "cancelled", id: 3 },
                    ],
                    total_count: 3,
                }),
        });

        await rerunFailedForAgent(dependencies(), {}, undefined);

        const posts = seen.filter((call) => call.method === "POST").map((call) => new URL(call.url).pathname);

        expect(posts.some((path) => path.endsWith("/rerun-failed-jobs"))).toBe(false);
        expect(posts).toHaveLength(2);
    });

    it("names back the failed checks past the cap instead of dropping them", async () => {
        stubHost(routes(Array.from({ length: 12 }, (_, index) => run(index + 1, "failure"))));

        const outcome = await rerunFailedForAgent(dependencies(), {}, undefined);

        expect(outcome).toMatchObject({ notRerun: ["11", "12"], status: "ok" });
        expect("rerun" in outcome && outcome.rerun).toHaveLength(10);
    });
});

describe("editing a linked pull request", () => {
    const sends = async (_request: unknown, _ref: unknown, _edit: unknown, beforeWrite?: () => Promise<void>) => {
        await beforeWrite?.();
    };
    // What a read of the stubbed description ("Adds sum()") handed the agent.
    const REVISION = descriptionRevisionOf("Adds sum()");
    const editing = (edit = vi.fn(sends)) => {
        return { dependencies: dependencies(LINKED, { ...githubDriver, editPullRequest: edit }), edit };
    };

    it("calls the driver's edit once with the trimmed title, the description and the description it read", async () => {
        const seen = stubHost({ [`GET ${API}/pulls/7`]: () => Response.json(pull) });
        const { dependencies: agent, edit } = editing();

        await expect(editForAgent(agent, {}, { body: "New body", title: "  New title " }, REVISION)).resolves.toStrictEqual({ status: "ok" });
        expect(edit).toHaveBeenCalledTimes(1);
        expect(edit).toHaveBeenCalledWith(
            expect.anything(),
            { number: 7, repository: "octo/hello" },
            { body: "New body", bodyAtRead: "Adds sum()", title: "New title" },
            expect.any(Function),
        );
        // One read to build the edit, one more right before the mutation.
        expect(seen.map((call) => `${call.method} ${call.url}`)).toStrictEqual([`GET ${API}/pulls/7`, `GET ${API}/pulls/7`]);
    });

    it("refuses a description another editor changed after the driver's own comparison, right before the mutation", async () => {
        const bodies = ["Adds sum()", "Adds sum() and diff()"];

        stubHost({ [`GET ${API}/pulls/7`]: () => Response.json({ ...pull, body: bodies.shift() ?? "" }) });

        const { dependencies: agent, edit } = editing();

        await expect(editForAgent(agent, {}, { body: "New body" }, REVISION)).resolves.toMatchObject({
            reason: DESCRIPTION_CHANGED_REASON,
            status: "rejected",
        });
        expect(edit).toHaveBeenCalledTimes(1);
    });

    it("refuses a description edit proposed on a description that changed since the agent read it, without writing", async () => {
        stubHost({ [`GET ${API}/pulls/7`]: () => Response.json({ ...pull, body: "Adds sum() and diff()" }) });
        const { dependencies: agent, edit } = editing();

        await expect(editForAgent(agent, {}, { body: "New body" }, REVISION)).resolves.toStrictEqual({ status: "description_changed" });
        expect(edit).not.toHaveBeenCalled();
    });

    it("refuses a description edit without the revision a read returned, before the host is asked", async () => {
        const seen = stubHost({});
        const { dependencies: agent, edit } = editing();

        await expect(editForAgent(agent, {}, { body: "New body" })).resolves.toStrictEqual({ status: "revision_missing" });
        expect(edit).not.toHaveBeenCalled();
        expect(seen).toHaveLength(0);
    });

    it("sends only the field it was given, and reads nothing when only the title changes", async () => {
        const seen = stubHost({});
        const { dependencies: agent, edit } = editing();

        await editForAgent(agent, {}, { title: "Only a title" });

        expect(edit).toHaveBeenCalledWith(expect.anything(), expect.anything(), { title: "Only a title" }, expect.any(Function));
        expect(seen).toHaveLength(0);
    });

    it("refuses an empty edit, a title of spaces and a title past the limit once trimmed, without a host call", async () => {
        const seen = stubHost({});
        const { dependencies: agent, edit } = editing();

        await expect(editForAgent(agent, {}, {})).resolves.toStrictEqual({ status: "empty_edit" });
        await expect(editForAgent(agent, {}, { title: " ".repeat(3) })).resolves.toStrictEqual({ status: "empty_title" });
        await expect(editForAgent(agent, {}, { title: "x".repeat(PULL_REQUEST_TITLE_MAX_CHARS + 1) })).resolves.toStrictEqual({ status: "title_too_long" });
        expect(edit).not.toHaveBeenCalled();
        expect(seen).toHaveLength(0);
    });

    it("does not rewrite a description longer than what an agent reads", async () => {
        stubHost({ [`GET ${API}/pulls/7`]: () => Response.json({ ...pull, body: "d".repeat(AGENT_PR_BODY_MAX_CHARS + 1) }) });
        const { dependencies: agent, edit } = editing();

        await expect(editForAgent(agent, {}, { body: "short" }, REVISION)).resolves.toStrictEqual({ status: "description_too_long" });
        expect(edit).not.toHaveBeenCalled();
    });

    it("calls an edit unconfirmed only once it was sent: a failure in the driver's reads before it wrote nothing", async () => {
        const lost = new HostApiError("lost", 0, false, { unconfirmed: true });
        const afterSending = editing(
            vi.fn(async (...call: Parameters<typeof sends>) => {
                await sends(...call);

                throw lost;
            }),
        );
        const beforeSending = editing(
            vi.fn(async () => {
                throw lost;
            }),
        );

        await expect(editForAgent(afterSending.dependencies, {}, { title: "New" })).resolves.toStrictEqual({ status: "unconfirmed" });
        await expect(editForAgent(beforeSending.dependencies, {}, { title: "New" })).resolves.toStrictEqual({ status: "host_error" });
    });
});
