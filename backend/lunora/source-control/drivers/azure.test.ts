import { describe, expect, it } from "vitest";

import { requireCapability } from "../capability-gate";
import {
    ADA,
    ANONYMOUS,
    BASE,
    CONNECTION,
    driver,
    GRACE,
    HEAD,
    listed,
    organization,
    ORIGIN,
    pull,
    PULL,
    REF,
    refusal,
    REPO,
    REPOSITORY,
    tip,
} from "./azure.fixtures";
import { createAzureDriver } from "./azure";

const ME = "/acme/_apis/connectionData";
const DIFFS = `${REPO}/diffs/commits`;
const PROJECTS = "/acme/_apis/projects";
const pullsOf = (project: string): string => `/acme/${project}/_apis/git/pullrequests`;

const blob = (sha: string): string => `${REPO}/blobs/${sha}`;
const text = (body: string): Response => new Response(body, { headers: { "content-type": "application/octet-stream" } });
const change = (changeType: string, path: string, over: Record<string, unknown> = {}, item: Record<string, unknown> = {}) => {
    return { changeType, item: { gitObjectType: "blob", objectId: "1".repeat(40), originalObjectId: "2".repeat(40), path, ...item }, ...over };
};
const diffs = (changes: unknown[], over: Record<string, unknown> = {}) => {
    return { aheadCount: 2, allChangesIncluded: true, behindCount: 5, changes, ...over };
};

describe("the address of a repository", () => {
    it.each([
        ["dev.azure.com/acme/My%20Project/app", REPOSITORY],
        ["dev.azure.com/acme/My Project/app", REPOSITORY],
        [" Dev.Azure.com/Acme/tools/App ", "dev.azure.com/acme/tools/App"],
        ["dev.azure.com/other/tools/app", null],
        ["dev.azure.com/acme/tools", null],
        ["dev.azure.com/acme/tools/_git/app", null],
        ["dev.azure.com/acme/tools/_git", null],
        ["dev.azure.com/acme/..%2Fother/app", null],
        ["dev.azure.com/acme/%2e%2e/app", null],
        ["dev.azure.com/acme/%/app", null],
        ["octo/hello", null],
    ])("reads %s as %s", (input, expected) => {
        expect(driver.normalizeRepository(input)).toBe(expected);
    });

    it("builds the page of a pull request, and asks nothing for an address of another organization", async () => {
        const { request, sent } = organization({});

        expect(driver.pullRequestUrl(REF)).toBe(`${ORIGIN}/acme/My%20Project/_git/app/pullrequest/7`);
        await expect(driver.getPullRequest(request, { number: 7, repository: "dev.azure.com/other/p/app" })).rejects.toMatchObject({ status: 404 });
        await expect(driver.getPullRequest(request, { number: 1.5, repository: REPOSITORY })).rejects.toMatchObject({ status: 404 });
        expect(sent).toEqual([]);
    });
});

describe("a token the host does not take", () => {
    it("sends the token as the password of nobody, to its own origin only", async () => {
        const { request, sent } = organization({ [PULL]: pull() });

        await driver.readComparison(request, REF);
        expect(sent[0]).toMatchObject({ authorization: `Basic ${btoa(":pat-secret")}`, query: { "api-version": "7.1" } });
        expect(driver.authorization?.("pat-secret")).toBe(`Basic ${btoa(":pat-secret")}`);
    });

    it.each([
        ["a sign-in page with status 203", () => new Response("<html></html>", { headers: { "content-type": "text/html" }, status: 203 })],
        ["a sign-in page with status 200", () => new Response("<html></html>", { headers: { "content-type": "text/html; charset=utf-8" } })],
        [
            "a redirect to the sign-in page",
            () => new Response(null, { headers: { location: "https://spsprodeus27.vssps.visualstudio.com/_signin?realm=dev.azure.com" }, status: 302 }),
        ],
        ["a redirect to a sign-in page of its own", () => new Response(null, { headers: { location: `${ORIGIN}/_signin?x=1` }, status: 302 })],
        ["a refusal", () => refusal(401, "TF400813: The user is not authorized to access this resource.")],
    ])("reads %s as a sign-in to renew, and follows nothing", async (_name, answer) => {
        const { request, sent } = organization({ [PULL]: answer });

        await expect(driver.readComparison(request, REF)).rejects.toMatchObject({ status: 401 });
        expect(sent).toHaveLength(1);
    });

    it("takes a sign-in page answered to a write for nothing done, not for a write that may have happened", async () => {
        const { request } = organization({ [`POST ${PULL}/threads`]: () => new Response("<html></html>", { status: 203 }) });

        await expect(driver.postComment?.(request, REF, "hi")).rejects.toMatchObject({ status: 401, unconfirmed: false });
    });

    it("does not take the anonymous visitor of a public organization for the person", async () => {
        const { request } = organization({ [ME]: ANONYMOUS });

        await expect(driver.readLogin(request)).rejects.toMatchObject({ status: 401 });
    });

    it("asks who is signed in once, on the token's own origin", async () => {
        const { request, sent } = organization({ [ME]: CONNECTION });

        await expect(Promise.all([driver.readLogin(request), driver.readLogin(request)])).resolves.toEqual([ADA.uniqueName, ADA.uniqueName]);
        expect(sent.map((entry) => entry.path)).toEqual([ME]);
    });
});

describe("the inbox", () => {
    const reviewer = (over: Record<string, unknown> = {}) => {
        return { ...ADA, hasDeclined: false, vote: 0, ...over };
    };
    const rows = [
        pull({ pullRequestId: 1, reviewers: [reviewer()] }),
        pull({ pullRequestId: 2, reviewers: [reviewer({ vote: 10 })] }),
        pull({ isDraft: true, pullRequestId: 3, reviewers: [reviewer()] }),
        pull({ pullRequestId: 4, reviewers: [reviewer({ vote: 10 }), { ...GRACE, vote: -5 }] }),
        pull({ pullRequestId: 5, reviewers: [reviewer({ vote: 5 }), { ...GRACE, isRequired: true, vote: 0 }] }),
        pull({ mergeStatus: "conflicts", pullRequestId: 6, reviewers: [reviewer({ vote: 10 })] }),
    ];

    it.each([
        ["needsMyReview", "reviewerId", [1]],
        ["mine", "creatorId", [1, 2, 3, 4, 5, 6]],
        ["drafts", "creatorId", [3]],
        ["readyToMerge", "creatorId", [2]],
    ] as const)("lists %s across the organization's projects", async (section, criterion, numbers) => {
        const { request, sent } = organization({ [ME]: CONNECTION, [PROJECTS]: listed({ id: "one" }), [pullsOf("one")]: listed(...rows) });
        const page = await driver.listInbox(request, section, 1);

        expect(page.items.map((item) => item.number)).toEqual(numbers);
        expect(page).toMatchObject({ hasMore: false, total: numbers.length });
        expect(sent.at(-1)?.query).toMatchObject({ [`searchCriteria.${criterion}`]: ADA.id, "searchCriteria.status": "active" });
    });

    it("goes through the projects, those changed last first, and lists the newest pull requests of all of them", async () => {
        const { request, sent } = organization({
            [ME]: CONNECTION,
            [PROJECTS]: listed({ id: "old", lastUpdateTime: "2025-01-01T00:00:00Z" }, { id: "closed" }, { id: "new", lastUpdateTime: "2026-12-01T00:00:00Z" }),
            [pullsOf("closed")]: refusal(403, "no"),
            [pullsOf("new")]: listed(pull({ creationDate: "2026-12-01T10:00:00Z", pullRequestId: 1 })),
            [pullsOf("old")]: listed(pull({ creationDate: "2026-12-05T10:00:00Z", pullRequestId: 2 })),
        });
        const page = await driver.listInbox(request, "mine", 1);

        expect(page).toMatchObject({ hasMore: false, total: 2 });
        expect(page.items.map((item) => item.number)).toEqual([2, 1]);
        expect(page.items[0]).toMatchObject({
            authorLogin: GRACE.uniqueName,
            repository: REPOSITORY,
            url: `${ORIGIN}/acme/My%20Project/_git/app/pullrequest/2`,
        });
        expect(sent.filter((entry) => entry.path.endsWith("pullrequests")).map((entry) => entry.path)[0]).toBe(pullsOf("new"));
    });

    it("pages what it read, and says that there may be more where it stopped reading", async () => {
        const many = Array.from({ length: 100 }, (_, index) => pull({ pullRequestId: index + 1 }));
        const { request } = organization({ [ME]: CONNECTION, [PROJECTS]: listed({ id: "one" }), [pullsOf("one")]: listed(...many) });

        await expect(driver.listInbox(request, "mine", 1)).resolves.toMatchObject({ hasMore: true, total: 101 });
        await expect(driver.listInbox(request, "mine", 4)).resolves.toMatchObject({ hasMore: false, items: { length: 10 }, page: 4 });
    });

    it("does not show an empty inbox when no project may be read", async () => {
        const { request } = organization({ [ME]: CONNECTION, [PROJECTS]: listed({ id: "one" }), [pullsOf("one")]: refusal(403, "no") });

        await expect(driver.listInbox(request, "mine", 1)).rejects.toMatchObject({ status: 403 });
    });

    it("polls one repository for reviews asked of the person", async () => {
        const { request, sent } = organization({ [`${REPO}/pullrequests`]: listed(...rows), [ME]: CONNECTION });
        const poll = await driver.pollReviewRequests(request, REPOSITORY, { etag: null, login: null });

        expect(poll).toMatchObject({ etag: null, login: ADA.uniqueName, status: "changed" });
        expect(poll.status === "changed" && poll.requested.map((item) => item.number)).toEqual([1]);
        expect(sent.at(-1)?.query).toMatchObject({ "searchCriteria.reviewerId": ADA.id });
    });
});

describe("a pull request", () => {
    it("counts its files without the folders they lie in, and says that it has no line counts", async () => {
        const { request, sent } = organization({
            [DIFFS]: diffs([change("edit", "/src", {}, { gitObjectType: "tree" }), change("edit", "/src/a.ts"), change("add", "/src/b.ts")]),
            [PULL]: pull(),
        });

        await expect(driver.getPullRequest(request, REF)).resolves.toMatchObject({
            authorLogin: GRACE.uniqueName,
            baseBranch: "main",
            baseSha: BASE,
            changedFiles: 2,
            commitCount: 2,
            headBranch: "fix/thing",
            headInBaseRepository: true,
            headSha: HEAD,
            lineCountsUnknown: true,
            mergeState: "clean",
            repository: REPOSITORY,
            state: "open",
        });
        expect(sent.at(-1)?.query).toMatchObject({ baseVersion: BASE, baseVersionType: "commit", diffCommonCommit: "true", targetVersion: HEAD });
    });

    it.each([
        [
            { closedDate: "2026-12-03T10:00:00Z", status: "completed" },
            { mergedAt: Date.UTC(2026, 11, 3, 10), state: "merged" },
        ],
        // Marked completed before the merge has run: not merged yet.
        [{ mergeStatus: "queued", status: "completed" }, { state: "open" }],
        [{ closedDate: "2026-12-03T10:00:00Z", status: "abandoned" }, { state: "closed" }],
        [{ mergeStatus: "conflicts" }, { mergeState: "conflicting" }],
        [{ isDraft: true }, { draft: true, mergeState: "draft" }],
        [{ createdBy: { displayName: "Someone", id: "x", uniqueName: null } }, { authorLogin: "Someone" }],
    ])("reads %j", async (over, expected) => {
        const { request } = organization({ [DIFFS]: diffs([]), [PULL]: pull(over) });

        await expect(driver.getPullRequest(request, REF)).resolves.toMatchObject(expected);
    });

    it("takes the tip of the source branch for the head, which the host's last merge try trails", async () => {
        const pushed = "d".repeat(40);
        const { request } = organization({ [`${REPO}/refs`]: tip(pushed), [DIFFS]: diffs([]), [PULL]: pull() });

        await expect(driver.readComparison(request, REF)).resolves.toEqual({ baseBranch: "main", baseSha: BASE, headSha: pushed });
        // The merge that was tried is of the push before: it says nothing of this one.
        await expect(driver.getPullRequest(request, REF)).resolves.toMatchObject({ headSha: pushed, mergeState: "unknown" });
    });

    it("looks for the head in the fork it comes from, and takes the last push where the branch cannot be seen", async () => {
        const fork = { repository: { id: "fork", project: { id: "theirs" } } };
        const inFork = organization({
            "/acme/theirs/_apis/git/repositories/fork/refs": tip("e".repeat(40)),
            [DIFFS]: diffs([]),
            [PULL]: pull({ forkSource: fork }),
        });

        await expect(driver.getPullRequest(inFork.request, REF)).resolves.toMatchObject({ headInBaseRepository: false, headSha: "e".repeat(40) });

        const hidden = organization({
            "/acme/theirs/_apis/git/repositories/fork/refs": refusal(403, "no"),
            [`${PULL}/iterations`]: listed({ id: 2, sourceRefCommit: { commitId: "f".repeat(40) } }, { id: 1, sourceRefCommit: { commitId: HEAD } }),
            [PULL]: pull({ forkSource: fork }),
        });

        await expect(driver.readComparison(hidden.request, REF)).resolves.toMatchObject({ headSha: "f".repeat(40) });
    });

    it("keeps to the commit that was merged once it is closed, wherever its branch went", async () => {
        const { request } = organization({ [`${REPO}/refs`]: tip("d".repeat(40)), [PULL]: pull({ status: "completed" }) });

        await expect(driver.readComparison(request, REF)).resolves.toMatchObject({ headSha: HEAD });
    });

    it("reads one the host has not tried to merge yet, without its counts", async () => {
        const { request } = organization({ [PULL]: pull({ lastMergeSourceCommit: null, lastMergeTargetCommit: null, mergeStatus: "queued" }) });

        await expect(driver.getPullRequest(request, REF)).resolves.toMatchObject({ changedFiles: 0, headSha: HEAD, mergeState: "unknown" });
    });

    it("counts what it stopped reading, so the files that are not listed are not missing from the number", async () => {
        const page = Array.from({ length: 2000 }, (_, index) => change("edit", `/f${String(index)}`));
        const { request, sent } = organization({
            [DIFFS]: diffs(page, { allChangesIncluded: false, changeCounts: { Add: 500, Edit: 12_000 } }),
            [PULL]: pull(),
        });

        await expect(driver.getPullRequest(request, REF)).resolves.toMatchObject({ changedFiles: 12_500 });
        expect(sent.filter((entry) => entry.path === DIFFS)).toHaveLength(5);
    });
});

describe("the files", () => {
    const [OLD, NEW] = ["2".repeat(40), "1".repeat(40)];

    it("makes the patch from both versions of a file", async () => {
        const { request } = organization({
            [blob(NEW)]: text("one\ntwo\n"),
            [blob(OLD)]: text("one\n"),
            [DIFFS]: diffs([change("edit", "/src/a.ts")]),
            [PULL]: pull(),
        });

        await expect(driver.listFiles(request, REF, 1)).resolves.toEqual({
            files: [
                {
                    additions: 1,
                    deletions: 0,
                    patch: "@@ -1 +1,2 @@\n one\n+two",
                    patchState: "full",
                    path: "src/a.ts",
                    previousPath: null,
                    status: "modified",
                },
            ],
            hasMore: false,
            page: 1,
        });
    });

    it("sees a byte order mark that was added, which many editors do unasked", async () => {
        const { request } = organization({
            [blob(NEW)]: text("\u{FEFF}one\n"),
            [blob(OLD)]: text("one\n"),
            [DIFFS]: diffs([change("edit", "/a.cs")]),
            [PULL]: pull(),
        });

        await expect(driver.listFiles(request, REF, 1)).resolves.toMatchObject({
            files: [{ additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-one\n+\u{FEFF}one" }],
        });
    });

    it("reads a rename once, and a deleted or new file from its one version", async () => {
        const { request, sent } = organization({
            [blob("3".repeat(40))]: text("gone\n"),
            [blob("4".repeat(40))]: text("new\n"),
            [DIFFS]: diffs([
                change("delete, sourceRename", "/old.ts", {}, { objectId: "" }),
                change("rename", "/moved.ts", { sourceServerItem: "/old.ts" }, { objectId: "5".repeat(40), originalObjectId: "5".repeat(40) }),
                change("delete", "/gone.ts", {}, { objectId: "", originalObjectId: "3".repeat(40) }),
                change("add", "/new.ts", {}, { objectId: "4".repeat(40), originalObjectId: undefined }),
            ]),
            [PULL]: pull(),
        });
        const { files } = await driver.listFiles(request, REF, 1);

        expect(files).toMatchObject([
            { patch: "", patchState: "full", path: "moved.ts", previousPath: "old.ts", status: "renamed" },
            { deletions: 1, patch: "@@ -1 +0,0 @@\n-gone", path: "gone.ts", status: "removed" },
            { additions: 1, path: "new.ts", status: "added" },
        ]);
        expect(sent.filter((entry) => entry.path.includes("/blobs/"))).toHaveLength(2);
    });

    it("names what a file holds by the host's own id, and a deleted one by what it held", async () => {
        const { request, sent } = organization({
            [DIFFS]: diffs([
                change("edit", "/a.ts", {}, { objectId: "4".repeat(40) }),
                change("delete", "/gone.ts", {}, { objectId: "", originalObjectId: "3".repeat(40) }),
                change("edit", "/other.ts"),
            ]),
        });
        const versions = await driver.readFileVersions?.(request, REF, { baseSha: BASE, headSha: HEAD }, ["a.ts", "gone.ts", "left.ts"]);

        expect(versions).toEqual(
            new Map([
                ["a.ts", "4".repeat(40)],
                ["gone.ts", `removed:${"3".repeat(40)}`],
            ]),
        );
        expect(sent.map((entry) => entry.path)).toEqual([DIFFS]);
    });

    it("shows an empty file that was added or removed as whole, not as one the host left out", async () => {
        const { request } = organization({
            [blob(NEW)]: text(""),
            [blob(OLD)]: text(""),
            [DIFFS]: diffs([change("add", "/__init__.py"), change("delete", "/gone.py")]),
            [PULL]: pull(),
        });

        await expect(driver.listFiles(request, REF, 1)).resolves.toMatchObject({
            files: [
                { patch: "", patchState: "full", status: "added" },
                { patch: "", patchState: "full", status: "removed" },
            ],
        });
    });

    it.each([
        ["binary", text("PNG\0\u{1}")],
        ["too large to read", text("x".repeat(1_000_001))],
        ["a submodule, whose commit is no file here", refusal(400, "TF401035: The object does not exist.")],
    ])("leaves out the patch of a file that is %s", async (_name, answer) => {
        const { request } = organization({
            [blob(NEW)]: answer,
            [blob(OLD)]: text("one\n"),
            [DIFFS]: diffs([change("edit", "/a"), change("edit, rename", "/b", { sourceServerItem: "/c" })]),
            [PULL]: pull(),
        });
        const { files } = await driver.listFiles(request, REF, 1);

        // Renamed with changes nobody could read must not pass for a file that only moved.
        expect(files).toMatchObject([
            { patch: null, patchState: "host_omitted", status: "modified" },
            { patch: null, patchState: "host_omitted", previousPath: "c", status: "changed" },
        ]);
    });

    it("keeps a page of patches within one budget and marks what it cut", async () => {
        const { request } = organization({
            [blob(NEW)]: text(`${"y".repeat(99)}\n`.repeat(1000)),
            [DIFFS]: diffs(Array.from({ length: 12 }, (_, index) => change("add", `/f${String(index)}`))),
            [PULL]: pull(),
        });
        const { files } = await driver.listFiles(request, REF, 1);

        expect(files[0]).toMatchObject({ additions: 1000, patchState: "truncated" });
        expect(files[0]?.patch).toHaveLength(60_000);
        expect(files.slice(10)).toMatchObject([
            { patch: null, patchState: "over_budget" },
            { patch: null, patchState: "over_budget" },
        ]);
    });

    it("pages files of its own accord, reading on where the host cut the list", async () => {
        const many = Array.from({ length: 2000 }, (_, index) => change("edit", `/d${String(index)}`, {}, { gitObjectType: index < 1950 ? "tree" : "blob" }));
        const { request, sent } = organization({
            [blob(NEW)]: text("a\n"),
            [blob(OLD)]: text("b\n"),
            [DIFFS]: [diffs(many, { allChangesIncluded: false }), diffs([change("edit", "/last")])],
            [PULL]: pull(),
        });

        await expect(driver.listFiles(request, REF, 1)).resolves.toMatchObject({ hasMore: true });
        await expect(driver.listFiles(request, REF, 2)).resolves.toMatchObject({ files: [{ path: "last" }], hasMore: false });
        // One requester asks for one pair of commits once, however many pages it reads.
        expect(sent.filter((entry) => entry.path === DIFFS).map((entry) => entry.query["$skip"])).toEqual(["0", "2000"]);
    });

    it("answers no files while the host still prepares the pull request", async () => {
        const { request } = organization({ [PULL]: pull({ lastMergeTargetCommit: null }) });

        await expect(driver.listFiles(request, REF, 1)).rejects.toMatchObject({ status: 409 });
    });
});

describe("the commits", () => {
    it("lists the oldest first, a page counted from the end of the host's list", async () => {
        const commit = (id: string) => {
            return { author: { date: "2026-12-01T10:00:00Z", name: "Grace" }, comment: `commit ${id}`, commitId: id };
        };
        const { request, sent } = organization({
            [`${REPO}/commits`]: listed(commit("new"), commit("old")),
            [DIFFS]: diffs([], { aheadCount: 130 }),
            [PULL]: pull(),
        });

        await expect(driver.listCommits(request, REF, 1)).resolves.toMatchObject({ commits: [{ sha: "old" }, { sha: "new" }], hasMore: true });
        expect(sent.at(-1)?.query).toMatchObject({
            "searchCriteria.$skip": "30",
            "searchCriteria.$top": "100",
            "searchCriteria.compareVersion.version": HEAD,
            "searchCriteria.itemVersion.version": BASE,
        });
        await expect(driver.listCommits(request, REF, 2)).resolves.toMatchObject({ hasMore: false });
        expect(sent.at(-1)?.query).toMatchObject({ "searchCriteria.$skip": "0", "searchCriteria.$top": "30" });
        await expect(driver.listCommits(request, REF, 3)).resolves.toMatchObject({ commits: [], hasMore: false });
    });
});

describe("branches", () => {
    it("compares the head with where the branch points now", async () => {
        const { request, sent } = organization({ [DIFFS]: diffs([]) });

        await expect(driver.compareWithBase(request, REF, "release/1", HEAD)).resolves.toEqual({ aheadBy: 2, behindBy: 5 });
        expect(sent[0]?.query).toMatchObject({ baseVersion: "release/1", baseVersionType: "branch", targetVersion: HEAD });
        await expect(driver.compareWithBase(request, REF, "main", "not-a-commit")).rejects.toMatchObject({ status: 404 });
    });

    it("finds the branch of exactly that name", async () => {
        const { request, sent } = organization({
            [`${REPO}/refs`]: listed({ name: "refs/heads/main-old", objectId: BASE }, { name: "refs/heads/main", objectId: HEAD }),
        });

        await expect(driver.getBranchSha(request, REPOSITORY, "main")).resolves.toBe(HEAD);
        expect(sent[0]?.query).toMatchObject({ filter: "heads/main" });
        await expect(driver.getBranchSha(request, REPOSITORY, "mai")).rejects.toMatchObject({ status: 404 });
        await expect(driver.getBranchSha(request, REPOSITORY, "two words")).resolves.toBeUndefined();
    });
});

describe("what the host cannot do", () => {
    it("is not offered", () => {
        expect(() => requireCapability(driver, "merge.stack")).toThrow();
    });

    it("keeps each organization to its own folder", () => {
        expect(createAzureDriver({ basePath: "/other", origin: ORIGIN })).toMatchObject({ apiOrigin: ORIGIN, webOrigin: `${ORIGIN}/other` });
    });
});
