/**
 * Reading GitLab issues. Each filter is a query parameter of its own, so nothing a person types can change another: GitLab's search
 * has no syntax for filters. Only a label can say more than itself (`None`, `Any`, a comma), and one that does names no label.
 */
import z from "zod/v4";

import type { IssueReader } from "../issue-reader";
import type { IssueComment, IssueDetail, IssueFilter, IssueFilterOptions, IssueLabel, IssuePage, IssueRef, IssueSummary } from "../issue-types";
import { ISSUE_ME, ISSUE_NOBODY, ISSUE_NUMBER_MAX, ISSUE_TEXT_MAX_CHARS } from "../issue-types";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { parse, readJson } from "../response";
import type { CursorPage } from "../types";
import { cutText } from "../../lib/cut-text";
import type { GitlabHost } from "./gitlab-host";
import { GITLAB_PAGE_SIZE, hasNextPage, isProject, readable, readList, userSchema } from "./gitlab-host";
import { BODY_MAX_CHARS, clampPage, toMs } from "./shared";

const ISSUE_PAGE_SIZE = 30;
const COMMENT_PAGE_SIZE = 30;
/** GitLab pages by number up to 50,000 rows. */
const MAX_PAGE = Math.floor(50_000 / ISSUE_PAGE_SIZE);
const MAX_CLOSING = 10;
const COMMENT_MAX_CHARS = 20_000;

const labelSchema = z.object({ color: z.string(), name: z.string() });

const issueSchema = z.object({
    _links: z.object({ closed_as_duplicate_of: z.string().nullable().optional() }).optional(),
    assignees: z.array(userSchema).optional(),
    author: userSchema.nullable(),
    created_at: z.string(),
    description: z.string().nullable(),
    iid: z.int(),
    labels: z.array(labelSchema),
    merge_requests_count: z.number().optional(),
    milestone: z.object({ title: z.string() }).nullable().optional(),
    references: z.object({ full: z.string() }),
    state: z.string(),
    title: z.string(),
    updated_at: z.string(),
    user_notes_count: z.number().optional(),
    web_url: z.string(),
});

type Issue = z.infer<typeof issueSchema>;

const projectSchema = z.object({
    issues_access_level: z.string().optional(),
    issues_enabled: z.boolean().optional(),
    path_with_namespace: z.string(),
});

const noteSchema = z.object({ author: userSchema.nullable(), body: z.string(), created_at: z.string(), id: z.int(), system: z.boolean() });

const closingSchema = z.object({
    draft: z.boolean().optional(),
    iid: z.int(),
    references: z.object({ full: z.string() }),
    state: z.string(),
    title: z.string(),
});

const memberSchema = z.object({ state: z.string(), username: z.string() });
const countsSchema = z.object({ statistics: z.object({ counts: z.object({ all: z.int(), closed: z.int(), opened: z.int() }) }) });

const HOST_STATES = { all: "all", closed: "closed", open: "opened" } as const;
const HEX_COLOR = /^#(?<hex>[\da-f]{6})$/iu;
const REFERENCE_MARK = /[!#]/u;
const WORDS_FOR_LABELS = new Set(["any", "none"]);

const toLabel = ({ color, name }: z.infer<typeof labelSchema>): IssueLabel => {
    return { color: HEX_COLOR.exec(color)?.groups?.["hex"] ?? null, name };
};

/** GitLab would read these as "without a label", "with any label" and two labels; no label can have such a name. */
const isLabelName = (label: string): boolean => !label.includes(",") && !WORDS_FOR_LABELS.has(label.trim().toLowerCase());

const pullStateOf = (state: string, draft: boolean): IssueDetail["pullRequests"][number]["state"] => {
    if (state === "merged" || state === "closed") {
        return state;
    }

    return draft ? "draft" : "open";
};

export const gitlabIssueReader = (host: GitlabHost): IssueReader => {
    /** The project of a full reference: `group/project#7`, or `group/project!7` for a merge request. */
    const repoOf = (reference: string): string => `${host.server}/${reference.slice(0, reference.search(REFERENCE_MARK))}`;

    const issuePath = ({ number, repository }: IssueRef): string => {
        if (!Number.isSafeInteger(number) || number < 1 || number > ISSUE_NUMBER_MAX) {
            throw new HostApiError("Not a GitLab issue address", 404);
        }

        return `${host.projectPath(repository)}/issues/${String(number)}`;
    };

    const toSummary = (issue: Issue): IssueSummary => {
        const isOpen = issue.state === "opened";
        const [project = ""] = issue.references.full.split("#", 1);

        return {
            assignees: (issue.assignees ?? []).map((assignee) => assignee.username),
            authorLogin: issue.author?.username ?? "ghost",
            // GitLab gives a reason only for a duplicate.
            closedAs: !isOpen && issue._links?.closed_as_duplicate_of != null ? "duplicate" : null,
            commentCount: issue.user_notes_count ?? 0,
            createdAt: toMs(issue.created_at),
            labels: issue.labels.map((label) => toLabel(label)),
            number: issue.iid,
            // The count GitLab has is of every merge request that would close it, whatever became of them: nothing is open for a closed one.
            openPullRequests: isOpen ? (issue.merge_requests_count ?? 0) : 0,
            state: isOpen ? "open" : "closed",
            title: issue.title,
            updatedAt: toMs(issue.updated_at),
            url: host.webUrl(issue.web_url) ?? `${host.webRoot}/${project}/-/issues/${String(issue.iid)}`,
        };
    };

    const readNotes = async (
        request: HostRequest,
        ref: IssueRef,
        query: { page: number; per_page: number; sort: "asc" | "desc" },
    ): Promise<{ hasNext: boolean; items: IssueComment[] }> => {
        const response = await request(`${issuePath(ref)}/notes`, { query: { activity_filter: "only_comments", order_by: "created_at", ...query } });
        const items = readable(noteSchema, await readList(response)).flatMap((note): IssueComment[] =>
            // A server that does not know the filter sends its own notes along.
            note.system
                ? []
                : [
                      {
                          authorLogin: note.author?.username ?? "ghost",
                          body: cutText(note.body, COMMENT_MAX_CHARS),
                          bodyTruncated: note.body.length > COMMENT_MAX_CHARS,
                          createdAt: toMs(note.created_at),
                          hidden: false,
                          id: String(note.id),
                      },
                  ],
        );

        return { hasNext: hasNextPage(response), items };
    };

    const listComments = async (request: HostRequest, ref: IssueRef, after: string | null): Promise<CursorPage<IssueComment>> => {
        const page = clampPage(after === null ? 1 : Number(after), MAX_PAGE);
        const { hasNext, items } = await readNotes(request, ref, { page, per_page: COMMENT_PAGE_SIZE, sort: "asc" });
        const hasMore = hasNext && page < MAX_PAGE;

        return { endCursor: hasMore ? String(page + 1) : null, hasMore, items };
    };

    const listNewestComments = async (request: HostRequest, ref: IssueRef): Promise<IssueComment[]> => {
        const { items } = await readNotes(request, ref, { page: 1, per_page: GITLAB_PAGE_SIZE, sort: "desc" });

        return items.toReversed();
    };

    const filterQuery = async (request: HostRequest, filter: IssueFilter): Promise<Record<string, string>> => {
        const personOf = async (person: string): Promise<string> => (person === ISSUE_ME ? await host.readLogin(request) : person);
        const text = filter.text?.trim().slice(0, ISSUE_TEXT_MAX_CHARS) ?? "";

        return {
            scope: "all",
            ...(filter.author !== undefined && { author_username: await personOf(filter.author) }),
            ...(filter.assignee === ISSUE_NOBODY && { assignee_id: "None" }),
            ...(filter.assignee !== undefined && filter.assignee !== ISSUE_NOBODY && { "assignee_username[]": await personOf(filter.assignee) }),
            ...(filter.labels.length > 0 && { labels: filter.labels.join(",") }),
            ...(text !== "" && { search: text }),
        };
    };

    const listIssues = async (request: HostRequest, filter: IssueFilter, after: string | null): Promise<IssuePage> => {
        const page = clampPage(after === null ? 1 : Number(after), MAX_PAGE);
        const path = host.projectPath(filter.repository);
        const project = parse(projectSchema, await readJson(await request(path)));
        const issuesEnabled = project.issues_access_level === undefined ? project.issues_enabled !== false : project.issues_access_level !== "disabled";
        const nothing: IssuePage = {
            endCursor: null,
            hasMore: false,
            issuesEnabled,
            items: [],
            repository: `${host.server}/${project.path_with_namespace}`,
            total: 0,
            truncated: false,
        };

        if (!issuesEnabled || filter.labels.some((label) => !isLabelName(label))) {
            return nothing;
        }

        const query = await filterQuery(request, filter);
        const response = await request(`${path}/issues`, {
            query: {
                ...query,
                order_by: "updated_at",
                page,
                per_page: ISSUE_PAGE_SIZE,
                sort: "desc",
                state: HOST_STATES[filter.state],
                with_labels_details: "true",
            },
        });
        const rows = await readList(response);
        const hasMore = hasNextPage(response) && page < MAX_PAGE;
        const header = response.headers.get("x-total");
        // Past 10,000 GitLab leaves the total out of the list; its statistics count under the same filters.
        const total =
            header === null
                ? parse(countsSchema, await readJson(await request(`${path}/issues_statistics`, { query }))).statistics.counts[HOST_STATES[filter.state]]
                : Number(header);

        return {
            ...nothing,
            endCursor: hasMore ? String(page + 1) : null,
            hasMore,
            items: readable(issueSchema, rows).map((issue) => toSummary(issue)),
            total,
            truncated: total > MAX_PAGE * ISSUE_PAGE_SIZE,
        };
    };

    const getIssue = async (request: HostRequest, ref: IssueRef): Promise<{ comments: CursorPage<IssueComment>; detail: IssueDetail }> => {
        const path = issuePath(ref);
        const [issues, comments, closing] = await Promise.all([
            // From the list, which has the labels' colours; the issue's own address names them only.
            request(`${host.projectPath(ref.repository)}/issues`, {
                query: { "iids[]": ref.number, scope: "all", state: "all", with_labels_details: "true" },
            }).then(readList),
            listComments(request, ref, null),
            request(`${path}/closed_by`, { query: { per_page: MAX_CLOSING } }).then(readList),
        ]);
        const [issue] = readable(issueSchema, issues);

        if (issue === undefined) {
            throw new HostApiError("The host found nothing at this address", 404);
        }

        const body = issue.description ?? "";
        const pullRequests = readable(closingSchema, closing).map((entry) => {
            return {
                number: entry.iid,
                repository: repoOf(entry.references.full),
                state: pullStateOf(entry.state, entry.draft === true),
                title: entry.title,
            };
        });

        return {
            comments,
            detail: {
                ...toSummary(issue),
                body: cutText(body, BODY_MAX_CHARS),
                bodyTruncated: body.length > BODY_MAX_CHARS,
                milestone: issue.milestone?.title ?? null,
                openPullRequests: pullRequests.filter(({ state }) => state === "open" || state === "draft").length,
                pullRequests,
                repository: repoOf(issue.references.full),
            },
        };
    };

    const listFilterOptions = async (request: HostRequest, repo: string): Promise<IssueFilterOptions> => {
        const path = host.projectPath(repo);
        const [labels, people] = await Promise.all([
            request(`${path}/labels`, { query: { per_page: GITLAB_PAGE_SIZE } }).then(readList),
            request(`${path}/users`, { query: { per_page: GITLAB_PAGE_SIZE } }).then(readList),
        ]);

        return {
            labels: readable(labelSchema, labels).map((label) => toLabel(label)),
            people: readable(memberSchema, people).flatMap(({ state, username }) => (state === "active" ? [username] : [])),
        };
    };

    return {
        getIssue,
        listComments,
        listFilterOptions,
        listIssues,
        listNewestComments,
        listRepositories: async (request) => {
            const response = await request(`${host.api}/projects`, {
                query: {
                    archived: "false",
                    membership: "true",
                    order_by: "last_activity_at",
                    per_page: GITLAB_PAGE_SIZE,
                    simple: "true",
                    sort: "desc",
                    with_issues_enabled: "true",
                },
            });

            return readable(projectSchema, await readList(response)).flatMap(({ path_with_namespace: path }) =>
                isProject(path) ? [`${host.server}/${path}`] : [],
            );
        },
    };
};
