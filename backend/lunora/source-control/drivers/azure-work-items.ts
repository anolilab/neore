/**
 * Reading issues from Azure Boards. The host keeps work items for a project, not for a repository, so a repository's issues are those
 * of its project. They are found with a query in the host's own language (WIQL), which answers ids; the rows are read by id after it.
 *
 * What counts as closed is up to each project: a state belongs to one of the host's fixed categories, and the last two of those
 * (completed, removed) are read as closed.
 */
import z from "zod/v4";

import { htmlToText } from "../../knowledge/sources";
import type { IssueReader } from "../issue-reader";
import type { IssueComment, IssueDetail, IssueFilter, IssueFilterOptions, IssuePage, IssuePullRequest, IssueRef, IssueSummary } from "../issue-types";
import { ISSUE_ME, ISSUE_NOBODY, ISSUE_NUMBER_MAX, ISSUE_TEXT_MAX_CHARS } from "../issue-types";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import type { CursorPage } from "../types";
import { cutText } from "../../lib/cut-text";
import type { AzureContext } from "./azure-context";
import { GUID, identitySchema, inParallel, loginOf, pullSchema, readable } from "./azure-context";
import { BODY_MAX_CHARS, clampPage, toMs } from "./shared";

const ISSUE_PAGE_SIZE = 30;
const COMMENT_PAGE_SIZE = 30;
/** Asked for in one page; the host names no maximum, and may give fewer. */
const NEWEST_COMMENTS = 100;
const COMMENT_MAX_CHARS = 20_000;
/** Ids one search lists, as many as another host's search ever does. */
const SEARCH_RESULT_LIMIT = 1000;
const COMMENTS_VERSION = "7.1-preview.4";
const READS_AT_ONCE = 6;
/** Work item types a project's states are read for. */
const MAX_TYPES = 40;
/** Linked pull requests whose state is looked up for one page of rows, and for one issue. */
const MAX_LINKED_PULLS = 30;
const MAX_SEARCH_WORDS = 10;
const MAX_LABELS = 100;
const MAX_REPOSITORIES = 300;
const MAX_PEOPLE = 100;

const CLOSED_CATEGORIES: ReadonlySet<string> = new Set(["Completed", "Removed"]);
/** Types the host uses for itself (a test suite, a code review of its old version control): no page lists them. */
const HIDDEN_CATEGORY = "Microsoft.HiddenCategory";

const PULL_LINK = /^vstfs:\/\/\/Git\/PullRequestId\/([^%/]+)(?:%2F|\/)([^%/]+)(?:%2F|\/)([1-9]\d{0,9})$/iu;
const CURSOR = /^[\w+/=.:-]{1,500}$/u;

const workItemSchema = z.object({
    fields: z.record(z.string(), z.unknown()),
    id: z.int().positive(),
    /** Which of its long texts are Markdown; the others are HTML. */
    multilineFieldsFormat: z.record(z.string(), z.string()).nullish(),
    relations: z.array(z.object({ rel: z.string(), url: z.string() })).nullish(),
});

type WorkItem = z.infer<typeof workItemSchema>;

const categorySchema = z.object({ referenceName: z.string(), workItemTypes: z.array(z.object({ name: z.string() })).nullish() });

const stateSchema = z.object({ category: z.string().nullish(), name: z.string() });

const commentSchema = z.object({
    // The host's own example names it `commentId`.
    commentId: z.int().nullish(),
    createdBy: identitySchema.nullish(),
    createdDate: z.string().nullish(),
    format: z.string().nullish(),
    id: z.int().nullish(),
    isDeleted: z.boolean().nullish(),
    text: z.string().nullish(),
});

const commentsSchema = z.object({ comments: z.array(z.unknown()).nullish(), continuationToken: z.string().nullish() });

/** The states that count as closed, for each work item type a page shows. */
type ClosedStates = ReadonlyMap<string, ReadonlySet<string>>;

interface LinkedPull {
    number: number;
    project: string;
    repository: string;
}

// ─── The query ──────────────────────────────────────────────────────────────

const CONTROL = /\p{Cc}+/gu;

/** A text as a WIQL value. The quote is the only character that ends one, and two of them stand for one inside it. */
const quoted = (value: string): string => `'${value.replaceAll(CONTROL, " ").replaceAll("'", "''")}'`;

const anyOf = (clauses: ReadonlyArray<string>): string => `(${clauses.join(" OR ")})`;

const listOf = (values: Iterable<string>): string => `(${[...values].map((value) => quoted(value)).join(", ")})`;

/** What a person typed, as words that all have to be there; a quoted phrase stays one. */
const wordsOf = (text: string): string[] =>
    [...text.slice(0, ISSUE_TEXT_MAX_CHARS).matchAll(/"([^"]*)"|[^\s"]+/gu)]
        .map((match) => (match[1] ?? match[0]).trim())
        .filter((word) => word !== "")
        .slice(0, MAX_SEARCH_WORDS);

const personClause = (field: string, person: string): string => {
    if (person === ISSUE_NOBODY) {
        return `[${field}] = ''`;
    }

    // The host's own word for whoever asks; quoted, it would be looked for as a name.
    return `[${field}] = ${person === ISSUE_ME ? "@Me" : quoted(person)}`;
};

const stateClauses = (closedStates: ClosedStates, state: IssueFilter["state"]): string[] => {
    if (state === "all") {
        return [`[System.WorkItemType] IN ${listOf(closedStates.keys())}`];
    }

    return [
        anyOf(
            [...closedStates].map(([type, closed]) => {
                const only = `[System.WorkItemType] = ${quoted(type)}`;

                if (closed.size === 0) {
                    // Nothing of this type is ever closed: all of it is open, and none of it is found among the closed.
                    return state === "open" ? `(${only})` : `(${only} AND [System.State] = '')`;
                }

                return `(${only} AND [System.State] ${state === "open" ? "NOT IN" : "IN"} ${listOf(closed)})`;
            }),
        ),
    ];
};

/** The query for a filter. Whatever a person, a label or the project itself supplies goes in as a quoted value, never as syntax. */
export const workItemQuery = (filter: IssueFilter, project: string, closedStates: ClosedStates): string =>
    `SELECT [System.Id] FROM WorkItems WHERE ${[
        `[System.TeamProject] = ${quoted(project)}`,
        ...stateClauses(closedStates, filter.state),
        ...(filter.author === undefined ? [] : [personClause("System.CreatedBy", filter.author)]),
        ...(filter.assignee === undefined ? [] : [personClause("System.AssignedTo", filter.assignee)]),
        ...filter.labels.map((label) => `[System.Tags] CONTAINS ${quoted(label)}`),
        ...wordsOf(filter.text ?? "").map((word) => anyOf([`[System.Title] CONTAINS ${quoted(word)}`, `[System.Description] CONTAINS WORDS ${quoted(word)}`])),
    ].join(" AND ")} ORDER BY [System.ChangedDate] DESC, [System.Id] DESC`;

// ─── Mapping ────────────────────────────────────────────────────────────────

const textField = (item: WorkItem, name: string): string => {
    const value = item.fields[name];

    return typeof value === "string" ? value : "";
};

const personField = (item: WorkItem, name: string): string | null => {
    const { data } = identitySchema.safeParse(item.fields[name]);

    return data === undefined ? null : loginOf(data);
};

const tagsOf = (item: WorkItem): string[] =>
    textField(item, "System.Tags")
        .split(";")
        .map((tag) => tag.trim())
        .filter((tag) => tag !== "");

/** The host's rich text as plain text. A character code no character has is no reason to show nothing. */
const plainText = (html: string): string => {
    try {
        return htmlToText(html);
    } catch {
        return html;
    }
};

const linkedPullsOf = (item: WorkItem): LinkedPull[] =>
    (item.relations ?? []).flatMap(({ url }) => {
        const [, project, repo, number] = PULL_LINK.exec(url) ?? [];

        return project !== undefined && repo !== undefined && GUID.test(project) && GUID.test(repo)
            ? [{ number: Number(number), project, repository: repo }]
            : [];
    });

const keyOf = (pull: LinkedPull): string => `${pull.repository}/${String(pull.number)}`.toLowerCase();

const pullStateOf = (pull: { isDraft?: boolean | null; status: string }): IssuePullRequest["state"] => {
    if (pull.status === "completed") {
        return "merged";
    }

    if (pull.status === "abandoned") {
        return "closed";
    }

    return pull.isDraft === true ? "draft" : "open";
};

const closedAsOf = (item: WorkItem, category: string): IssueSummary["closedAs"] => {
    if (textField(item, "System.Reason").toLowerCase() === "duplicate") {
        return "duplicate";
    }

    return category === "Removed" ? "not_planned" : "completed";
};

export const createWorkItemReader = (context: AzureContext): IssueReader => {
    const readStates = async (request: HostRequest, project: string): Promise<{ categories: ReadonlyMap<string, string>; closed: ClosedStates }> => {
        const path = `${context.projectPath(project)}/wit`;
        const groups = await context.list(request, `${path}/workitemtypecategories`, categorySchema);
        const typesOf = (hidden: boolean): string[] =>
            groups
                .filter((group) => (group.referenceName === HIDDEN_CATEGORY) === hidden)
                .flatMap((group) => (group.workItemTypes ?? []).map((type) => type.name));
        const hidden = new Set(typesOf(true));
        const types = [...new Set(typesOf(false))].filter((type) => !hidden.has(type)).slice(0, MAX_TYPES);
        const states = await inParallel(
            types,
            READS_AT_ONCE,
            async (type) => await context.list(request, `${path}/workitemtypes/${encodeURIComponent(type)}/states`, stateSchema),
        );
        const named = types.flatMap((type, index) =>
            (states[index] ?? []).map((state) => {
                return { category: state.category ?? "", state: state.name, type };
            }),
        );

        return {
            categories: new Map(named.map(({ category, state, type }) => [`${type}/${state}`, category])),
            closed: new Map(
                types.map((type) => [
                    type,
                    new Set(named.filter((entry) => entry.type === type && CLOSED_CATEGORIES.has(entry.category)).map((entry) => entry.state)),
                ]),
            ),
        };
    };

    /** The pull requests work items link to, by {@link keyOf}; one the account may not see, or past the bound, is missing. */
    const readLinkedPulls = async (request: HostRequest, items: ReadonlyArray<WorkItem>): Promise<Map<string, IssuePullRequest>> => {
        const linked = new Map(items.flatMap((item) => linkedPullsOf(item)).map((pull) => [keyOf(pull), pull]));
        const found = new Map<string, IssuePullRequest>();

        await inParallel([...linked].slice(0, MAX_LINKED_PULLS), READS_AT_ONCE, async ([key, { number, project, repository }]) => {
            try {
                const pull = await context.read(
                    request,
                    `${context.projectPath(project)}/git/repositories/${encodeURIComponent(repository)}/pullRequests/${String(number)}`,
                    pullSchema,
                );

                found.set(key, {
                    number,
                    repository: context.addressOf(pull.repository.project.name, pull.repository.name),
                    state: pullStateOf(pull),
                    title: pull.title,
                });
            } catch (error) {
                if (!(error instanceof HostApiError) || error.rateLimited || ![403, 404].includes(error.status)) {
                    throw error;
                }
            }
        });

        return found;
    };

    const toSummary = (
        item: WorkItem,
        project: string,
        categories: ReadonlyMap<string, string>,
        pulls: ReadonlyMap<string, IssuePullRequest>,
    ): IssueSummary => {
        const category = categories.get(`${textField(item, "System.WorkItemType")}/${textField(item, "System.State")}`) ?? "";
        const isClosed = CLOSED_CATEGORIES.has(category);
        const assignee = personField(item, "System.AssignedTo");
        const comments = item.fields["System.CommentCount"];

        return {
            assignees: assignee === null ? [] : [assignee],
            authorLogin: personField(item, "System.CreatedBy") ?? "ghost",
            closedAs: isClosed ? closedAsOf(item, category) : null,
            commentCount: typeof comments === "number" ? comments : 0,
            createdAt: toMs(textField(item, "System.CreatedDate")),
            // A tag has a colour only on a board someone gave it one on.
            labels: tagsOf(item).map((name) => {
                return { color: null, name };
            }),
            number: item.id,
            openPullRequests: linkedPullsOf(item).filter((pull) => ["draft", "open"].includes(pulls.get(keyOf(pull))?.state ?? "")).length,
            state: isClosed ? "closed" : "open",
            title: textField(item, "System.Title"),
            updatedAt: toMs(textField(item, "System.ChangedDate")),
            url: `${context.webRoot}/${encodeURIComponent(project)}/_workitems/edit/${String(item.id)}`,
        };
    };

    const readComments = async (
        request: HostRequest,
        project: string,
        number: number,
        after: string | null,
        newestFirst = false,
    ): Promise<CursorPage<IssueComment>> => {
        if (after !== null && !CURSOR.test(after)) {
            throw new HostApiError("Not a place in the comments", 404);
        }

        const page = await context.read(request, `${context.projectPath(project)}/wit/workItems/${String(number)}/comments`, commentsSchema, {
            query: {
                $top: newestFirst ? NEWEST_COMMENTS : COMMENT_PAGE_SIZE,
                order: newestFirst ? "desc" : "asc",
                ...(after !== null && { continuationToken: after }),
            },
            version: COMMENTS_VERSION,
        });
        const endCursor = page.continuationToken ?? null;

        return {
            endCursor,
            hasMore: endCursor !== null,
            items: readable(commentSchema, page.comments ?? []).flatMap((comment): IssueComment[] => {
                const id = comment.id ?? comment.commentId;
                const text = comment.text ?? "";
                const body = comment.format === "markdown" ? text : plainText(text);

                return id == null || comment.isDeleted === true
                    ? []
                    : [
                          {
                              authorLogin: loginOf(comment.createdBy),
                              body: cutText(body, COMMENT_MAX_CHARS),
                              bodyTruncated: body.length > COMMENT_MAX_CHARS,
                              createdAt: toMs(comment.createdDate),
                              hidden: false,
                              id: String(id),
                          },
                      ];
            }),
        };
    };

    /** A work item of the repository's project: ids count across the whole organization, so another project's would answer too. */
    const readWorkItem = async (request: HostRequest, { number, repository }: IssueRef): Promise<{ item: WorkItem; project: string }> => {
        const { project } = context.namesOf(repository);

        if (!Number.isSafeInteger(number) || number < 1 || number > ISSUE_NUMBER_MAX) {
            throw new HostApiError("Not a work item number", 404);
        }

        const item = await context.read(request, `${context.projectPath(project)}/wit/workitems/${String(number)}`, workItemSchema, {
            query: { $expand: "relations" },
        });

        if (textField(item, "System.TeamProject").toLowerCase() !== project.toLowerCase()) {
            throw new HostApiError("That work item is in another project", 404);
        }

        return { item, project };
    };

    const listIssues = async (request: HostRequest, filter: IssueFilter, after: string | null): Promise<IssuePage> => {
        const { project, repository } = context.namesOf(filter.repository);
        const { categories, closed } = await readStates(request, project);
        const empty = { endCursor: null, hasMore: false, items: [], repository: context.addressOf(project, repository), total: 0, truncated: false };

        // A project with Boards turned off has no work item types.
        if (closed.size === 0) {
            return { ...empty, issuesEnabled: false };
        }

        const { workItems } = await context.read(
            request,
            `${context.projectPath(project)}/wit/wiql`,
            z.object({ workItems: z.array(z.object({ id: z.int() })) }),
            {
                json: { query: workItemQuery(filter, project, closed) },
                method: "POST",
                query: { $top: SEARCH_RESULT_LIMIT + 1 },
            },
        );
        const ids = workItems.slice(0, SEARCH_RESULT_LIMIT).map((item) => item.id);
        const page = clampPage(after === null ? 1 : Number(after), Math.ceil(SEARCH_RESULT_LIMIT / ISSUE_PAGE_SIZE));
        const wanted = ids.slice((page - 1) * ISSUE_PAGE_SIZE, page * ISSUE_PAGE_SIZE);

        if (wanted.length === 0) {
            return { ...empty, issuesEnabled: true, total: ids.length };
        }

        const rows = await context.list(request, `${context.projectPath(project)}/wit/workitemsbatch`, workItemSchema, {
            json: { $expand: "relations", errorPolicy: "omit", ids: wanted },
            method: "POST",
        });
        const labels = filter.labels.map((label) => label.toLowerCase());
        const byId = new Map(rows.map((item) => [item.id, item]));
        const items = wanted.flatMap((id) => {
            const item = byId.get(id);
            const tags = item === undefined ? [] : tagsOf(item).map((tag) => tag.toLowerCase());

            // The query finds a tag by any part of its name; the filter means the whole of it.
            return item !== undefined && labels.every((label) => tags.includes(label)) ? [item] : [];
        });
        const pulls = await readLinkedPulls(request, items);
        const hasMore = page * ISSUE_PAGE_SIZE < ids.length;

        return {
            endCursor: hasMore ? String(page + 1) : null,
            hasMore,
            issuesEnabled: true,
            items: items.map((item) => toSummary(item, project, categories, pulls)),
            repository: empty.repository,
            total: ids.length,
            truncated: workItems.length > SEARCH_RESULT_LIMIT,
        };
    };

    const getIssue = async (request: HostRequest, ref: IssueRef): Promise<{ comments: CursorPage<IssueComment>; detail: IssueDetail }> => {
        const { item, project } = await readWorkItem(request, ref);
        const [{ categories }, pulls, comments] = await Promise.all([
            readStates(request, project),
            readLinkedPulls(request, [item]),
            readComments(request, project, ref.number, null),
        ]);
        // A bug keeps its text under the steps to reproduce it.
        const field = textField(item, "System.Description") === "" ? "Microsoft.VSTS.TCM.ReproSteps" : "System.Description";
        const stored = textField(item, field);
        const body = item.multilineFieldsFormat?.[field]?.toLowerCase() === "markdown" ? stored : plainText(stored);
        const iteration = textField(item, "System.IterationPath");

        return {
            comments,
            detail: {
                ...toSummary(item, project, categories, pulls),
                body: cutText(body, BODY_MAX_CHARS),
                bodyTruncated: body.length > BODY_MAX_CHARS,
                // The root of the iterations is the project itself, which plans nothing.
                milestone: iteration.includes("\\") ? (iteration.split("\\").at(-1) ?? null) : null,
                pullRequests: [...pulls.values()],
                repository: ref.repository,
            },
        };
    };

    const listFilterOptions = async (request: HostRequest, repo: string): Promise<IssueFilterOptions> => {
        const { project } = context.namesOf(repo);
        const [tags, { defaultTeam, id }] = await Promise.all([
            context.list(request, `${context.projectPath(project)}/wit/tags`, z.object({ name: z.string() })),
            context.read(
                request,
                `/_apis/projects/${encodeURIComponent(project)}`,
                z.object({ defaultTeam: z.object({ id: z.string() }).nullish(), id: z.string() }),
            ),
        ]);
        const members =
            defaultTeam == null
                ? []
                : await context.list(
                      request,
                      `/_apis/projects/${id}/teams/${encodeURIComponent(defaultTeam.id)}/members`,
                      z.object({ identity: identitySchema }),
                      {
                          query: { $top: MAX_PEOPLE },
                      },
                  );

        return {
            labels: tags
                .map(({ name }) => {
                    return { color: null, name };
                })
                .toSorted((left, right) => left.name.localeCompare(right.name))
                .slice(0, MAX_LABELS),
            people: members.filter(({ identity }) => identity.isContainer !== true).map(({ identity }) => loginOf(identity)),
        };
    };

    return {
        getIssue,
        listComments: async (request, ref, after) => {
            const { project } = await readWorkItem(request, ref);

            return await readComments(request, project, ref.number, after);
        },
        listFilterOptions,
        listIssues,
        listNewestComments: async (request, ref) => {
            const { project } = await readWorkItem(request, ref);
            const { items } = await readComments(request, project, ref.number, null, true);

            return items.toReversed();
        },
        listRepositories: async (request) => {
            const { rows } = await context.listAcross(
                request,
                "/git/repositories",
                z.object({ isDisabled: z.boolean().nullish(), name: z.string(), project: z.object({ name: z.string() }) }),
            );

            // The host does not say when a repository was last pushed to, so they come by name.
            return rows
                .filter((entry) => entry.isDisabled !== true)
                .map((entry) => context.addressOf(entry.project.name, entry.name))
                .toSorted((left, right) => left.localeCompare(right))
                .slice(0, MAX_REPOSITORIES);
        },
    };
};
