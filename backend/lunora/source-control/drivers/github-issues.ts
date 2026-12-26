/**
 * Reading GitHub issues. Everything goes through GraphQL: one search request answers every filter combination, with the
 * labels, assignees and linked pull requests a row shows, for one point of the hourly budget. REST would need its search
 * endpoint (30 requests a minute) for text, and more requests per row for the rest.
 */
import z from "zod/v4";

import { graphqlRequest } from "../graphql";
import type { IssueReader } from "../issue-reader";
import type { IssueComment, IssueDetail, IssueFilter, IssueFilterOptions, IssueLabel, IssuePage, IssueRef, IssueSummary } from "../issue-types";
import { ISSUE_ME, ISSUE_NOBODY, ISSUE_NUMBER_MAX, ISSUE_TEXT_MAX_CHARS } from "../issue-types";
import { HostApiError } from "../origin-fetch";
import type { HostRequest } from "../origin-fetch";
import type { CursorPage } from "../types";
import { cutText } from "../../lib/cut-text";
import { GITHUB_WEB_ORIGIN, signedInLogin, splitGithubRepo } from "./github-address";

const ISSUE_PAGE_SIZE = 30;
const COMMENT_PAGE_SIZE = 30;
/** The most the host gives in one page. */
const NEWEST_COMMENTS = 100;
const ROW_LABELS = 20;
const ROW_ASSIGNEES = 10;
const OPTIONS_PAGE_SIZE = 100;
/** GitHub search never lists more than this for one query, however many match. */
const SEARCH_RESULT_LIMIT = 1000;
const BODY_MAX_CHARS = 60_000;
const COMMENT_MAX_CHARS = 20_000;

const ISSUE_FIELDS = `number title state stateReason url createdAt updatedAt
  author { __typename login }
  assignees(first: ${ROW_ASSIGNEES}) { nodes { login } }
  labels(first: ${ROW_LABELS}) { nodes { name color } }
  openPullRequests: closedByPullRequestsReferences(first: 1) { totalCount }`;

const COMMENT_FIELDS = `pageInfo { endCursor hasNextPage } nodes { id body createdAt isMinimized author { __typename login } }`;

// The repository is asked for along with the search: a search over one the account cannot see answers "no matches", and only
// this field says it was not found.
const LIST_QUERY = `query ($owner: String!, $name: String!, $search: String!, $after: String) {
  repository(owner: $owner, name: $name) { hasIssuesEnabled nameWithOwner }
  search(type: ISSUE, query: $search, first: ${ISSUE_PAGE_SIZE}, after: $after) {
    issueCount pageInfo { endCursor hasNextPage }
    nodes { ... on Issue { ${ISSUE_FIELDS} comments { totalCount } } }
  }
}`;

const ISSUE_QUERY = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      ${ISSUE_FIELDS}
      body milestone { title } repository { nameWithOwner }
      closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { number title state isDraft repository { nameWithOwner } } }
      comments(first: ${COMMENT_PAGE_SIZE}) { totalCount ${COMMENT_FIELDS} }
    }
  }
}`;

const COMMENTS_QUERY = `query ($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { issue(number: $number) { comments(first: ${COMMENT_PAGE_SIZE}, after: $after) { ${COMMENT_FIELDS} } } }
}`;

const NEWEST_COMMENTS_QUERY = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { comments(last: ${NEWEST_COMMENTS}) { ${COMMENT_FIELDS} } } }
}`;

const OPTIONS_QUERY = `query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    labels(first: ${OPTIONS_PAGE_SIZE}, orderBy: { field: NAME, direction: ASC }) { nodes { name color } }
    assignableUsers(first: ${OPTIONS_PAGE_SIZE}) { nodes { login } }
  }
}`;

const REPOSITORIES_QUERY = `query {
  viewer {
    repositories(first: ${OPTIONS_PAGE_SIZE}, isArchived: false, orderBy: { field: PUSHED_AT, direction: DESC },
      affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]) {
      nodes { nameWithOwner hasIssuesEnabled }
    }
  }
}`;

// ─── Shapes ─────────────────────────────────────────────────────────────────

const pageInfoSchema = z.object({ endCursor: z.string().nullable(), hasNextPage: z.boolean() });
const actorSchema = z.object({ __typename: z.string().optional(), login: z.string() }).nullable();
const labelSchema = z.object({ color: z.string(), name: z.string() });
const nodesOf = <T extends z.ZodType>(item: T) => z.object({ nodes: z.array(item.nullable()) });

const issueSchema = z.object({
    assignees: nodesOf(z.object({ login: z.string() })),
    author: actorSchema,
    comments: z.object({ totalCount: z.number() }),
    createdAt: z.string(),
    labels: nodesOf(labelSchema).nullable(),
    number: z.int(),
    openPullRequests: z.object({ totalCount: z.number() }).nullable(),
    state: z.string(),
    stateReason: z.string().nullable(),
    title: z.string(),
    updatedAt: z.string(),
    url: z.string(),
});

const commentSchema = z.object({
    author: actorSchema,
    body: z.string(),
    createdAt: z.string(),
    id: z.string(),
    isMinimized: z.boolean(),
});

const commentsSchema = z.object({ nodes: z.array(commentSchema.nullable()), pageInfo: pageInfoSchema });

const listSchema = z.object({
    repository: z.object({ hasIssuesEnabled: z.boolean(), nameWithOwner: z.string() }).nullable(),
    search: z.object({ issueCount: z.number(), nodes: z.array(z.unknown()), pageInfo: pageInfoSchema }),
});

const detailSchema = issueSchema.extend({
    body: z.string(),
    closedByPullRequestsReferences: nodesOf(
        z.object({
            isDraft: z.boolean(),
            number: z.int(),
            repository: z.object({ nameWithOwner: z.string() }),
            state: z.string(),
            title: z.string(),
        }),
    ).nullable(),
    comments: commentsSchema.extend({ totalCount: z.number() }),
    milestone: z.object({ title: z.string() }).nullable(),
    repository: z.object({ nameWithOwner: z.string() }),
});

const inRepo = <T extends z.ZodRawShape>(shape: T) => z.object({ repository: z.object(shape).nullable() });

// ─── Mapping ────────────────────────────────────────────────────────────────

const HEX_COLOR = /^[\da-f]{6}$/iu;
const CLOSED_AS: Record<string, IssueSummary["closedAs"]> = { COMPLETED: "completed", DUPLICATE: "duplicate", NOT_PLANNED: "not_planned" };

const present = <T>(nodes: ReadonlyArray<T | null> | undefined): T[] => (nodes ?? []).filter((node): node is T => node !== null);

const toMs = (iso: string): number => {
    const ms = Date.parse(iso);

    return Number.isNaN(ms) ? 0 : ms;
};

const webUrl = (url: string): string | null => (url.startsWith(`${GITHUB_WEB_ORIGIN}/`) ? url : null);

/** GraphQL names an app without the `[bot]` its login carries everywhere else, the author filter included. */
const loginOf = (actor: z.infer<typeof actorSchema>): string => {
    if (actor === null) {
        return "ghost";
    }

    return actor.__typename === "Bot" ? `${actor.login}[bot]` : actor.login;
};

const toLabel = (label: z.infer<typeof labelSchema>): IssueLabel => {
    return { color: HEX_COLOR.test(label.color) ? label.color : null, name: label.name };
};

const toSummary = (issue: z.infer<typeof issueSchema>, repo: string): IssueSummary => {
    const isOpen = issue.state === "OPEN";

    return {
        assignees: present(issue.assignees.nodes).map((assignee) => assignee.login),
        authorLogin: loginOf(issue.author),
        closedAs: isOpen ? null : (CLOSED_AS[issue.stateReason ?? ""] ?? null),
        commentCount: issue.comments.totalCount,
        createdAt: toMs(issue.createdAt),
        labels: present(issue.labels?.nodes).map((label) => toLabel(label)),
        number: issue.number,
        openPullRequests: issue.openPullRequests?.totalCount ?? 0,
        state: isOpen ? "open" : "closed",
        title: issue.title,
        updatedAt: toMs(issue.updatedAt),
        url: webUrl(issue.url) ?? `${GITHUB_WEB_ORIGIN}/${repo}/issues/${issue.number}`,
    };
};

const toComments = (comments: z.infer<typeof commentsSchema>): CursorPage<IssueComment> => {
    return {
        endCursor: comments.pageInfo.endCursor,
        hasMore: comments.pageInfo.hasNextPage,
        items: present(comments.nodes).map((comment) => {
            const body = comment.isMinimized ? "" : comment.body;

            return {
                authorLogin: loginOf(comment.author),
                body: cutText(body, COMMENT_MAX_CHARS),
                bodyTruncated: body.length > COMMENT_MAX_CHARS,
                createdAt: toMs(comment.createdAt),
                hidden: comment.isMinimized,
                id: comment.id,
            };
        }),
    };
};

// ─── The search ─────────────────────────────────────────────────────────────

const TERM = /"([^"]*)"|[^\s"]+/gu;
const PLAIN_TERM = /^[\p{L}\p{N}_]+$/u;
const OPERATORS = new Set(["AND", "NOT", "OR"]);

const quoted = (value: string): string => `"${value.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`)}"`;

/**
 * What a person typed, as words to look for. Anything the host could read as its own syntax (`is:pr`, `-word`, `OR`) is
 * quoted, so the text can never widen the search past the filters around it. A quoted phrase stays one phrase.
 */
const textTerms = (text: string): string[] =>
    [...text.slice(0, ISSUE_TEXT_MAX_CHARS).matchAll(TERM)]
        .map((match) => (match[1] ?? match[0]).trim())
        .filter((term) => term !== "")
        .map((term) => (PLAIN_TERM.test(term) && !OPERATORS.has(term) ? term : quoted(term)));

const personQualifier = (name: "assignee" | "author", person: string, me: string | undefined): string => {
    const login = person === ISSUE_ME && me !== undefined ? me : person;

    return login.endsWith("[bot]") ? `${name}:app/${login.slice(0, -"[bot]".length)}` : `${name}:${login}`;
};

/** The search for a filter over `repo`; `me` is the signed-in login, needed only when the filter names {@link ISSUE_ME}. */
export const issueSearch = (filter: IssueFilter, repo: string, me?: string): string =>
    [
        `repo:${repo}`,
        "is:issue",
        ...(filter.state === "all" ? [] : [`state:${filter.state}`]),
        ...(filter.author === undefined ? [] : [personQualifier("author", filter.author, me)]),
        ...(filter.assignee === undefined ? [] : [filter.assignee === ISSUE_NOBODY ? "no:assignee" : personQualifier("assignee", filter.assignee, me)]),
        ...filter.labels.map((label) => `label:${quoted(label)}`),
        ...textTerms(filter.text ?? ""),
        "sort:updated-desc",
    ].join(" ");

// ─── Reads ──────────────────────────────────────────────────────────────────

const partsOf = (repo: string): { name: string; owner: string } => {
    const parts = splitGithubRepo(repo);

    if (!parts) {
        throw new HostApiError("Not a GitHub repository address", 404);
    }

    return parts;
};

const issueParts = (ref: IssueRef): { name: string; number: number; owner: string } => {
    if (!Number.isSafeInteger(ref.number) || ref.number < 1 || ref.number > ISSUE_NUMBER_MAX) {
        throw new HostApiError("Not a GitHub issue address", 404);
    }

    return { ...partsOf(ref.repository), number: ref.number };
};

/** Entries of an organization that holds this connection back come as holes in the list, not as the end of the read. */
const SKIP_HIDDEN = { skipForbiddenEntries: true };

const found = <T>(value: T | null | undefined): T => {
    if (value === null || value === undefined) {
        throw new HostApiError("The host found nothing at this address", 404);
    }

    return value;
};

const listIssues = async (request: HostRequest, filter: IssueFilter, after: string | null): Promise<IssuePage> => {
    const parts = partsOf(filter.repository);
    const me = filter.author === ISSUE_ME || filter.assignee === ISSUE_ME ? await signedInLogin(request) : undefined;
    const read = async (repo: string) => await graphqlRequest(request, LIST_QUERY, { ...parts, after, search: issueSearch(filter, repo, me) }, listSchema);

    let data = await read(filter.repository);
    const { hasIssuesEnabled, nameWithOwner } = found(data.repository);

    // The repository was renamed: looking it up follows the rename, a search under the old name finds nothing.
    if (nameWithOwner.toLowerCase() !== filter.repository.toLowerCase()) {
        data = await read(nameWithOwner);
    }

    const { search } = data;

    return {
        endCursor: search.pageInfo.endCursor,
        hasMore: search.pageInfo.hasNextPage,
        issuesEnabled: hasIssuesEnabled,
        items: search.nodes.flatMap((node) => {
            const issue = issueSchema.safeParse(node);

            return issue.success ? [toSummary(issue.data, nameWithOwner)] : [];
        }),
        repository: nameWithOwner,
        total: search.issueCount,
        truncated: search.issueCount > SEARCH_RESULT_LIMIT,
    };
};

const PULL_STATES: Record<string, IssueDetail["pullRequests"][number]["state"]> = { CLOSED: "closed", MERGED: "merged" };

const getIssue = async (request: HostRequest, ref: IssueRef): Promise<{ comments: CursorPage<IssueComment>; detail: IssueDetail }> => {
    const data = await graphqlRequest(request, ISSUE_QUERY, issueParts(ref), inRepo({ issue: detailSchema.nullable() }), "/graphql", SKIP_HIDDEN);
    const issue = found(data.repository?.issue);

    return {
        comments: toComments(issue.comments),
        detail: {
            ...toSummary(issue, issue.repository.nameWithOwner),
            body: cutText(issue.body, BODY_MAX_CHARS),
            bodyTruncated: issue.body.length > BODY_MAX_CHARS,
            milestone: issue.milestone?.title ?? null,
            pullRequests: present(issue.closedByPullRequestsReferences?.nodes).map((pull) => {
                return {
                    number: pull.number,
                    repository: pull.repository.nameWithOwner,
                    state: PULL_STATES[pull.state] ?? (pull.isDraft ? "draft" : "open"),
                    title: pull.title,
                };
            }),
            repository: issue.repository.nameWithOwner,
        },
    };
};

const listComments = async (request: HostRequest, ref: IssueRef, after: string | null): Promise<CursorPage<IssueComment>> => {
    const data = await graphqlRequest(
        request,
        COMMENTS_QUERY,
        { ...issueParts(ref), after },
        inRepo({ issue: z.object({ comments: commentsSchema }).nullable() }),
    );

    return toComments(found(data.repository?.issue).comments);
};

const listNewestComments = async (request: HostRequest, ref: IssueRef): Promise<IssueComment[]> => {
    const data = await graphqlRequest(request, NEWEST_COMMENTS_QUERY, issueParts(ref), inRepo({ issue: z.object({ comments: commentsSchema }).nullable() }));

    return toComments(found(data.repository?.issue).comments).items;
};

const listFilterOptions = async (request: HostRequest, repo: string): Promise<IssueFilterOptions> => {
    const data = await graphqlRequest(
        request,
        OPTIONS_QUERY,
        partsOf(repo),
        inRepo({ assignableUsers: nodesOf(z.object({ login: z.string() })), labels: nodesOf(labelSchema).nullable() }),
    );
    const { assignableUsers, labels } = found(data.repository);

    return {
        labels: present(labels?.nodes).map((label) => toLabel(label)),
        people: present(assignableUsers.nodes).map((person) => person.login),
    };
};

const repositoriesSchema = z.object({
    viewer: z.object({ repositories: nodesOf(z.object({ hasIssuesEnabled: z.boolean(), nameWithOwner: z.string() })) }),
});

const listRepositories = async (request: HostRequest): Promise<string[]> => {
    const data = await graphqlRequest(request, REPOSITORIES_QUERY, {}, repositoriesSchema, "/graphql", SKIP_HIDDEN);

    return present(data.viewer.repositories.nodes)
        .filter((repo) => repo.hasIssuesEnabled)
        .map((repo) => repo.nameWithOwner);
};

export const githubIssueReader: IssueReader = { getIssue, listComments, listFilterOptions, listIssues, listNewestComments, listRepositories };
