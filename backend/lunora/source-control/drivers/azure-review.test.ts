import { describe, expect, it } from "vitest";

import { COMMENT_CHANGED_REASON } from "../types";
import { ADA, BASE, CONNECTION, driver, GRACE, HEAD, listed, organization, ORIGIN, PROJECT_ID, pull, PULL, REF, REPO_ID } from "./azure.fixtures";

const ME = "/acme/_apis/connectionData";
const THREADS = `${PULL}/threads`;
const ITERATIONS = `${PULL}/iterations`;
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
        const { request } = organization({
            [ME]: CONNECTION,
            [THREADS]: listed(thread({ id: 200, status: "unknown", threadContext: null }), ...many.slice(1)),
        });
        const first = await driver.listDiscussions?.(request, REF, null);

        expect(first).toMatchObject({ endCursor: "100", hasMore: true, total: 101 });
        // A thread nobody gave a status is a remark, not something to settle.
        expect(first?.items.slice(0, 2)).toMatchObject([{ isResolvable: false }, { isResolvable: true }]);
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

    it("names the push each approval was given on, when asked for the commits", async () => {
        const routes = {
            [ITERATIONS]: listed(
                { createdDate: "2026-12-01T00:00:00Z", id: 1, sourceRefCommit: { commitId: BASE } },
                { createdDate: "2026-12-02T00:00:00Z", id: 2, sourceRefCommit: { commitId: HEAD } },
            ),
            [PULL]: pull({ reviewers: [{ ...GRACE, vote: 10 }] }),
        };
        const commitAt = async (at: string) => {
            const { items } = await driver.listReviews(organization({ ...routes, [THREADS]: listed(voted("10", at)) }).request, REF, { commits: true });

            return items[0]?.commitSha;
        };

        await expect(commitAt("2026-12-01T10:00:00Z")).resolves.toBe(BASE);
        await expect(commitAt("2026-12-02T10:00:00Z")).resolves.toBe(HEAD);
        await expect(commitAt("2026-11-30T10:00:00Z")).resolves.toBeUndefined();

        const plain = organization({ [PULL]: routes[PULL], [THREADS]: listed(voted("10", "2026-12-01T10:00:00Z")) });

        await expect(driver.listReviews(plain.request, REF)).resolves.toMatchObject({ total: 1 });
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

    it("looks on through a large team, and does not call someone a stranger it did not get to", async () => {
        const crowd = Array.from({ length: 500 }, (_, index) => {
            return {
                identity: { ...member, id: `x${String(index)}`, uniqueName: `p${String(index)}@acme.test` },
            };
        });
        const { request, sent } = organization({ ...routes, [`${TEAMS}/one/members`]: [listed(...crowd), listed({ identity: member })] });

        await driver.requestReviewers(request, REF, ["linus@acme.test"]);
        expect(sent.filter((entry) => entry.path.endsWith("/members")).map((entry) => entry.query["$skip"])).toEqual(["0", "500"]);

        const endless = organization({ ...routes, [`${TEAMS}/one/members`]: listed(...crowd) });

        await expect(driver.requestReviewers(endless.request, REF, ["linus@acme.test"])).rejects.toMatchObject({
            detail: expect.stringContaining("more people than are looked through"),
            status: 422,
        });
        expect(endless.writes()).toEqual([]);
    });

    it("change with the labels in one go: a call for each label, the people by their ids", async () => {
        const { request, writes } = organization({
            ...routes,
            [`DELETE ${PULL}/labels/needs%20work`]: {},
            [`DELETE ${PULL}/reviewers/${GRACE.id}`]: {},
            [`POST ${PULL}/labels`]: { name: "ui" },
            [PULL]: [pull({ reviewers: [{ ...GRACE, vote: 0 }] }), pull(), pull({ labels: [{ name: "ui" }], reviewers: [{ ...member, vote: 0 }] })],
        });
        const change = { addLabels: ["ui"], addReviewers: ["linus@acme.test"], removeLabels: ["needs work"], removeReviewers: [GRACE.uniqueName] };

        await expect(driver.changeLabelsAndReviewers?.(request, REF, change)).resolves.toEqual({ labels: ["ui"], reviewers: [member.uniqueName] });
        expect(writes().map((entry) => `${entry.method} ${entry.path.replace(PULL, "")}`)).toEqual([
            "POST /labels",
            "DELETE /labels/needs%20work",
            "POST /reviewers",
            `DELETE /reviewers/${GRACE.id}`,
        ]);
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

describe("an attachment", () => {
    const at = (project: string, repo: string, number: number, file = "be%20fore.png") =>
        `${ORIGIN}/acme/${project}/_apis/git/repositories/${repo}/pullRequests/${String(number)}/attachments/${file}`;
    const read = async (url: string) => {
        const { request, sent } = organization({ [`${PULL}/attachments/be%20fore.png`]: () => new Response("png"), [PULL]: pull() });
        const outcome = await driver
            .readUpload?.(request, REF, { commentId: null, url }, { timeoutMs: 1000 })
            .then(() => "read")
            .catch((error: { status: number }) => error.status);

        return { asked: sent.filter((entry) => entry.path.includes("/attachments/")).length, outcome };
    };

    it.each([
        ["by their names", at("My%20Project", "app", 7)],
        ["by their ids", at(PROJECT_ID, REPO_ID, 7)],
    ])("of this pull request is read, with the project and repository named %s", async (_name, url) => {
        await expect(read(url)).resolves.toEqual({ asked: 1, outcome: "read" });
    });

    it.each([
        ["another pull request", at("My%20Project", "app", 8)],
        ["another repository", at("My%20Project", "other", 7)],
        ["another project", at("Other", "app", 7)],
        ["another organization", at("My%20Project", "app", 7).replace("/acme/", "/evil/")],
        ["another host", at("My%20Project", "app", 7).replace(ORIGIN, "https://evil.test")],
    ])("of %s is refused, and never read", async (_name, url) => {
        await expect(read(url)).resolves.toEqual({ asked: 0, outcome: 404 });
    });
});

it("tells an account of a service from a person's", async () => {
    const service = { ...GRACE, descriptor: "svc.NjA3Zg" };
    const person = { ...ADA, descriptor: "aad.NjA3Zg" };
    const { request } = organization({
        [ME]: CONNECTION,
        [THREADS]: listed(thread({ comments: [said(1, service, "a"), said(2, person, "b")], threadContext: null })),
    });
    const page = await driver.listDiscussions?.(request, REF, null);

    expect(page?.items[0]?.comments.map(({ isBot }) => isBot)).toEqual([true, undefined]);
});

describe("the newest comment by someone else", () => {
    const newest = async (...threads: unknown[]) => {
        const { request } = organization({ [ME]: CONNECTION, [THREADS]: listed(...threads) });

        return await driver.newestNoteAt(request, REF, Date.UTC(2026, 11, 2, 12));
    };

    it("is the one whose words changed last, whatever else happened to its thread", async () => {
        const edited = said(1, GRACE, "why, though?", { lastContentUpdatedDate: "2026-12-03T10:00:00Z", lastUpdatedDate: "2026-12-05T10:00:00Z" });

        await expect(newest(thread({ comments: [edited] }), thread({ lastUpdatedDate: "2026-12-06T10:00:00Z" }))).resolves.toBe(Date.UTC(2026, 11, 3, 10));
    });

    it.each([
        ["the user's own", said(1, ADA, "mine", { publishedDate: "2026-12-03T10:00:00Z" })],
        ["one the host wrote", said(1, GRACE, "voted 10", { commentType: "system", publishedDate: "2026-12-03T10:00:00Z" })],
        ["one that was deleted", said(1, GRACE, "", { isDeleted: true, publishedDate: "2026-12-03T10:00:00Z" })],
        ["one from before", said(1, GRACE, "why?")],
    ])("is not %s", async (_name, comment) => {
        await expect(newest(thread({ comments: [comment] }))).resolves.toBeNull();
    });
});

it("says how git reaches a pull request, which has no ref for its head", () => {
    expect(driver.checkoutOf({ number: 7, repository: "dev.azure.com/acme/shop/web" })).toEqual({
        cli: { name: "az", repository: "web", server: "dev.azure.com/acme" },
        headRef: null,
    });
    expect(driver.remotesOf("dev.azure.com/acme/shop/web")).toEqual({
        https: ["dev.azure.com/acme/shop/_git/web", "acme.visualstudio.com/shop/_git/web"],
        ssh: [{ host: "ssh.dev.azure.com", path: "v3/acme/shop/web" }],
    });
    // The project's first repository has its name, and may be named without the project.
    expect(driver.remotesOf("dev.azure.com/acme/My%20Shop/My%20Shop").https).toContain("dev.azure.com/acme/_git/My%20Shop");
});
