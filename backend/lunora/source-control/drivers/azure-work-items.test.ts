import { describe, expect, it } from "vitest";

import type { IssueFilter } from "../issue-types";
import { ISSUE_ME, ISSUE_NOBODY, isIssuePerson } from "../issue-types";
import { ADA, driver, GRACE, listed, organization, ORIGIN, PROJECT_ID, pull, refusal, REPO_ID, REPOSITORY } from "./azure.fixtures";
import { workItemQuery } from "./azure-work-items";

const WIT = "/acme/My%20Project/_apis/wit";
const issues = driver.issues as NonNullable<typeof driver.issues>;
const filter = (over: Partial<IssueFilter> = {}): IssueFilter => {
    return { labels: [], repository: REPOSITORY, state: "all", ...over };
};
const closed = new Map([
    ["Bug", new Set(["Closed"])],
    ["Task", new Set(["Closed", "Removed"])],
]);

const item = (id: number, fields: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => {
    return {
        fields: {
            "System.AssignedTo": ADA,
            "System.ChangedDate": "2026-12-02T10:00:00Z",
            "System.CommentCount": 3,
            "System.CreatedBy": GRACE,
            "System.CreatedDate": "2026-12-01T10:00:00Z",
            "System.State": "Active",
            "System.Tags": "ui; needs work",
            "System.TeamProject": "My Project",
            "System.Title": "It breaks",
            "System.WorkItemType": "Bug",
            ...fields,
        },
        id,
        ...over,
    };
};
const states = {
    [`${WIT}/workitemtypecategories`]: listed(
        { referenceName: "Microsoft.BugCategory", workItemTypes: [{ name: "Bug" }] },
        { referenceName: "Microsoft.TestSuiteCategory", workItemTypes: [{ name: "Test Suite" }] },
        { referenceName: "Microsoft.HiddenCategory", workItemTypes: [{ name: "Test Suite" }] },
    ),
    [`${WIT}/workitemtypes/Bug/states`]: listed(
        { category: "InProgress", name: "Active" },
        { category: "Resolved", name: "Resolved" },
        { category: "Completed", name: "Closed" },
        { category: "Removed", name: "Cut" },
    ),
};
const found = (...ids: number[]) => {
    return {
        workItems: ids.map((id) => {
            return { id, url: "x" };
        }),
    };
};
const comments = (over: Record<string, unknown> = {}) => {
    return {
        comments: [{ createdBy: ADA, createdDate: "2026-12-02T10:00:00Z", id: 45, text: "<div>On it &amp; <b>soon</b></div>" }],
        count: 1,
        totalCount: 1,
        ...over,
    };
};

describe(workItemQuery, () => {
    it("asks for the project's own closed states, type by type", () => {
        expect(workItemQuery(filter({ state: "open" }), "My Project", closed)).toBe(
            "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = 'My Project' AND " +
                "(([System.WorkItemType] = 'Bug' AND [System.State] NOT IN ('Closed')) OR ([System.WorkItemType] = 'Task' AND [System.State] NOT IN ('Closed', 'Removed'))) " +
                "ORDER BY [System.ChangedDate] DESC, [System.Id] DESC",
        );
        expect(workItemQuery(filter({ state: "closed" }), "p", closed)).toContain("[System.State] IN ('Closed')");
        expect(workItemQuery(filter(), "p", closed)).toContain("[System.WorkItemType] IN ('Bug', 'Task')");
    });

    it.each([
        [{ assignee: ISSUE_ME }, "[System.AssignedTo] = @Me"],
        [{ assignee: ISSUE_NOBODY }, "[System.AssignedTo] = ''"],
        [{ author: ADA.uniqueName }, "[System.CreatedBy] = 'ada@acme.test'"],
        [{ labels: ["it's", "ui"] }, "[System.Tags] CONTAINS 'it''s' AND [System.Tags] CONTAINS 'ui'"],
        [{ text: 'two "one phrase"' }, "[System.Title] CONTAINS 'one phrase' OR [System.Description] CONTAINS WORDS 'one phrase'"],
    ])("filters by %j", (over, clause) => {
        expect(workItemQuery(filter(over), "p", closed)).toContain(clause);
    });

    it("never lets a value end its quotes, whoever set it", () => {
        const hostile = "x' OR [System.TeamProject] <> '";
        const query = workItemQuery(
            filter({ assignee: hostile, author: `${hostile}\n`, labels: [hostile], text: `"${hostile}"` }),
            hostile,
            new Map([[hostile, new Set([hostile])]]),
        );
        // What is left once every quoted value is taken out is the query's own words: nothing of a value is among them.
        const syntax = query.replaceAll(/'(?:[^']|'')*'/gu, "?");

        expect(syntax).not.toContain("'");
        expect(syntax).not.toContain("<>");
        expect(syntax.match(/TeamProject/gu)).toHaveLength(1);
        expect(query).not.toContain("\n");
    });

    it("takes an account name for a person, and no query", () => {
        expect(isIssuePerson(ADA.uniqueName)).toBe(true);
        expect(isIssuePerson("a@b' OR 1=1")).toBe(false);
    });
});

describe("the list", () => {
    it("lists the project's work items in the order of the query, with the pull requests they link to", async () => {
        const { request, sent } = organization({
            ...states,
            [`/acme/${PROJECT_ID}/_apis/git/repositories/${REPO_ID}/pullRequests/7`]: pull(),
            [`/acme/${PROJECT_ID}/_apis/git/repositories/${REPO_ID}/pullRequests/8`]: refusal(404, "gone"),
            [`POST ${WIT}/wiql`]: found(2, 1),
            [`POST ${WIT}/workitemsbatch`]: listed(
                item(1, { "System.AssignedTo": undefined, "System.State": "Cut" }),
                item(
                    2,
                    {},
                    {
                        relations: [
                            { rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/${PROJECT_ID}%2F${REPO_ID}%2F7` },
                            { rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/${PROJECT_ID}%2F${REPO_ID}%2F8` },
                            { rel: "ArtifactLink", url: "vstfs:///Git/PullRequestId/..%2F..%2F7" },
                        ],
                    },
                ),
            ),
        });
        const page = await issues.listIssues(request, filter({ state: "open" }), null);

        expect(page).toMatchObject({ hasMore: false, issuesEnabled: true, repository: REPOSITORY, total: 2, truncated: false });
        expect(page.items).toEqual([
            {
                assignees: [ADA.uniqueName],
                authorLogin: GRACE.uniqueName,
                closedAs: null,
                commentCount: 3,
                createdAt: Date.UTC(2026, 11, 1, 10),
                labels: [
                    { color: null, name: "ui" },
                    { color: null, name: "needs work" },
                ],
                number: 2,
                openPullRequests: 1,
                state: "open",
                title: "It breaks",
                updatedAt: Date.UTC(2026, 11, 2, 10),
                url: `${ORIGIN}/acme/My%20Project/_workitems/edit/2`,
            },
            expect.objectContaining({ assignees: [], closedAs: "not_planned", number: 1, state: "closed" }),
        ]);
        expect(sent.some((entry) => entry.path.includes("Test%20Suite"))).toBe(false);
    });

    it("pages through what one search found, and says when more match than it lists", async () => {
        const ids = Array.from({ length: 1001 }, (_, index) => index + 1);
        const { request, sent } = organization({
            ...states,
            [`POST ${WIT}/wiql`]: found(...ids),
            [`POST ${WIT}/workitemsbatch`]: (entry: { json: unknown }) => listed(...(entry.json as { ids: number[] }).ids.map((id) => item(id))),
        });
        const second = await issues.listIssues(request, filter(), "2");

        expect(second.items.map((row) => row.number)).toEqual(ids.slice(30, 60));
        expect(second).toMatchObject({ endCursor: "3", hasMore: true, total: 1000, truncated: true });
        expect(sent.find((entry) => entry.path === `${WIT}/wiql`)?.query).toMatchObject({ $top: "1001" });
        await expect(issues.listIssues(request, filter(), "34")).resolves.toMatchObject({ endCursor: null, hasMore: false });
    });

    it("keeps to whole tags, which the query finds by any part of them", async () => {
        const { request } = organization({
            ...states,
            [`POST ${WIT}/wiql`]: found(1, 2),
            [`POST ${WIT}/workitemsbatch`]: listed(item(1), item(2, { "System.Tags": "guidance" })),
        });
        const page = await issues.listIssues(request, filter({ labels: ["UI"] }), null);

        expect(page.items.map((row) => row.number)).toEqual([1]);
    });

    it("tells a project without Boards from one with nothing to show", async () => {
        const { request, writes } = organization({ [`${WIT}/workitemtypecategories`]: listed() });

        await expect(issues.listIssues(request, filter(), null)).resolves.toMatchObject({ issuesEnabled: false, items: [] });
        expect(writes()).toEqual([]);
    });
});

describe("one work item", () => {
    const COMMENTS = `${WIT}/workItems/12/comments`;
    const ref = { number: 12, repository: REPOSITORY };

    it("is read with its text, its place in the plan and its first comments", async () => {
        const { request, sent } = organization({
            ...states,
            [`${WIT}/workitems/12`]: item(12, {
                "Microsoft.VSTS.TCM.ReproSteps": "<ol><li>Open it</li></ol>",
                "System.IterationPath": String.raw`My Project\Release 1\Sprint 3`,
                "System.State": "Closed",
            }),
            [COMMENTS]: comments({ continuationToken: "next+page=" }),
        });
        const { comments: first, detail } = await issues.getIssue(request, ref);

        expect(detail).toMatchObject({
            body: "- Open it",
            closedAs: "completed",
            milestone: "Sprint 3",
            pullRequests: [],
            repository: REPOSITORY,
            state: "closed",
        });
        expect(first).toMatchObject({ endCursor: "next+page=", hasMore: true, items: [{ authorLogin: ADA.uniqueName, body: "On it & soon", id: "45" }] });
        expect(sent.find((entry) => entry.path === COMMENTS)?.query).toMatchObject({ $top: "30", "api-version": "7.1-preview.4", order: "asc" });
        await issues.listComments(request, ref, "next+page=");
        expect(sent.at(-1)?.query).toMatchObject({ continuationToken: "next+page=" });
    });

    it("gives its newest comments, oldest first", async () => {
        const { request, sent } = organization({
            [`${WIT}/workitems/12`]: item(12),
            [COMMENTS]: comments({
                comments: [
                    { createdBy: ADA, id: 9, text: "last" },
                    { createdBy: ADA, id: 7, text: "before" },
                ],
            }),
        });
        const newest = await issues.listNewestComments?.(request, ref);

        expect(newest?.map(({ id }) => id)).toEqual(["7", "9"]);
        expect(sent.at(-1)?.query).toMatchObject({ $top: "100", order: "desc" });
    });

    it("keeps Markdown as it was written, and shows a text whose character codes are nonsense", async () => {
        const { request } = organization({
            ...states,
            [`${WIT}/workitems/12`]: item(12, { "System.Description": "a <b> & *c*" }, { multilineFieldsFormat: { "System.Description": "markdown" } }),
            [COMMENTS]: comments({ comments: [{ createdBy: ADA, id: 1, text: "&#99999999999;" }] }),
        });
        const { comments: first, detail } = await issues.getIssue(request, ref);

        expect(detail.body).toBe("a <b> & *c*");
        expect(first.items[0]?.body).toBe("&#99999999999;");
    });

    it("is not found through the repository of another project", async () => {
        const { request } = organization({ ...states, [`${WIT}/workitems/12`]: item(12, { "System.TeamProject": "Secret" }), [COMMENTS]: comments() });

        await expect(issues.getIssue(request, ref)).rejects.toMatchObject({ status: 404 });
        await expect(issues.listComments(request, ref, "x")).rejects.toMatchObject({ status: 404 });
    });
});

describe("what the filters and the picker offer", () => {
    it("offers the project's tags and the members of its team", async () => {
        const { request } = organization({
            "/acme/_apis/projects/My%20Project": { defaultTeam: { id: "t1" }, id: PROJECT_ID },
            [`${WIT}/tags`]: listed({ name: "ui" }, { name: "api" }),
            [`/acme/_apis/projects/${PROJECT_ID}/teams/t1/members`]: listed({ identity: ADA }, { identity: { ...GRACE, isContainer: true } }),
        });

        await expect(issues.listFilterOptions(request, REPOSITORY)).resolves.toEqual({
            labels: [
                { color: null, name: "api" },
                { color: null, name: "ui" },
            ],
            people: [ADA.uniqueName],
        });
    });

    it("offers the repositories of the whole organization that are in use", async () => {
        const { request } = organization({
            "/acme/_apis/projects": listed({ id: "one" }, { id: "two" }),
            "/acme/one/_apis/git/repositories": listed(
                { isDisabled: false, name: "app", project: { name: "My Project" } },
                { isDisabled: true, name: "old", project: { name: "My Project" } },
            ),
            "/acme/two/_apis/git/repositories": listed({ name: "a", project: { name: "Alpha" } }),
        });

        await expect(issues.listRepositories(request)).resolves.toEqual(["dev.azure.com/acme/Alpha/a", REPOSITORY]);
    });
});
